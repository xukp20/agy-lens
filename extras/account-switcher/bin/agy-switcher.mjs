#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { paths, risks } from '../lib/paths.mjs';
import { check, errorCode, inspect, lock, SwitchError, uuidRE } from '../lib/fs_safe.mjs';
import { install, installation, purge, uninstall, version } from '../lib/installer.mjs';
import { list, email, protection, summary, vault } from '../lib/vault.mjs';
import { slots } from '../lib/slots.mjs';
import { coldSwitch, launch, validateRequest } from '../lib/cold_switch.mjs';
import { consume, pending, recover } from '../lib/transaction.mjs';

const commands = {
  install: ['target'], uninstall: [], 'purge-vault': ['confirm'], status: [], list: [],
  capture: ['scope', 'label'], switch: ['scope', 'slot', 'no-restart', 'hot'], remove: ['slot'],
  recover: [], 'consume-receipt': ['tx-id'],
};

function parse(args) {
  const json = args.includes('--json');
  const [cmd, ...flags] = args.filter(a => a !== '--json');
  check(Object.hasOwn(commands, cmd) && args.length === flags.length + 1 + Number(json), 'INVALID_COMMAND');
  const opts = {};
  while (flags.length) {
    const flag = flags.shift();
    const name = flag.slice(2);
    check(flag.startsWith('--') && commands[cmd].includes(name) && !Object.hasOwn(opts, name), 'INVALID_OPTION');
    if (['confirm', 'no-restart', 'hot'].includes(name)) opts[name] = true;
    else {
      const value = flags.shift();
      check(value && !value.startsWith('--'), 'MISSING_VALUE');
      opts[name] = value;
    }
  }
  if (cmd === 'remove' || cmd === 'switch') check(uuidRE.test(opts.slot), 'INVALID_SLOT');
  if (opts['tx-id']) check(uuidRE.test(opts['tx-id']), 'INVALID_TRANSACTION');
  if (opts.label) check(/^[\p{L}\p{N} _.-]{1,48}$/u.test(opts.label), 'INVALID_LABEL');
  if (cmd === 'purge-vault') check(opts.confirm, 'CONFIRM_REQUIRED');
  return { cmd, opts };
}

async function main() {
  const { cmd, opts } = parse(process.argv.slice(2));
  const p = paths();
  const linux = p.platform === 'linux';
  const primary = linux ? 'cli' : 'keychain';
  switch (cmd) {
    case 'status': {
      const { installed, enabled } = installation(p);
      const { name, token } = slots(p).active(primary);
      const hubSlot = linux ? slots(p).active('hub') : null;
      return { installed, enabled, version, platform: p.platform, vaultProtection: protection(p),
        protection: protection(p), ...risks(p), hasLock: !!inspect(p.lock), hasJournal: !!inspect(p.journal),
        pendingReceiptsCount: pending(p).length,
        activeSlotSummary: {
          name,
          present: !!token,
          email: token ? email(token) : '',
          ...(linux ? { hubPresent: !!hubSlot?.token, hubEmail: hubSlot?.token ? email(hubSlot.token) : '' } : {}),
        } };
    }
    case 'list': return { slots: list(p) };
    case 'recover': return { receipt: recover(p) };
    case 'consume-receipt': return { receipt: consume(p, opts['tx-id']) };
    case 'switch': {
      const request = { txId: randomUUID(), scope: opts.scope || (linux ? 'cli' : 'desktop'),
        slotId: opts.slot, noRestart: !!opts['no-restart'], hot: !!opts.hot };
      validateRequest(p, request);
      if (!request.hot && (request.scope === 'cli+hub' || (p.platform === 'darwin' && !request.noRestart))) return launch(request);
      const receipt = await coldSwitch(p, request);
      const ok = receipt.status === 'committed' || receipt.status === 'stale_ls';
      return {
        ok,
        mode: 'sync',
        txId: request.txId,
        receipt,
        ...(!ok && receipt.errorCode ? { errorCode: receipt.errorCode } : {}),
        ...(!ok && Array.isArray(receipt.staleProcesses) && receipt.staleProcesses.length
          ? { processes: receipt.staleProcesses }
          : {}),
      };
    }
  }
  const release = lock(p);
  try {
    check(!inspect(p.journal), 'RECOVERY_REQUIRED');
    switch (cmd) {
      case 'install': return install(p, opts.target);
      case 'uninstall': return uninstall(p);
      case 'purge-vault': return purge(p);
      case 'remove':
        vault(p).remove(opts.slot);
        return { removed: true };
      case 'capture': {
        const scope = opts.scope || primary;
        check(linux ? ['cli', 'hub'].includes(scope) : scope === 'keychain', 'INVALID_SCOPE');
        const { token, variant } = slots(p).active(scope);
        check(token, 'NO_ACTIVE_CREDENTIAL');
        return { slot: summary(vault(p).capture(token, { label: opts.label, variant })) };
      }
    }
  } finally {
    release();
  }
}

let result;
try {
  result = { ok: true, ...await main() };
} catch (e) {
  result = { ok: false, errorCode: errorCode(e) };
  if (e instanceof SwitchError && e.processes.length) result.processes = e.processes;
}
if (!result.ok) process.exitCode = 1;
process.stdout.write(JSON.stringify(result, null, process.argv.includes('--json') ? 0 : 2) + '\n');
