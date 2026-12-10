/**
 * Official Antigravity CLI Interactive Login / Account Switch Wizard (POSIX PTY).
 *
 * Security & privacy invariants:
 * - Strictly drives the unmodified official `agy` CLI interactive OAuth flow (which uses PKCE S256).
 * - NEVER reads, extracts, persists, or logs OAuth tokens, refresh tokens, cookies, or authorization codes.
 * - Authorization codes are validated strictly (`/^[\x21-\x7E]{8,512}$/`), written once directly to the
 *   waiting live PTY master fd, and immediately discarded from memory; never echoed in responses or logs.
 * - Waits for BOTH a verified `https://accounts.google.com/o/oauth2/auth?...` URL (with PKCE S256 &
 *   `antigravity.google/oauth-callback`) AND the explicit `authorization code` prompt before opening
 *   code submission.
 * - Acquires `autoQuotaMgr.acquireAuthOpLock()` across the entire active session so background/manual
 *   syncs and identity probes never race with logout/login.
 * - Dedicated Python PTY supervisor owns a hard 5-minute TTL AND monitors parent stdin EOF so any crash,
 *   cancel, timeout, or sidecar restart guarantees immediate `-pgid` process-group termination.
 */
import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

import { fetchAgyUsageRaw, quoteWinArg, resolveAgyCliPath, resolveWindowsPowerShellBinary } from './auto_quota.mjs';

const DEFAULT_SESSION_TTL_MS = 5 * 60_000;
const AUTH_CODE_RE = /^[\x21-\x7E]{8,512}$/;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_ESC_RE = /\x1b[@-Z\\-_]/g;

const POSIX_PTY_WIZARD_HELPER = `
import base64, ctypes, errno, fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, time

cli_bin = sys.argv[1]
ttl_sec = max(10, min(600, int(sys.argv[2])))
cols = max(120, min(600, int(sys.argv[3])))
rows = max(24, min(100, int(sys.argv[4])))

env = os.environ.copy()
env["TERM"] = "xterm-256color"
env["SSH_CONNECTION"] = env.get("SSH_CONNECTION") or "127.0.0.1 1 127.0.0.1 22"
env.pop("DISPLAY", None)
env.pop("WAYLAND_DISPLAY", None)

def emit(obj):
    try:
        sys.stdout.write(json.dumps(obj) + "\\n")
        sys.stdout.flush()
    except Exception:
        pass

master, slave = pty.openpty()
try:
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
except Exception:
    pass

parent_pid = os.getpid()

def _child_preexec():
    os.setsid()
    if sys.platform.startswith("linux"):
        try:
            ctypes.CDLL("libc.so.6").prctl(1, signal.SIGKILL)
        except Exception:
            pass
        if os.getppid() != parent_pid:
            os._exit(1)

proc = subprocess.Popen(
    [cli_bin],
    stdin=slave,
    stdout=slave,
    stderr=slave,
    cwd=os.environ.get("TMPDIR") or "/tmp",
    env=env,
    preexec_fn=_child_preexec,
)
os.close(slave)

def _pgroup_alive(pgid):
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except Exception:
        return False

def kill_tree():
    try:
        os.killpg(proc.pid, signal.SIGTERM)
    except Exception:
        pass
    t_end = time.time() + 1.2
    while time.time() < t_end:
        if proc.poll() is not None and not _pgroup_alive(proc.pid):
            return
        time.sleep(0.05)
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except Exception:
        pass
    try:
        proc.wait(timeout=0.5)
    except Exception:
        pass

def _on_signal(signum, _frame):
    kill_tree()
    try:
        os.close(master)
    except Exception:
        pass
    sys.exit(128 + signum)

for _sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    try:
        signal.signal(_sig, _on_signal)
    except Exception:
        pass

emit({"type": "started", "pid": proc.pid})
deadline = time.time() + ttl_sec
stdin_fd = sys.stdin.fileno()
stdin_buf = b""
reason = "exited"

try:
    while True:
        now = time.time()
        if now >= deadline:
            reason = "timeout"
            break
        if proc.poll() is not None:
            reason = "exited"
            break
        wait = min(0.25, max(0.05, deadline - now))
        try:
            r, _, _ = select.select([master, stdin_fd], [], [], wait)
        except Exception:
            break
        if master in r:
            try:
                chunk = os.read(master, 8192)
                if not chunk:
                    reason = "pty_eof"
                    break
                emit({"type": "out", "b64": base64.b64encode(chunk).decode("ascii")})
            except OSError as e:
                if e.errno in (errno.EIO, errno.EBADF):
                    reason = "pty_eof"
                    break
        if stdin_fd in r:
            try:
                in_chunk = os.read(stdin_fd, 4096)
            except OSError:
                reason = "parent_eof"
                break
            if not in_chunk:
                reason = "parent_eof"
                break
            stdin_buf += in_chunk
            while b"\\n" in stdin_buf:
                line, stdin_buf = stdin_buf.split(b"\\n", 1)
                cmd = line.decode("utf-8", "replace").strip()
                if cmd == "CANCEL":
                    reason = "cancelled"
                    kill_tree()
                    break
                elif cmd.startswith("SEND:"):
                    raw_b64 = cmd[5:]
                    try:
                        payload = base64.b64decode(raw_b64)
                        os.write(master, payload)
                    except Exception:
                        pass
            if reason == "cancelled":
                break
finally:
    kill_tree()
    try:
        os.close(master)
    except Exception:
        pass
    emit({"type": "exit", "reason": reason, "code": proc.poll()})
`;

