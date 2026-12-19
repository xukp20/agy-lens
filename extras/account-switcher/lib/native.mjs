import { spawnSync } from 'node:child_process';
import { win32 } from 'node:path';
import { check } from './fs_safe.mjs';

export const prefix = 'go-keyring-base64:';
export const powershell = win32.join(process.env.SystemRoot || 'C:\\Windows',
  'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

export function security(action, service, account, value, run = spawnSync) {
  check(/^[\w.-]+$/.test(service) && /^[\w.-]+$/.test(account), 'INVALID_KEY');
  const flags = `-s ${service} -a ${account}`;
  const input = {
    get: `find-generic-password ${flags} -w\n`,
    set: `add-generic-password -U ${flags} -w ${value}\n`,
    delete: `delete-generic-password ${flags}\n`,
  }[action];
  if (action === 'set') {
    check(/^(?:go-keyring-base64:)?[A-Za-z0-9+/]+=*$/.test(value), 'INVALID_ENCODING');
    check(Buffer.byteLength(input) < 4096, 'KEYCHAIN_TOO_LARGE');
  }
  const r = run('/usr/bin/security', ['-i'], { input, encoding: 'utf8', timeout: 30000 });
  if (r.status === 44 && action !== 'set') return null;
  check(r.status === 0, 'KEYCHAIN_FAILED');
  return r.stdout.trim();
}

// The script is constant. Only the anonymous stdin pipe carries dynamic data.
const script = String.raw`
$ErrorActionPreference = 'Stop'
$r = [Console]::In.ReadToEnd() | ConvertFrom-Json
$b = [Convert]::FromBase64String($r.data)
if ($r.action -in 'protect','unprotect') {
  Add-Type -AssemblyName System.Security
  $scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
  if ($r.action -eq 'protect') {
    $out = [Security.Cryptography.ProtectedData]::Protect($b,$null,$scope)
  } else {
    $out = [Security.Cryptography.ProtectedData]::Unprotect($b,$null,$scope)
  }
  [Console]::Write([Convert]::ToBase64String($out))
  exit
}
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.ComponentModel;
public static class Store {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct Credential {
    public uint flags, type;
    public string target, comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME modified;
    public int size;
    public IntPtr blob;
    public uint persist, count;
    public IntPtr attributes;
    public string alias, user;
  }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CredRead(string target, uint type, uint flags, out IntPtr ptr);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CredWrite(ref Credential cred, uint flags);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CredDelete(string target, uint type, uint flags);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr ptr);
  public static string Run(string action, string target, byte[] data) {
    if (action == "get") {
      IntPtr ptr;
      if (CredRead(target, 1, 0, out ptr)) {
        try {
          var cred = (Credential)Marshal.PtrToStructure(ptr, typeof(Credential));
          var bytes = new byte[cred.size];
          Marshal.Copy(cred.blob, bytes, 0, bytes.Length);
          return Convert.ToBase64String(bytes);
        } finally { CredFree(ptr); }
      }
    } else if (action == "set") {
      var pinned = GCHandle.Alloc(data, GCHandleType.Pinned);
      try {
        var idx = target.IndexOf(':');
        var user = idx >= 0 && idx + 1 < target.Length ? target.Substring(idx + 1) : "antigravity";
        var cred = new Credential { type=1, target=target, size=data.Length,
          blob=pinned.AddrOfPinnedObject(), persist=2, user=user };
        if (!CredWrite(ref cred, 0)) throw new Win32Exception();
        return "";
      } finally { pinned.Free(); }
    } else if (CredDelete(target, 1, 0)) return "";
    int error = Marshal.GetLastWin32Error();
    if (error == 1168) return "-";
    throw new Win32Exception(error);
  }
}
'@
[Console]::Write([Store]::Run($r.action,$r.target,$b))
`;

export function windows(action, target, bytes, run = spawnSync) {
  const input = JSON.stringify({ action, target, data: bytes?.toString('base64') || '' });
  const r = run(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64')], { input, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  check(r.status === 0, 'WINDOWS_STORE_FAILED');
  const out = r.stdout.trim();
  return out === '-' ? null : Buffer.from(out, 'base64');
}

export function nativeSlot(p, account, bytes) {
  const action = bytes === undefined ? 'get' : bytes === null ? 'delete' : 'set';
  if (p.platform === 'win32') {
    const raw = windows(action, 'gemini:' + account, bytes, p.run);
    if (action !== 'get' || raw === null) return raw;
    const text = raw.toString('utf8').trim();
    if (text.startsWith(prefix)) return Buffer.from(text.slice(prefix.length), 'base64');
    return raw;
  }
  const result = security(action, 'gemini', account, bytes && prefix + bytes.toString('base64'), p.run);
  if (action !== 'get' || result === null) return null;
  if (result.startsWith(prefix)) return Buffer.from(result.slice(prefix.length), 'base64');
  check(result.startsWith('{'), 'INVALID_ENCODING');
  return Buffer.from(result, 'utf8');
}