// Static, zero-interpolation Windows ConPTY bidirectional wizard helper.
// Uses in-memory Reflection.Emit P/Invoke (zero Add-Type / csc.exe -> zero black console flash),
// a dedicated per-session authenticated Windows Named Pipe (bypassing PowerShell 5.1 stdin/stdout
// host thread contention), and JobObject KILL_ON_JOB_CLOSE for atomic agy.exe tree cleanup.
const WINDOWS_CONPTY_WIZARD_HELPER = `
$ProgressPreference = 'SilentlyContinue'
$ErrorActionPreference = 'Stop'

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$pipeName = [string]$env:AGY_WIZ_PIPE
$pipeToken = [string]$env:AGY_WIZ_TOKEN
$cliBin = [string]$env:AGY_WIZ_CLI
$ttlSec = 300
[void][int]::TryParse([string]$env:AGY_WIZ_TTL, [ref]$ttlSec)
$ttlSec = [Math]::Max(10, [Math]::Min(600, $ttlSec))
$cols = 1000
[void][int]::TryParse([string]$env:AGY_WIZ_COLS, [ref]$cols)
$cols = [Math]::Max(120, [Math]::Min(2000, $cols))
$rows = 45
[void][int]::TryParse([string]$env:AGY_WIZ_ROWS, [ref]$rows)
$rows = [Math]::Max(24, [Math]::Min(100, $rows))

if ([string]::IsNullOrWhiteSpace($pipeName) -or [string]::IsNullOrWhiteSpace($pipeToken) -or [string]::IsNullOrWhiteSpace($cliBin)) {
  exit 1
}

$pipe = New-Object System.IO.Pipes.NamedPipeClientStream('.', $pipeName, [System.IO.Pipes.PipeDirection]::InOut)
$pipe.Connect(8000)

function Emit-Json($obj) {
  try {
    $line = ($obj | ConvertTo-Json -Compress -Depth 4) + [char]10
    $bytes = $utf8NoBom.GetBytes($line)
    $pipe.Write($bytes, 0, $bytes.Length)
    $pipe.Flush()
  } catch {}
}

Emit-Json @{ type = 'hello'; token = $pipeToken }

$env:TERM = 'xterm-256color'
if ([string]::IsNullOrWhiteSpace($env:SSH_CONNECTION)) {
  $env:SSH_CONNECTION = '127.0.0.1 1 127.0.0.1 22'
}

$reason = 'exited'
$exitCode = $null
$hInRead = [IntPtr]::Zero; $hInWrite = [IntPtr]::Zero
$hOutRead = [IntPtr]::Zero; $hOutWrite = [IntPtr]::Zero
$hPC = [IntPtr]::Zero; $attrList = [IntPtr]::Zero; $hJob = [IntPtr]::Zero
$siBuf = [IntPtr]::Zero; $piBuf = [IntPtr]::Zero; $jBuf = [IntPtr]::Zero; $jobListPtr = [IntPtr]::Zero
$hProc = [IntPtr]::Zero; $hThread = [IntPtr]::Zero
$fsOut = $null
$attrInit = $false
$K32 = $null

try {
  $asmName = New-Object System.Reflection.AssemblyName('AgyLensWinWizConPty')
  $ab = [System.Reflection.Emit.AssemblyBuilder]::DefineDynamicAssembly($asmName, [System.Reflection.Emit.AssemblyBuilderAccess]::Run)
  $mb = $ab.DefineDynamicModule('NativeMod')
  $tb = $mb.DefineType('K32', 'Public, Abstract, Sealed')
  $cc = [System.Runtime.InteropServices.CallingConvention]::Winapi
  $csU = [System.Runtime.InteropServices.CharSet]::Unicode
  $csA = [System.Runtime.InteropServices.CharSet]::Auto
  $mAttr = [System.Reflection.MethodAttributes]'Public, Static, HideBySig, PinvokeImpl'

  $dllImpCtor = [System.Runtime.InteropServices.DllImportAttribute].GetConstructor(@([string]))
  $dllImpFields = @(
    [System.Runtime.InteropServices.DllImportAttribute].GetField('SetLastError'),
    [System.Runtime.InteropServices.DllImportAttribute].GetField('CharSet'),
    [System.Runtime.InteropServices.DllImportAttribute].GetField('CallingConvention')
  )
  function Add-K32PInvoke($name, $ret, $params, $charSet = $csA) {
    $mi = $tb.DefineMethod($name, $mAttr, $ret, $params)
    $cab = New-Object System.Reflection.Emit.CustomAttributeBuilder($dllImpCtor, @('kernel32.dll'), $dllImpFields, @($true, $charSet, $cc))
    $mi.SetCustomAttribute($cab)
    $mi.SetImplementationFlags([System.Reflection.MethodImplAttributes]::PreserveSig)
  }

  $intPtrRef = [IntPtr].MakeByRefType()
  $uintRef = [uint32].MakeByRefType()
  Add-K32PInvoke 'CreatePipe' ([bool]) @($intPtrRef, $intPtrRef, [IntPtr], [uint32])
  Add-K32PInvoke 'PeekNamedPipe' ([bool]) @([IntPtr], [IntPtr], [uint32], [IntPtr], $uintRef, [IntPtr])
  Add-K32PInvoke 'ReadFile' ([bool]) @([IntPtr], [byte[]], [uint32], $uintRef, [IntPtr])
  Add-K32PInvoke 'WriteFile' ([bool]) @([IntPtr], [byte[]], [uint32], $uintRef, [IntPtr])
  Add-K32PInvoke 'CreatePseudoConsole' ([int]) @([int], [IntPtr], [IntPtr], [uint32], $intPtrRef)
  Add-K32PInvoke 'ClosePseudoConsole' ([void]) @([IntPtr])
  Add-K32PInvoke 'InitializeProcThreadAttributeList' ([bool]) @([IntPtr], [int], [int], $intPtrRef)
  Add-K32PInvoke 'UpdateProcThreadAttribute' ([bool]) @([IntPtr], [uint32], [IntPtr], [IntPtr], [IntPtr], [IntPtr], [IntPtr])
  Add-K32PInvoke 'DeleteProcThreadAttributeList' ([void]) @([IntPtr])
  Add-K32PInvoke 'CreateProcessW' ([bool]) @([string], [System.Text.StringBuilder], [IntPtr], [IntPtr], [bool], [uint32], [IntPtr], [string], [IntPtr], [IntPtr]) $csU
  Add-K32PInvoke 'CreateJobObjectW' ([IntPtr]) @([IntPtr], [IntPtr]) $csU
  Add-K32PInvoke 'SetInformationJobObject' ([bool]) @([IntPtr], [int], [IntPtr], [uint32])
  Add-K32PInvoke 'WaitForSingleObject' ([uint32]) @([IntPtr], [uint32])
  Add-K32PInvoke 'GetExitCodeProcess' ([bool]) @([IntPtr], $uintRef)
  Add-K32PInvoke 'TerminateProcess' ([bool]) @([IntPtr], [uint32])
  Add-K32PInvoke 'CloseHandle' ([bool]) @([IntPtr])
  $K32 = $tb.CreateType()

  if (-not $K32::CreatePipe([ref]$hInRead, [ref]$hInWrite, [IntPtr]::Zero, 0)) {
    throw ('CONPTY_PIPE_ERR:' + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
  if (-not $K32::CreatePipe([ref]$hOutRead, [ref]$hOutWrite, [IntPtr]::Zero, 0)) {
    throw ('CONPTY_PIPE_ERR:' + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }

  $hr = $K32::CreatePseudoConsole((($rows -shl 16) -bor $cols), $hInRead, $hOutWrite, 0, [ref]$hPC)
  if ($hr -ne 0) {
    throw ('CONPTY_UNAVAILABLE:0x' + $hr.ToString('X'))
  }
  [void]$K32::CloseHandle($hInRead); $hInRead = [IntPtr]::Zero
  [void]$K32::CloseHandle($hOutWrite); $hOutWrite = [IntPtr]::Zero

  $ptrSz = [IntPtr]::Size
  $hJob = $K32::CreateJobObjectW([IntPtr]::Zero, [IntPtr]::Zero)
  if ($hJob -eq [IntPtr]::Zero) {
    throw ('CONPTY_JOB_CREATE_ERR:' + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
  $jSz = if ($ptrSz -eq 8) { 144 } else { 112 }
  $jBuf = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($jSz)
  for ($i = 0; $i -lt $jSz; $i++) { [System.Runtime.InteropServices.Marshal]::WriteByte($jBuf, $i, 0) }
  [System.Runtime.InteropServices.Marshal]::WriteInt32($jBuf, 16, 0x00002000)
  if (-not $K32::SetInformationJobObject($hJob, 9, $jBuf, [uint32]$jSz)) {
    throw ('CONPTY_JOB_CONFIG_ERR:' + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
  $jobListPtr = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($ptrSz)
  [System.Runtime.InteropServices.Marshal]::WriteIntPtr($jobListPtr, 0, $hJob)

  $lpSize = [IntPtr]::Zero
  [void]$K32::InitializeProcThreadAttributeList([IntPtr]::Zero, 2, 0, [ref]$lpSize)
  $attrList = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($lpSize)
  if (-not $K32::InitializeProcThreadAttributeList($attrList, 2, 0, [ref]$lpSize)) {
    throw ('CONPTY_ATTR_ERR:' + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
  $attrInit = $true
  if (-not $K32::UpdateProcThreadAttribute($attrList, 0, [IntPtr]0x00020016, $hPC, [IntPtr]$ptrSz, [IntPtr]::Zero, [IntPtr]::Zero)) {
    throw ('CONPTY_ATTR_UPDATE_ERR:' + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
  # Atomically bind the child into the KILL_ON_JOB_CLOSE Job Object inside CreateProcessW
  # via PROC_THREAD_ATTRIBUTE_JOB_LIST (0x0002000D) so no suspended orphan window exists.
  if (-not $K32::UpdateProcThreadAttribute($attrList, 0, [IntPtr]0x0002000D, $jobListPtr, [IntPtr]$ptrSz, [IntPtr]::Zero, [IntPtr]::Zero)) {
    throw ('CONPTY_JOB_ATTR_ERR:' + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }

  $siSz = if ($ptrSz -eq 8) { 112 } else { 72 }
  $siBuf = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($siSz)
  for ($i = 0; $i -lt $siSz; $i++) { [System.Runtime.InteropServices.Marshal]::WriteByte($siBuf, $i, 0) }
  [System.Runtime.InteropServices.Marshal]::WriteInt32($siBuf, 0, $siSz)
  [System.Runtime.InteropServices.Marshal]::WriteInt32($siBuf, $(if ($ptrSz -eq 8) { 60 } else { 44 }), 1)
  [System.Runtime.InteropServices.Marshal]::WriteInt16($siBuf, $(if ($ptrSz -eq 8) { 64 } else { 48 }), 0)
  [System.Runtime.InteropServices.Marshal]::WriteIntPtr($siBuf, $(if ($ptrSz -eq 8) { 104 } else { 68 }), $attrList)

  $piSz = 2 * $ptrSz + 8
  $piBuf = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($piSz)
  for ($i = 0; $i -lt $piSz; $i++) { [System.Runtime.InteropServices.Marshal]::WriteByte($piBuf, $i, 0) }

  $cmdLineText = [string]$env:AGY_WIZ_CMDLINE
  $appName = [string]$env:AGY_WIZ_APP
  if ([string]::IsNullOrWhiteSpace($cmdLineText)) { $cmdLineText = '"' + $cliBin + '"' }
  if ([string]::IsNullOrWhiteSpace($appName)) { $appName = $cliBin }
  $cmdBuf = New-Object System.Text.StringBuilder($cmdLineText)
  $workDir = if (-not [string]::IsNullOrWhiteSpace($env:TEMP)) { $env:TEMP } else { [System.IO.Path]::GetTempPath() }
  $flags = [uint32]0x00080000
  if (-not $K32::CreateProcessW($appName, $cmdBuf, [IntPtr]::Zero, [IntPtr]::Zero, $false, $flags, [IntPtr]::Zero, $workDir, $siBuf, $piBuf)) {
    throw ('CONPTY_SPAWN_ERR:' + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error())
  }
  $hProc = [System.Runtime.InteropServices.Marshal]::ReadIntPtr($piBuf, 0)
  $hThread = [System.Runtime.InteropServices.Marshal]::ReadIntPtr($piBuf, $ptrSz)
  $childPid = [System.Runtime.InteropServices.Marshal]::ReadInt32($piBuf, 2 * $ptrSz)

  Emit-Json @{ type = 'started'; pid = $childPid }

  $hPipe = $pipe.SafePipeHandle.DangerousGetHandle()
  $outBuf = New-Object byte[] 8192
  $inBuf = New-Object byte[] 4096
  $inAcc = New-Object System.Collections.Generic.List[byte]

  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $ttlMs = $ttlSec * 1000
  $done = $false

  while (-not $done) {
    if ($sw.ElapsedMilliseconds -ge $ttlMs) {
      $reason = 'timeout'
      break
    }

    $didIo = $false

    # Non-blocking ConPTY output drain via PeekNamedPipe + ReadFile
    [uint32]$outAvail = 0
    if ($K32::PeekNamedPipe($hOutRead, [IntPtr]::Zero, 0, [IntPtr]::Zero, [ref]$outAvail, [IntPtr]::Zero)) {
      if ($outAvail -gt 0) {
        [uint32]$got = 0
        $toRead = [uint32][Math]::Min([int64]$outAvail, [int64]$outBuf.Length)
        if ($K32::ReadFile($hOutRead, $outBuf, $toRead, [ref]$got, [IntPtr]::Zero) -and $got -gt 0) {
          Emit-Json @{ type = 'out'; b64 = [Convert]::ToBase64String($outBuf, 0, [int]$got) }
          $didIo = $true
        }
      }
    } else {
      $errOut = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
      if ($errOut -eq 109) {
        $reason = 'pty_eof'
        break
      }
    }

    # Non-blocking Named Pipe command poll (zero PowerShell host contention!)
    [uint32]$inAvail = 0
    if ($K32::PeekNamedPipe($hPipe, [IntPtr]::Zero, 0, [IntPtr]::Zero, [ref]$inAvail, [IntPtr]::Zero)) {
      if ($inAvail -gt 0) {
        $gotIn = $pipe.Read($inBuf, 0, [int][Math]::Min([int64]$inAvail, [int64]$inBuf.Length))
        if ($gotIn -le 0) {
          $reason = 'parent_eof'
          break
        }
        $didIo = $true
        for ($i = 0; $i -lt $gotIn; $i++) {
          $b = $inBuf[$i]
          if ($b -eq 10) {
            $lineBytes = $inAcc.ToArray()
            $inAcc.Clear()
            $cmd = $utf8NoBom.GetString($lineBytes).Trim()
            if ($cmd -eq 'CANCEL') {
              $reason = 'cancelled'
              $done = $true
              break
            } elseif ($cmd.StartsWith('SEND:')) {
              try {
                $payload = [Convert]::FromBase64String($cmd.Substring(5))
                if ($payload.Length -gt 0) {
                  [uint32]$written = 0
                  [void]$K32::WriteFile($hInWrite, $payload, [uint32]$payload.Length, [ref]$written, [IntPtr]::Zero)
                }
              } catch {}
            }
          } elseif ($b -ne 13) {
            $inAcc.Add($b)
          }
        }
      }
    } else {
      $errIn = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
      if ($errIn -eq 109 -or $errIn -eq 233) {
        $reason = 'parent_eof'
        break
      }
    }

    if ($done) { break }

    if ($K32::WaitForSingleObject($hProc, 0) -eq 0) {
      for ($d = 0; $d -lt 8; $d++) {
        [uint32]$tailAvail = 0
        if (-not $K32::PeekNamedPipe($hOutRead, [IntPtr]::Zero, 0, [IntPtr]::Zero, [ref]$tailAvail, [IntPtr]::Zero) -or $tailAvail -eq 0) { break }
        [uint32]$tailGot = 0
        $toTail = [uint32][Math]::Min([int64]$tailAvail, [int64]$outBuf.Length)
        if ($K32::ReadFile($hOutRead, $outBuf, $toTail, [ref]$tailGot, [IntPtr]::Zero) -and $tailGot -gt 0) {
          Emit-Json @{ type = 'out'; b64 = [Convert]::ToBase64String($outBuf, 0, [int]$tailGot) }
        } else { break }
      }
      $reason = 'exited'
      break
    }

    if (-not $didIo) {
      [System.Threading.Thread]::Sleep(20)
    }
  }
} catch {
  $reason = 'helper_error:' + $_.Exception.Message
} finally {
  if ($null -ne $K32) {
    if ($hProc -ne [IntPtr]::Zero) {
      try {
        [uint32]$ec = 0
        if ($K32::WaitForSingleObject($hProc, 0) -eq 0 -and $K32::GetExitCodeProcess($hProc, [ref]$ec)) {
          $exitCode = [int]$ec
        } else {
          [void]$K32::TerminateProcess($hProc, 0)
        }
      } catch {}
      [void]$K32::CloseHandle($hProc)
    }
    if ($hThread -ne [IntPtr]::Zero) { [void]$K32::CloseHandle($hThread) }
    if ($hJob -ne [IntPtr]::Zero) { [void]$K32::CloseHandle($hJob) }
    if ($hOutRead -ne [IntPtr]::Zero) {
      try {
        $sfhDrain = New-Object Microsoft.Win32.SafeHandles.SafeFileHandle($hOutRead, $false)
        $fsOut = New-Object System.IO.FileStream($sfhDrain, [System.IO.FileAccess]::Read, 4096, $false)
        [void]$fsOut.CopyToAsync([System.IO.Stream]::Null)
      } catch {}
    }
    if ($hPC -ne [IntPtr]::Zero) { try { $K32::ClosePseudoConsole($hPC) } catch {} }
    if ($null -ne $fsOut) { try { $fsOut.Dispose() } catch {} }
    if ($hInRead -ne [IntPtr]::Zero) { [void]$K32::CloseHandle($hInRead) }
    if ($hInWrite -ne [IntPtr]::Zero) { [void]$K32::CloseHandle($hInWrite) }
    if ($hOutRead -ne [IntPtr]::Zero) { [void]$K32::CloseHandle($hOutRead) }
    if ($hOutWrite -ne [IntPtr]::Zero) { [void]$K32::CloseHandle($hOutWrite) }
    if ($attrInit) { $K32::DeleteProcThreadAttributeList($attrList) }
  }
  if ($attrList -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($attrList) }
  if ($siBuf -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($siBuf) }
  if ($piBuf -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($piBuf) }
  if ($jBuf -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($jBuf) }
  if ($jobListPtr -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($jobListPtr) }
  Emit-Json @{ type = 'exit'; reason = $reason; code = $exitCode }
  try { $pipe.Dispose() } catch {}
}
`;

export function stripAnsi(raw) {
  return String(raw || '')
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_ESC_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
}

/**
 * Extract and strictly validate Google OAuth PKCE URL from stripped PTY output
 * (handles terminal line-wrapping across box borders).
 */
export function extractVerifiedOAuthUrl(cleanText) {
  const text = String(cleanText || '');
  const idx = text.indexOf('https://accounts.google.com/o/oauth2/');
  if (idx < 0) return '';
  const tail = text.slice(idx, idx + 2000);
  const lines = tail.split('\n');
  let joined = '';
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) break;
    if (/^[─━═\-]{6,}$/.test(trimmed)) break;
    if (/^(?:Copy and paste|After authenticating|Click here|→|↑|shift\+)/i.test(trimmed)) break;
    // Strip any trailing box-drawing / non-ASCII separator attached on the same line
    const asciiPart = trimmed.replace(/[^\x21-\x7E].*$/, '');
    if (!asciiPart) break;
    if (joined && /\s/.test(trimmed) && !trimmed.startsWith('https://')) break;
    joined += asciiPart;
    if (asciiPart.length < trimmed.length) break;
  }
  const urlMatch = joined.match(/^https:\/\/accounts\.google\.com\/o\/oauth2\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/);
  if (!urlMatch) return '';
  try {
    const u = new URL(urlMatch[0]);
    if (u.protocol !== 'https:' || u.hostname !== 'accounts.google.com') return '';
    if (!u.pathname.startsWith('/o/oauth2/')) return '';
    const redir = u.searchParams.get('redirect_uri') || '';
    const method = u.searchParams.get('code_challenge_method') || '';
    const challenge = u.searchParams.get('code_challenge') || '';
    const state = u.searchParams.get('state') || '';
    const clientId = u.searchParams.get('client_id') || '';
    if (!clientId || !state || !challenge || method !== 'S256') return '';
    if (!redir.startsWith('https://antigravity.google/')) return '';
    return u.toString();
  } catch {
    return '';
  }
}

export function hasAuthCodePrompt(cleanText) {
  const s = String(cleanText || '');
  return /authorization code\.\.\./i.test(s) || /paste it below/i.test(s);
}

export function validateAuthCodeInput(rawCode) {
  if (typeof rawCode !== 'string') {
    return { ok: false, error: 'Authorization code must be a string' };
  }
  // Reject any control characters / newlines / ANSI escapes BEFORE trimming so injection attempts fail explicitly
  if (/[\x00-\x1F\x7F]/.test(rawCode)) {
    return { ok: false, error: 'Authorization code contains disallowed control characters' };
  }
  const trimmed = rawCode.trim();
  if (!AUTH_CODE_RE.test(trimmed)) {
    return { ok: false, error: 'Authorization code must be 8-512 printable non-whitespace ASCII characters' };
  }
  return { ok: true, code: trimmed };
}

function defaultSpawnPtyHelper({ cliPath, ttlSec, cols, rows, env, platform = process.platform, resolvePowerShellFn = resolveWindowsPowerShellBinary }) {
  if (platform === 'win32') {
    const psBin = resolvePowerShellFn(env);
    if (!psBin) {
      throw new Error('PowerShell is not available for Windows ConPTY login wizard');
    }
    const isWinCmd = /\.(cmd|bat)$/i.test(String(cliPath || ''));
    if (isWinCmd && /[&|<>^()%!"]/.test(String(cliPath || ''))) {
      throw new Error('Unsafe characters in Windows .cmd/.bat CLI path');
    }
    const comSpec = String(env?.ComSpec || env?.COMSPEC || 'C:\\Windows\\System32\\cmd.exe');
    const appPath = isWinCmd ? comSpec : String(cliPath || '');
    const cmdLine = isWinCmd
      ? `${quoteWinArg(comSpec)} /d /s /c "${quoteWinArg(String(cliPath || ''))}"`
      : quoteWinArg(String(cliPath || ''));

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'agy-lens-wiz-'));
    const ps1File = path.join(tmpDir, 'wizard_conpty.ps1');
    writeFileSync(ps1File, WINDOWS_CONPTY_WIZARD_HELPER, { encoding: 'utf8', flag: 'wx' });

    const pipeName = `agy-lens-wiz-${randomBytes(16).toString('hex')}`;
    const pipePath = `\\\\.\\pipe\\${pipeName}`;
    const pipeToken = randomBytes(16).toString('hex');

    const proxy = new EventEmitter();
    proxy.stdout = new PassThrough();
    proxy.stdin = new PassThrough();
    proxy.pid = 0;
    proxy.exitCode = null;
    proxy.signalCode = null;
    proxy.killed = false;

    let activeSock = null;
    let authed = false;
    let psChild = null;
    let cleaned = false;
    const pendingWrites = [];

    const cleanupAll = () => {
      if (cleaned) return;
      cleaned = true;
      try {
        server.close();
      } catch {
        // ignore
      }
      try {
        activeSock?.destroy();
      } catch {
        // ignore
      }
      try {
        proxy.stdout.end();
      } catch {
        // ignore
      }
      try {
        rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup errors
      }
    };

    proxy.stdin.on('data', (chunk) => {
      if (activeSock && authed && !activeSock.destroyed) {
        try {
          activeSock.write(chunk);
        } catch {
          // ignore
        }
      } else if (pendingWrites.length < 32) {
        pendingWrites.push(chunk);
      }
    });
    proxy.stdin.on('end', () => {
      if (activeSock && !activeSock.destroyed) {
        try {
          activeSock.end();
        } catch {
          // ignore
        }
      }
    });

    proxy.kill = (sig) => {
      proxy.killed = true;
      try {
        activeSock?.destroy();
      } catch {
        // ignore
      }
      try {
        psChild?.kill(sig);
      } catch {
        // ignore
      }
    };

    const server = net.createServer((sock) => {
      if (activeSock) {
        sock.destroy();
        return;
      }
      activeSock = sock;
      try {
        server.close();
      } catch {
        // ignore
      }
      let handshakeBuf = '';
      sock.on('data', (chunk) => {
        if (!authed) {
          handshakeBuf += chunk.toString('utf8');
          const nl = handshakeBuf.indexOf('\n');
          if (nl < 0) {
            if (handshakeBuf.length > 1024) sock.destroy();
            return;
          }
          const firstLine = handshakeBuf.slice(0, nl).trim();
          const rest = handshakeBuf.slice(nl + 1);
          try {
            const msg = JSON.parse(firstLine);
            if (msg?.type !== 'hello' || msg?.token !== pipeToken) {
              sock.destroy();
              return;
            }
          } catch {
            sock.destroy();
            return;
          }
          authed = true;
          while (pendingWrites.length > 0 && !sock.destroyed) {
            try {
              sock.write(pendingWrites.shift());
            } catch {
              break;
            }
          }
          if (proxy.stdin.writableEnded && !sock.destroyed) {
            try {
              sock.end();
            } catch {
              // ignore
            }
          }
          if (rest) proxy.stdout.write(rest);
          return;
        }
        proxy.stdout.write(chunk);
      });
      sock.on('error', () => {
        // ignore broken pipe errors on shutdown
      });
    });
    server.maxConnections = 1;
    server.on('error', (err) => {
      cleanupAll();
      proxy.emit('error', err);
    });

    server.listen(pipePath, () => {
      const childEnv = {
        ...env,
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
        AGY_WIZ_PIPE: pipeName,
        AGY_WIZ_TOKEN: pipeToken,
        AGY_WIZ_CLI: String(cliPath || ''),
        AGY_WIZ_APP: appPath,
        AGY_WIZ_CMDLINE: cmdLine,
        AGY_WIZ_TTL: String(ttlSec),
        AGY_WIZ_COLS: String(Math.max(cols || 500, 1000)),
        AGY_WIZ_ROWS: String(rows || 45),
      };
      psChild = spawn(
        psBin,
        [
          '-NoProfile',
          '-NonInteractive',
          '-WindowStyle',
          'Hidden',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          ps1File,
        ],
        {
          cwd: tmpDir,
          env: childEnv,
          stdio: ['ignore', 'ignore', 'ignore'],
          windowsHide: true,
        }
      );
      proxy.pid = psChild.pid || 0;
      psChild.once('error', (err) => {
        cleanupAll();
        proxy.emit('error', err);
      });
      psChild.once('exit', (code, signal) => {
        proxy.exitCode = code;
        proxy.signalCode = signal;
        proxy.emit('exit', code, signal);
      });
      psChild.once('close', (code, signal) => {
        proxy.exitCode = code;
        proxy.signalCode = signal;
        cleanupAll();
        proxy.emit('close', code, signal);
      });
    });

    return proxy;
  }

  return spawn('python3', ['-u', '-c', POSIX_PTY_WIZARD_HELPER, cliPath, String(ttlSec), String(cols), String(rows)], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...(env || {}), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    windowsHide: true,
  });
}

export function createCliLoginWizard({
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  sessionTtlMs = DEFAULT_SESSION_TTL_MS,
  resolveCliPathFn = resolveAgyCliPath,
  resolvePowerShellFn = resolveWindowsPowerShellBinary,
  fetchUsageFn = fetchAgyUsageRaw,
  getCurrentIdentityFn = null,
  spawnPtyHelperFn = defaultSpawnPtyHelper,
  acquireAuthOpLockFn = null,
  onPostLoginSync = null,
  nowFn = () => Date.now(),
} = {}) {
  const isPosix = platform === 'linux' || platform === 'darwin';
  const isWin = platform === 'win32';
  const isSupported = () => {
    if (isPosix) return true;
    if (isWin) return Boolean(resolvePowerShellFn(env));
    return false;
  };
  const isRemoteSsh = Boolean(env?.SSH_CONNECTION || env?.SSH_CLIENT || env?.SSH_TTY);

  let session = null;
  let closed = false;
  let sessionGen = 0;

  function isSessionAlive(s, expectedStates = null) {
    if (closed || !s || session !== s || s.cancelled || s.gen !== sessionGen) return false;
    if (expectedStates && !expectedStates.includes(s.state)) return false;
    return true;
  }

  function makeIdleStatus({ readOnly = false } = {}) {
    return {
      supported: isSupported(),
      platform,
      isRemoteSsh,
      defaultExpanded: platform === 'linux' || isRemoteSsh,
      state: 'idle',
      sessionId: '',
      mode: '',
      currentAccount: null,
      authUrl: '',
      awaitingCodePrompt: false,
      pkceVerified: false,
      errorCode: '',
      error: '',
      result: null,
      startedAt: null,
      expiresAt: null,
      readOnly: Boolean(readOnly),
    };
  }

  function getStatus({ readOnly = false } = {}) {
    if (!session) return makeIdleStatus({ readOnly });
    if (readOnly) {
      // Never leak active sessionId, email, or authUrl to read-only companion viewers
      return {
        ...makeIdleStatus({ readOnly: true }),
        state: session.state,
        mode: session.mode,
        startedAt: session.startedAt,
        expiresAt: session.expiresAt,
      };
    }
    return {
      supported: isSupported(),
      platform,
      isRemoteSsh,
      defaultExpanded: platform === 'linux' || isRemoteSsh,
      state: session.state,
      sessionId: session.id,
      mode: session.mode,
      currentAccount: session.currentAccount || null,
      authUrl: session.state === 'awaiting_code' ? session.authUrl : '',
      awaitingCodePrompt: session.state === 'awaiting_code',
      pkceVerified: Boolean(session.authUrl),
      errorCode: session.errorCode || '',
      error: session.error || '',
      result: session.result || null,
      startedAt: session.startedAt,
      expiresAt: session.expiresAt,
      readOnly: false,
    };
  }

  function sendToChild(child, text) {
    if (!child || !child.stdin || child.stdin.destroyed || child.killed) return false;
    try {
      const b64 = Buffer.from(text, 'utf8').toString('base64');
      child.stdin.write(`SEND:${b64}\n`);
      return true;
    } catch {
      return false;
    }
  }

  function forceKillPidTree(pid, sig = 'SIGKILL') {
    if (isWin) return; // Windows cleanup relies on JobObject owned by the helper process to avoid PID-reuse races
    const n = Number(pid);
    if (!Number.isInteger(n) || n <= 1) return;
    try {
      process.kill(-n, sig);
    } catch {
      try {
        process.kill(n, sig);
      } catch {
        // already exited
      }
    }
  }

  function killHelperProcessWindows(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill();
    } catch {
      // ignore
    }
    const pid = Number(child.pid);
    if (Number.isInteger(pid) && pid > 1) {
      try {
        execFile('taskkill', ['/PID', String(pid), '/T', '/F'], {
          timeout: 3000,
          windowsHide: true,
        }, () => {});
      } catch {
        // ignore
      }
    }
  }

  function killChild(child, agyPid = 0, { immediate = false } = {}) {
    if (!child && !(Number(agyPid) > 1)) return;
    try {
      if (child?.stdin && !child.stdin.destroyed) {
        child.stdin.write('CANCEL\n');
        child.stdin.end();
      }
    } catch {
      // ignore
    }
    if (isWin) {
      if (immediate) {
        killHelperProcessWindows(child);
        return;
      }
      // Closing stdin + CANCEL lets the PowerShell helper terminate agy and close its JobObject cleanly;
      // if the helper is still alive after 1.5s, kill the helper (which closes the JobObject handle and
      // atomically terminates the entire agy.exe tree in kernel).
      const tWin = setTimeout(() => {
        killHelperProcessWindows(child);
      }, 1500);
      tWin.unref?.();
      return;
    }
    if (immediate) {
      forceKillPidTree(agyPid, 'SIGTERM');
      try {
        child?.kill('SIGTERM');
      } catch {
        // ignore
      }
      forceKillPidTree(agyPid, 'SIGKILL');
      try {
        child?.kill('SIGKILL');
      } catch {
        // ignore
      }
      return;
    }
    // Give Python helper a short grace window to handle CANCEL and run kill_tree() cleanly;
    // then escalate to SIGTERM -> SIGKILL on both helper and grandchild agy process group.
    const tTerm = setTimeout(() => {
      forceKillPidTree(agyPid, 'SIGTERM');
      try {
        child?.kill('SIGTERM');
      } catch {
        // ignore
      }
    }, 500);
    tTerm.unref?.();
    const tKill = setTimeout(() => {
      forceKillPidTree(agyPid, 'SIGKILL');
      try {
        child?.kill('SIGKILL');
      } catch {
        // ignore
      }
    }, 1800);
    tKill.unref?.();
  }

  function cleanupSession(s, { nextState = null, errorCode = '', error = '', result = null, immediate = false } = {}) {
    if (!s || session !== s) return;
    if (nextState === 'cancelled' || immediate) {
      s.cancelled = true;
    }
    if (s.ttlTimer) {
      clearTimeout(s.ttlTimer);
      s.ttlTimer = null;
    }
    if (s.phaseTimer) {
      clearTimeout(s.phaseTimer);
      s.phaseTimer = null;
    }
    if (s.verifyPollTimer) {
      clearInterval(s.verifyPollTimer);
      s.verifyPollTimer = null;
    }
    if (s.child || s.agyPid) {
      const c = s.child;
      const p = s.agyPid || 0;
      s.child = null;
      s.agyPid = 0;
      killChild(c, p, { immediate });
    }
    if (typeof s.cancelPhase === 'function') {
      const cancelPhaseFn = s.cancelPhase;
      s.cancelPhase = null;
      try {
        cancelPhaseFn();
      } catch {
        // ignore
      }
    }
    if (s.releaseLock) {
      const rel = s.releaseLock;
      s.releaseLock = null;
      try {
        rel();
      } catch {
        // ignore
      }
    }
    if (nextState) {
      s.state = nextState;
      s.errorCode = errorCode;
      s.error = error;
      s.result = result;
      s.authUrl = '';
    }
  }

  function spawnPtyPhase(s, { cliPath, ttlSec, onChunk, onExit }) {
    let child;
    try {
      child = spawnPtyHelperFn({
        cliPath,
        ttlSec,
        cols: isWin ? 1000 : 500,
        rows: 45,
        env,
        platform,
        resolvePowerShellFn,
      });
    } catch (err) {
      queueMicrotask(() => {
        if (session === s) {
          onExit('spawn_error', err?.message || 'Failed spawning PTY helper');
        }
      });
      return null;
    }
    s.child = child;
    s.agyPid = 0;
    let buf = '';
    const utf8Dec = new StringDecoder('utf8');
    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      try {
        const msg = JSON.parse(line);
        if (msg.type === 'started' && Number.isInteger(Number(msg.pid)) && Number(msg.pid) > 1) {
          if (session !== s || s.child !== child) {
            // Session was already cancelled/cleaned up before startup ack arrived -> kill immediately
            if (isWin) killHelperProcessWindows(child);
            else forceKillPidTree(msg.pid, 'SIGKILL');
            return;
          }
          s.agyPid = Number(msg.pid);
          return;
        }
        if (session !== s || s.child !== child) return;
        if (msg.type === 'out' && typeof msg.b64 === 'string') {
          const decoded = utf8Dec.write(Buffer.from(msg.b64, 'base64'));
          buf = (buf + decoded).slice(-24_000);
          onChunk(stripAnsi(buf), stripAnsi(decoded));
        } else if (msg.type === 'exit') {
          const rem = utf8Dec.end();
          if (rem) {
            buf = (buf + rem).slice(-24_000);
            onChunk(stripAnsi(buf), stripAnsi(rem));
          }
          onExit(msg.reason || 'exited', msg.code);
        }
      } catch {
        // ignore malformed helper line
      }
    });
    child.on('error', (err) => {
      if (session !== s || s.child !== child) return;
      onExit('spawn_error', err?.message || 'Failed spawning PTY helper');
    });
    child.on('close', (code) => {
      if (session !== s || s.child !== child) return;
      onExit('closed', code);
    });
    return child;
  }

  function isSignedInPromptReady(clean) {
    const text = String(clean || '');
    if (/not signed in|select login method/i.test(text)) return false;
    const hasPromptLine = /(?:^|\n)\s*[>❯]\s*(?:\n|$)/.test(text);
    const hasStatusBar = /\bctx\s+\d+/i.test(text) || /type a message|\/help/i.test(text);
    return (hasPromptLine && text.length > 40) || hasStatusBar;
  }

  async function runLogoutPhase(s, cliPath) {
    return new Promise((resolve) => {
      let settled = false;
      let promptSeen = false;
      let sentLogoutCmd = false;
      let sentEnter1 = false;
      let sentEnter2 = false;
      let checkingUsage = false;
      const timers = [];
      const addTimer = (fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        timers.push(t);
        return t;
      };
      let pollInterval = null;

      const finish = (ok, reason = '') => {
        if (settled) return;
        settled = true;
        if (s.cancelPhase === cancelThisPhase) {
          s.cancelPhase = null;
        }
        for (const t of timers) clearTimeout(t);
        if (pollInterval) {
          clearInterval(pollInterval);
          pollInterval = null;
        }
        if (s.phaseTimer) {
          clearTimeout(s.phaseTimer);
          s.phaseTimer = null;
        }
        if (s.child || s.agyPid) {
          const c = s.child;
          const p = s.agyPid || 0;
          s.child = null;
          s.agyPid = 0;
          killChild(c, p);
        }
        resolve({ ok, reason });
      };

      const cancelThisPhase = () => finish(false, 'cancelled');
      s.cancelPhase = cancelThisPhase;
      if (!isSessionAlive(s, ['logging_out'])) {
        finish(false, 'cancelled');
        return;
      }

      const dispatchLogoutSequence = (child) => {
        if (settled || sentLogoutCmd || !isSessionAlive(s, ['logging_out']) || s.child !== child) return;
        sentLogoutCmd = true;
        // Type `/logout` first without Enter so the TUI slash-command menu selects `/logout`, then press Enter.
        sendToChild(child, '/logout');
        addTimer(() => {
          if (settled || sentEnter1 || !isSessionAlive(s, ['logging_out']) || s.child !== child) return;
          sentEnter1 = true;
          sendToChild(child, '\r');
          // Secondary Enter fallback in case a slash menu or confirm dialog still needs confirmation
          addTimer(() => {
            if (settled || sentEnter2 || !isSessionAlive(s, ['logging_out']) || s.child !== child) return;
            sentEnter2 = true;
            sendToChild(child, '\r');
          }, 1600);
          // Actively verify auth state via `agy usage --json` in case CLI signs out silently without banner text
          pollInterval = setInterval(async () => {
            if (settled || checkingUsage || !isSessionAlive(s, ['logging_out'])) {
              if (!isSessionAlive(s, ['logging_out'])) finish(false, 'cancelled');
              return;
            }
            checkingUsage = true;
            try {
              const probe = await fetchUsageFn({
                cliPath,
                env,
                platform,
                homeDir,
                allowLegacyFallback: false,
              });
              if (!settled && isSessionAlive(s, ['logging_out']) && !probe?.ok && probe?.code === 'not_authenticated') {
                finish(true, 'verified_logged_out');
              }
            } catch {
              // ignore transient check failure
            } finally {
              checkingUsage = false;
            }
          }, 2200);
          pollInterval.unref?.();
        }, 480);
      };

      s.phaseTimer = setTimeout(() => finish(false, 'logout_timeout'), 25_000);
      s.phaseTimer.unref?.();

      const child = spawnPtyPhase(s, {
        cliPath,
        ttlSec: 30,
        onChunk: (clean) => {
          if (settled) return;
          if (/not signed in|select login method/i.test(clean)) {
            finish(true, sentLogoutCmd ? 'logged_out' : 'already_logged_out');
            return;
          }
          if (!promptSeen && isSignedInPromptReady(clean)) {
            promptSeen = true;
            // Wait briefly for TUI keyboard/Kitty input loop to finish attaching after prompt draws
            addTimer(() => dispatchLogoutSequence(child), 600);
            return;
          }
          if (sentLogoutCmd && !sentEnter1 && /log\s*out/i.test(clean)) {
            sentEnter1 = true;
            addTimer(() => {
              if (!settled && s.child === child) sendToChild(child, '\r');
            }, 150);
          }
          if (sentEnter1 && /signed out|logged out|not signed in|select login method|goodbye/i.test(clean)) {
            finish(true, 'logged_out');
          }
        },
        onExit: () => {
          finish(sentLogoutCmd, sentLogoutCmd ? 'exited_after_logout' : 'exited_before_logout');
        },
      });

      // Fallback: if TUI prompt heuristic didn't match within 4s, dispatch `/logout` sequence once
      addTimer(() => {
        if (!settled && !promptSeen && !sentLogoutCmd && s.child === child) {
          promptSeen = true;
          dispatchLogoutSequence(child);
        }
      }, 4000);
    });
  }

  function startOAuthPhase(s, cliPath) {
    s.state = 'awaiting_url';
    s.authUrl = '';
    let sentSelectOAuth = false;
    let selectFallbackTimer = null;
    let signedInDetectTimer = null;

    const child = spawnPtyPhase(s, {
      cliPath,
      ttlSec: Math.ceil(sessionTtlMs / 1000),
      onChunk: (clean, chunkClean = '') => {
        if (session !== s || s.child !== child) return;
        if (s.state === 'awaiting_url') {
          if (!sentSelectOAuth && /select login method|google oauth/i.test(clean)) {
            sentSelectOAuth = true;
            if (signedInDetectTimer) {
              clearTimeout(signedInDetectTimer);
              signedInDetectTimer = null;
            }
            // Wait briefly for TUI input loop to finish attaching before pressing Enter
            setTimeout(() => {
              if (session === s && s.child === child && s.state === 'awaiting_url') {
                sendToChild(child, '\r');
              }
            }, 450);
          }
          // Fail fast if CLI unexpectedly booted into an already-signed-in interactive prompt
          if (!sentSelectOAuth && !signedInDetectTimer && isSignedInPromptReady(clean)) {
            signedInDetectTimer = setTimeout(() => {
              if (session === s && s.child === child && s.state === 'awaiting_url' && !s.authUrl) {
                cleanupSession(s, {
                  nextState: 'error',
                  errorCode: 'already_signed_in',
                  error: 'CLI is already signed in. Please confirm logout & switch instead.',
                });
              }
            }, 1500);
            signedInDetectTimer.unref?.();
          }
          const url = extractVerifiedOAuthUrl(clean);
          const readyForCode = hasAuthCodePrompt(clean);
          if (url && readyForCode) {
            if (selectFallbackTimer) clearTimeout(selectFallbackTimer);
            if (signedInDetectTimer) clearTimeout(signedInDetectTimer);
            s.authUrl = url;
            s.state = 'awaiting_code';
            return;
          }
        } else if (s.state === 'submitting_code') {
          // Inspect ONLY post-submission PTY output so pre-submit "You are currently not signed in."
          // never false-matches "signed in" and prematurely kills `agy` mid-token-exchange!
          s.postSubmitBuf = ((s.postSubmitBuf || '') + chunkClean).slice(-12_000);
          const postClean = s.postSubmitBuf;
          if (
            /got an error:|token exchange failed|invalid_grant|invalid.*code|authentication failed|failed to exchange|error:/i.test(
              postClean
            )
          ) {
            cleanupSession(s, {
              nextState: 'error',
              errorCode: 'auth_code_rejected',
              error: 'CLI rejected the authorization code (or it expired). Please restart the login wizard.',
            });
            return;
          }
          const postWithoutNeg = postClean.replace(/\bnot\s+signed\s+in\b/gi, '');
          if (
            /signed in|successfully authenticated|type a message|\/help/i.test(postWithoutNeg) ||
            isSignedInPromptReady(postClean)
          ) {
            void probeSubmitSuccess(s, cliPath);
          }
        }
      },
      onExit: (reason) => {
        if (session !== s) return;
        if (selectFallbackTimer) clearTimeout(selectFallbackTimer);
        if (signedInDetectTimer) clearTimeout(signedInDetectTimer);
        if (s.state === 'submitting_code') {
          verifyAndFinalize(s, cliPath).catch(() => {});
        } else if (s.state === 'awaiting_url' || s.state === 'awaiting_code') {
          cleanupSession(s, {
            nextState: reason === 'timeout' ? 'error' : 'cancelled',
            errorCode: reason === 'timeout' ? 'session_timeout' : 'pty_exited',
            error: reason === 'timeout' ? 'Login wizard timed out (5m limit)' : 'CLI login process exited before completion',
          });
        }
      },
    });

    selectFallbackTimer = setTimeout(() => {
      if (session === s && s.child === child && s.state === 'awaiting_url' && !sentSelectOAuth) {
        sentSelectOAuth = true;
        sendToChild(child, '\r');
      }
    }, 4000);
    selectFallbackTimer.unref?.();
  }

  async function probeSubmitSuccess(s, cliPath) {
    if (session !== s || s.state !== 'submitting_code' || s.checkingSubmitUsage) return;
    s.checkingSubmitUsage = true;
    try {
      const probe = await fetchUsageFn({
        cliPath,
        env,
        platform,
        homeDir,
        allowLegacyFallback: false,
      });
      if (session === s && s.state === 'submitting_code' && probe?.ok) {
        await verifyAndFinalize(s, cliPath, { preVerified: true });
      }
    } catch {
      // ignore transient check errors while token exchange is still in flight
    } finally {
      s.checkingSubmitUsage = false;
    }
  }

  async function verifyAndFinalize(s, cliPath, { preVerified = false } = {}) {
    if (!isSessionAlive(s, ['submitting_code', 'awaiting_code', 'awaiting_url'])) return;
    s.state = 'verifying';
    if (s.phaseTimer) {
      clearTimeout(s.phaseTimer);
      s.phaseTimer = null;
    }
    if (s.verifyPollTimer) {
      clearInterval(s.verifyPollTimer);
      s.verifyPollTimer = null;
    }
    if (s.child || s.agyPid) {
      const c = s.child;
      const p = s.agyPid || 0;
      s.child = null;
      s.agyPid = 0;
      killChild(c, p);
    }

    // Verify genuine authentication via official `agy usage --json` (never trust bare PTY exit)
    let verifiedUsage = preVerified ? { ok: true } : null;
    if (!preVerified) {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (!isSessionAlive(s, ['verifying'])) return;
        verifiedUsage = await fetchUsageFn({
          cliPath,
          env,
          platform,
          homeDir,
          allowLegacyFallback: false,
        });
        if (!isSessionAlive(s, ['verifying'])) return;
        if (verifiedUsage?.ok) break;
        await new Promise((r) => setTimeout(r, 1200));
      }
    }
    if (!isSessionAlive(s, ['verifying'])) return;

    if (!verifiedUsage?.ok) {
      cleanupSession(s, {
        nextState: 'error',
        errorCode: verifiedUsage?.code || 'verify_failed',
        error: 'CLI sign-in could not be confirmed. Please retry or check your authorization code.',
      });
      return;
    }

    const completedAtMs = nowFn();
    let syncRes = null;
    let syncErrMsg = '';
    if (typeof onPostLoginSync === 'function') {
      try {
        syncRes = await onPostLoginSync({ wizardCompletedAtMs: completedAtMs });
      } catch (err) {
        syncRes = null;
        syncErrMsg = err?.message || 'Post-login quota sync failed';
      }
    }
    if (!isSessionAlive(s, ['verifying'])) return;
    const syncFailed = Boolean(
      syncErrMsg ||
        (syncRes && (syncRes.ok === false || syncRes.status === 'error' || syncRes.status === 'failed'))
    );
    const syncStatus = syncFailed
      ? syncRes?.status || 'sync_failed'
      : syncRes?.status || 'synced';
    cleanupSession(s, {
      nextState: 'done',
      result: {
        authenticated: true,
        syncOk: !syncFailed,
        syncError: syncErrMsg || (syncFailed ? syncRes?.error || syncRes?.code || 'Quota alignment failed' : ''),
        completedAtMs,
        accountId: syncRes?.accountId || null,
        email: syncRes?.detection?.step1?.email || syncRes?.autoBoundIdentity?.email || '',
        status: syncStatus,
        switchNotice: syncRes?.switchNotice || null,
        proposal: syncRes?.proposal || null,
      },
    });
  }

  async function proceedLogoutAndOAuth(s, cliPath) {
    if (!isSessionAlive(s, ['checking', 'logging_out'])) return;
    s.state = 'logging_out';
    const logoutRes = await runLogoutPhase(s, cliPath);
    if (!isSessionAlive(s, ['logging_out'])) return;
    // Confirm logout actually cleared auth state before spawning login
    const postLogout = await fetchUsageFn({
      cliPath,
      env,
      platform,
      homeDir,
      allowLegacyFallback: false,
    });
    if (!isSessionAlive(s, ['logging_out'])) return;
    if (postLogout?.ok) {
      cleanupSession(s, {
        nextState: 'error',
        errorCode: 'logout_failed',
        error: `CLI /logout did not complete (${logoutRes.reason || 'still_signed_in'}). Please run agy -> /logout in your terminal.`,
      });
      return;
    }
    if (isSessionAlive(s, ['logging_out'])) {
      startOAuthPhase(s, cliPath);
    }
  }

  async function runInitialCheckAndDispatch(s, cliPath, cleanMode) {
    if (!isSessionAlive(s, ['checking'])) return;
    const check = await fetchUsageFn({
      cliPath,
      env,
      platform,
      homeDir,
      allowLegacyFallback: false,
    });
    if (!isSessionAlive(s, ['checking'])) return;
    if (!check?.ok && check?.code !== 'not_authenticated') {
      cleanupSession(s, {
        nextState: 'error',
        errorCode: check?.code || 'probe_failed',
        error: check?.error || 'Could not determine current CLI sign-in status',
      });
      return;
    }
    if (!check?.ok && check?.code === 'not_authenticated') {
      startOAuthPhase(s, cliPath);
      return;
    }
    // CLI is already signed in
    if (cleanMode === 'switch') {
      await proceedLogoutAndOAuth(s, cliPath);
      return;
    }
    let curAcc = null;
    if (typeof getCurrentIdentityFn === 'function') {
      try {
        curAcc = await getCurrentIdentityFn();
      } catch {
        curAcc = null;
      }
    }
    if (!isSessionAlive(s, ['checking'])) return;
    s.currentAccount = curAcc || { signedIn: true };
    s.state = 'confirm_switch';
  }

  async function start({ mode = 'auto', cliPath = '' } = {}) {
    if (closed) {
      return { ok: false, code: 'wizard_closed', error: 'CLI login wizard has been closed' };
    }
    if (!isSupported()) {
      return {
        ok: false,
        code: 'unsupported_platform',
        error: isWin
          ? 'PowerShell is not available for the Windows ConPTY CLI login wizard'
          : 'Interactive CLI login wizard is only supported on Linux, macOS, and Windows (PowerShell + ConPTY)',
      };
    }
    const cleanMode = mode === 'switch' ? 'switch' : mode === 'login' ? 'login' : 'auto';
    const rawResolved = resolveCliPathFn({ cliPath, env, platform, homeDir });
    const resolvedCliPath = typeof rawResolved === 'string' ? rawResolved : String(rawResolved?.cliPath || '');
    if (!resolvedCliPath) {
      return { ok: false, code: 'cli_missing', error: 'Official agy CLI not found' };
    }

    // Refuse overlapping active wizard sessions (including a session currently waiting on acquireAuthOpLockFn)
    if (
      session &&
      !session.cancelled &&
      ['checking', 'confirm_switch', 'logging_out', 'awaiting_url', 'awaiting_code', 'submitting_code', 'verifying'].includes(
        session.state
      )
    ) {
      return {
        ok: false,
        code: 'wizard_already_active',
        error: 'A CLI login wizard session is already in progress',
        status: getStatus(),
      };
    }

    const gen = ++sessionGen;
    const startedAt = nowFn();
    const s = {
      id: randomBytes(16).toString('hex'),
      gen,
      cancelled: false,
      mode: cleanMode,
      state: 'checking',
      cliPath: resolvedCliPath,
      currentAccount: null,
      authUrl: '',
      errorCode: '',
      error: '',
      result: null,
      startedAt,
      expiresAt: startedAt + sessionTtlMs,
      child: null,
      agyPid: 0,
      ttlTimer: null,
      phaseTimer: null,
      verifyPollTimer: null,
      releaseLock: null,
      submitted: false,
    };
    session = s;

    let releaseLock = null;
    if (typeof acquireAuthOpLockFn === 'function') {
      try {
        releaseLock = await acquireAuthOpLockFn();
      } catch (err) {
        if (session === s && !s.cancelled) {
          cleanupSession(s, {
            nextState: 'error',
            errorCode: 'lock_failed',
            error: err?.message || 'Failed acquiring auth operation lock',
          });
        }
        return { ok: false, code: 'lock_failed', error: err?.message || 'Failed acquiring auth operation lock' };
      }
    }
    if (!isSessionAlive(s, ['checking'])) {
      try {
        releaseLock?.();
      } catch {
        // ignore
      }
      return { ok: false, code: 'cancelled', error: 'CLI login wizard was cancelled before starting', status: getStatus() };
    }
    s.releaseLock = releaseLock;

    s.ttlTimer = setTimeout(() => {
      cleanupSession(s, {
        nextState: 'error',
        errorCode: 'session_timeout',
        error: 'Login wizard timed out (5m limit)',
      });
    }, sessionTtlMs);
    s.ttlTimer.unref?.();

    // Run auth check + optional logout asynchronously so HTTP /start responds immediately with live progress state
    runInitialCheckAndDispatch(s, resolvedCliPath, cleanMode).catch((err) => {
      if (isSessionAlive(s)) {
        cleanupSession(s, {
          nextState: 'error',
          errorCode: 'wizard_internal_error',
          error: err?.message || 'CLI login wizard failed unexpectedly',
        });
      }
    });

    return { ok: true, status: getStatus() };
  }

  function confirmSwitch({ sessionId = '' } = {}) {
    if (!session || session.cancelled || session.id !== String(sessionId || '')) {
      return { ok: false, code: 'invalid_session', error: 'No matching active login wizard session' };
    }
    if (session.state !== 'confirm_switch') {
      return {
        ok: false,
        code: 'not_confirming_switch',
        error: 'Login wizard is not waiting for logout confirmation',
      };
    }
    const s = session;
    s.mode = 'switch';
    s.state = 'logging_out';
    proceedLogoutAndOAuth(s, s.cliPath).catch((err) => {
      if (isSessionAlive(s)) {
        cleanupSession(s, {
          nextState: 'error',
          errorCode: 'logout_failed',
          error: err?.message || 'CLI /logout failed',
        });
      }
    });
    return { ok: true, status: getStatus() };
  }

  function submitCode({ sessionId = '', code = '' } = {}) {
    if (!session || session.cancelled || session.id !== String(sessionId || '')) {
      return { ok: false, code: 'invalid_session', error: 'No matching active login wizard session' };
    }
    if (session.state !== 'awaiting_code' || session.submitted || !session.child) {
      return {
        ok: false,
        code: 'not_awaiting_code',
        error: 'Login wizard is not currently waiting for an authorization code',
      };
    }
    const check = validateAuthCodeInput(code);
    if (!check.ok) {
      return { ok: false, code: 'invalid_code', error: check.error };
    }
    // Atomic single-submit transition BEFORE writing to PTY master fd
    session.submitted = true;
    session.state = 'submitting_code';
    session.authUrl = '';
    session.postSubmitBuf = '';
    session.checkingSubmitUsage = false;
    const okWrite = sendToChild(session.child, `${check.code}\r`);
    // Immediately allow GC of validated code string; poll official usage while keeping CLI alive during token exchange
    if (!okWrite) {
      cleanupSession(session, {
        nextState: 'error',
        errorCode: 'pty_write_failed',
        error: 'Failed sending authorization code to CLI process',
      });
      return { ok: false, code: 'pty_write_failed', error: session.error };
    }
    const s = session;
    const rawCli = s.cliPath || resolveCliPathFn({ env, platform, homeDir });
    const verifyCliPath = typeof rawCli === 'string' ? rawCli : String(rawCli?.cliPath || 'agy');
    s.verifyPollTimer = setInterval(() => {
      if (isSessionAlive(s, ['submitting_code'])) {
        void probeSubmitSuccess(s, verifyCliPath);
      }
    }, 1200);
    s.verifyPollTimer.unref?.();
    s.phaseTimer = setTimeout(() => {
      if (isSessionAlive(s, ['submitting_code'])) {
        verifyAndFinalize(s, verifyCliPath).catch(() => {});
      }
    }, 25_000);
    s.phaseTimer.unref?.();
    return { ok: true, status: getStatus() };
  }

  function cancel({ sessionId = '' } = {}) {
    if (!session) return { ok: true, status: getStatus() };
    if (sessionId && session.id !== String(sessionId)) {
      return { ok: false, code: 'invalid_session', error: 'Session ID mismatch' };
    }
    sessionGen++;
    cleanupSession(session, { nextState: 'cancelled', errorCode: '', error: '' });
    return { ok: true, status: getStatus() };
  }

  function close() {
    closed = true;
    sessionGen++;
    if (session) {
      cleanupSession(session, { nextState: 'cancelled', immediate: true });
    }
  }

  return {
    getStatus,
    start,
    confirmSwitch,
    submitCode,
    cancel,
    close,
  };
}
