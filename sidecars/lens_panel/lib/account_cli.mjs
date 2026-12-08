/**
 * CLI handlers for `agy-lens account ...` and `agy-lens config ...`.
 * Designed for human operators and AI Agents alike (supports `--json` across every subcommand).
 */
import { createLensRuntime } from './server_core.mjs';
import {
  createAccount,
  findAccountByIdOrName,
  listAccountsState,
  mergeAccount,
  updateAccount,
} from './accounts.mjs';

function parseFlags(argv) {
  const pos = [];
  const flags = {};
  const boolFlags = new Set(['json', 'reassign-email', 'dry-run', 'help']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--help') {
      flags.help = true;
    } else if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        if (boolFlags.has(key) || i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
          flags[key] = true;
        } else {
          flags[key] = argv[++i];
        }
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function outResult(obj, asJson, lines = []) {
  if (asJson) {
    process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
  } else {
    for (const line of lines) process.stdout.write(line + '\n');
  }
}

function parseBoolArg(raw, flagName) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
  if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
  throw new Error(`Invalid boolean for --${flagName}: "${raw}" (use true|false)`);
}

function printAccountHelp() {
  process.stdout.write(`AGY Lens Account Management CLI

Usage:
  agy-lens account list [--json] [--data-dir <dir>]
  agy-lens account create <name> [--email <addr>] [--tier <tier>] [--color <#hex>] [--note <text>] [--json]
  agy-lens account update <id|name> [--name <new>] [--email <addr>] [--tier <tier>] [--color <#hex>] [--note <text>] [--reassign-email] [--json]
  agy-lens account archive <id|name> [--json]
  agy-lens account unarchive <id|name> [--json]
  agy-lens account merge <from-id|name> <to-id|name> [--anchor-action reassign|delete] [--json]
  agy-lens account switch <id|name> [--scope all|cli|desktop] [--at now|-30m|...] [--note <text>] [--dry-run] [--json]

Tiers: unknown | free | pro_trial | pro | ultra_5x | ultra_20x | custom
`);
}

export async function runAccountCli(argv, { pluginRoot, runSwitch }) {
  const sub = argv[0] || '';
  if (!sub || sub === '-h' || sub === '--help' || sub === 'help') {
    printAccountHelp();
    return;
  }
  if (sub === 'switch' && typeof runSwitch === 'function') {
    await runSwitch(argv.slice(1));
    return;
  }

  const { pos, flags } = parseFlags(argv.slice(1));
  if (flags.help) {
    printAccountHelp();
    return;
  }
  const asJson = Boolean(flags.json);
  const readOnly = sub === 'list';
  const runtime = createLensRuntime({
    pluginRoot,
    dataDir: flags['data-dir'] || null,
    mode: 'standalone',
    readOnly,
  });

  try {
    if (sub === 'list') {
      const st = listAccountsState(runtime.cacheDb);
      const lines = st.accounts.map((a) => {
        const tags = [];
        if (st.activeBySource?.cli === a.id) tags.push('CLI');
        if (st.activeBySource?.desktop === a.id) tags.push('IDE');
        if (a.archivedAt != null) tags.push('ARCHIVED');
        const tagStr = tags.length > 0 ? ` [${tags.join(',')}]` : '';
        return `${a.id.padEnd(20)}  ${a.name.padEnd(18)}  ${(a.externalEmail || '-').padEnd(30)}  ${(a.tier || 'unknown').padEnd(10)}${tagStr}`;
      });
      outResult(st, asJson, lines.length > 0 ? lines : ['No accounts found.']);
      return;
    }

    if (sub === 'create') {
      const name = pos.join(' ').trim() || String(flags.name || '').trim();
      if (!name) throw new Error('Usage: agy-lens account create <name> [--email <addr>] [--tier <tier>]');
      const res = createAccount(runtime.cacheDb, {
        name,
        externalEmail: flags.email !== undefined ? String(flags.email) : undefined,
        tier: flags.tier !== undefined ? String(flags.tier) : undefined,
        color: flags.color !== undefined ? String(flags.color) : undefined,
        note: flags.note !== undefined ? String(flags.note) : undefined,
      });
      outResult(res.account, asJson, [
        `Created account "${res.account.name}" (${res.account.id})${res.account.externalEmail ? ` <${res.account.externalEmail}>` : ''}`,
      ]);
      return;
    }

    if (sub === 'update') {
      const target = pos[0] || String(flags.id || '').trim();
      if (!target) throw new Error('Usage: agy-lens account update <id|name> [--name ...] [--email ...] [--tier ...]');
      const found = findAccountByIdOrName(runtime.cacheDb, target);
      if (!found) throw new Error(`Account "${target}" not found`);
      const patch = { id: found.id };
      if (flags.name !== undefined) patch.name = String(flags.name);
      if (flags.email !== undefined) patch.externalEmail = String(flags.email);
      if (flags.tier !== undefined) patch.tier = String(flags.tier);
      if (flags.color !== undefined) patch.color = String(flags.color);
      if (flags.note !== undefined) patch.note = String(flags.note);
      if (flags['reassign-email']) patch.reassignEmail = true;
      const res = updateAccount(runtime.cacheDb, patch);
      outResult(res.account, asJson, [
        `Updated account "${res.account.name}" (${res.account.id}) email=${res.account.externalEmail || '-'} tier=${res.account.tier}`,
      ]);
      return;
    }

    if (sub === 'archive' || sub === 'unarchive') {
      const target = pos[0] || String(flags.id || '').trim();
      if (!target) throw new Error(`Usage: agy-lens account ${sub} <id|name>`);
      const found = findAccountByIdOrName(runtime.cacheDb, target);
      if (!found) throw new Error(`Account "${target}" not found`);
      const res = updateAccount(runtime.cacheDb, { id: found.id, archived: sub === 'archive' });
      outResult(res.account, asJson, [
        `${sub === 'archive' ? 'Archived' : 'Unarchived'} account "${res.account.name}" (${res.account.id})`,
      ]);
      return;
    }

    if (sub === 'merge') {
      const fromRef = pos[0] || String(flags.from || '').trim();
      const toRef = pos[1] || String(flags.to || '').trim();
      if (!fromRef || !toRef) {
        throw new Error('Usage: agy-lens account merge <from-id|name> <to-id|name> [--anchor-action reassign|delete]');
      }
      const src = findAccountByIdOrName(runtime.cacheDb, fromRef);
      const dst = findAccountByIdOrName(runtime.cacheDb, toRef);
      if (!src) throw new Error(`Source account "${fromRef}" not found`);
      if (!dst) throw new Error(`Target account "${toRef}" not found`);
      const anchorAction = String(flags['anchor-action'] || 'reassign').trim();
      const res = mergeAccount(runtime.cacheDb, {
        fromId: src.id,
        toId: dst.id,
        anchorAction,
      });
      outResult(res, asJson, [
        `Merged account "${src.name}" (${src.id}) -> "${dst.name}" (${dst.id}) [anchors=${anchorAction}]`,
      ]);
      return;
    }

    throw new Error(`Unknown account subcommand "${sub}". Run "agy-lens account --help".`);
  } finally {
    runtime.close();
  }
}

function printConfigHelp() {
  process.stdout.write(`AGY Lens Configuration CLI

Usage:
  agy-lens config get [--json] [--data-dir <dir>]
  agy-lens config set [options] [--json] [--data-dir <dir>]

Options for \`config set\`:
  --lang <zh-CN|en>                      UI language
  --refresh-sec <seconds>                Panel auto-refresh interval (0 to disable)
  --sources <cli,desktop|cli|desktop>    Enabled local telemetry sources
  --default-range <today|5h|7d|30d|all>  Default analytics time range
  --auto-quota-enabled <true|false>      Enable/disable auto quota probing
  --auto-quota-provider <agy_cli_usage|agy_cli_statusline_probe|agy_cli_statusline_bridge>
                                         Auto quota provider (aliases: cli, statusline, bridge)
  --auto-quota-interval-min <minutes>    Auto quota polling interval (intervalMinutes)
  --auto-sync-min <minutes>              Background multi-device auto-sync interval (0 = off)
  --default-device-scope <local_only|all_devices>  Default analytics device scope
  --probe-role <auto|primary|passive>    Multi-device probe role
`);
}

export async function runConfigCli(argv, { pluginRoot }) {
  const sub = argv[0] || '';
  if (!sub || sub === '-h' || sub === '--help' || sub === 'help') {
    printConfigHelp();
    return;
  }

  const { flags } = parseFlags(argv.slice(1));
  if (flags.help) {
    printConfigHelp();
    return;
  }
  const asJson = Boolean(flags.json);
  const readOnly = sub === 'get';
  const runtime = createLensRuntime({
    pluginRoot,
    dataDir: flags['data-dir'] || null,
    mode: 'standalone',
    readOnly,
  });

  try {
    if (sub === 'get') {
      const cfg = runtime.loadConfig();
      const syncStatus = runtime.syncEngine.getStatus();
      const payload = {
        dataDir: runtime.dataDir,
        settings: cfg,
        sync: {
          enabled: syncStatus.config.enabled,
          activeProfileId: syncStatus.config.activeProfileId,
          autoSyncMinutes: syncStatus.config.autoSyncMinutes,
          defaultAnalyticsDeviceScope: syncStatus.config.defaultAnalyticsDeviceScope,
          probeRole: syncStatus.config.probeRole,
          profilesCount: (syncStatus.profiles || []).length,
        },
      };
      outResult(payload, asJson, [
        `DataDir      : ${runtime.dataDir}`,
        `Language     : ${cfg.lang || 'zh-CN'} · Refresh=${cfg.refreshSec}s · DefaultRange=${cfg.defaultRange || '7d'}`,
        `Sources      : desktop=${Boolean(cfg.sources?.desktop)} cli=${Boolean(cfg.sources?.cli)}`,
        `AutoQuota    : enabled=${Boolean(cfg.autoQuota?.enabled)} provider=${cfg.autoQuota?.provider || 'agy_cli'} interval=${cfg.autoQuota?.intervalMinutes ?? 120}m`,
        `Sync         : enabled=${syncStatus.config.enabled} autoSync=${syncStatus.config.autoSyncMinutes}m scope=${syncStatus.config.defaultAnalyticsDeviceScope} profiles=${(syncStatus.profiles || []).length}`,
      ]);
      return;
    }

    if (sub === 'set') {
      const cur = runtime.loadConfig();
      const patch = {};
      if (flags.lang !== undefined) patch.lang = String(flags.lang);
      if (flags['refresh-sec'] !== undefined) patch.refreshSec = Math.max(0, Number(flags['refresh-sec']) || 0);
      if (flags['default-range'] !== undefined) patch.defaultRange = String(flags['default-range']);
      if (flags.sources !== undefined) {
        const list = String(flags.sources)
          .split(',')
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean);
        patch.sources = {
          desktop: list.includes('desktop'),
          cli: list.includes('cli'),
        };
      }
      if (
        flags['auto-quota-enabled'] !== undefined ||
        flags['auto-quota-provider'] !== undefined ||
        flags['auto-quota-interval-min'] !== undefined
      ) {
        patch.autoQuota = { ...(cur.autoQuota || {}) };
        if (flags['auto-quota-enabled'] !== undefined) {
          patch.autoQuota.enabled = parseBoolArg(flags['auto-quota-enabled'], 'auto-quota-enabled');
        }
        if (flags['auto-quota-provider'] !== undefined) {
          const rawProv = String(flags['auto-quota-provider']).trim().toLowerCase();
          const provMap = {
            cli: 'agy_cli_usage',
            usage: 'agy_cli_usage',
            agy_cli: 'agy_cli',
            agy_cli_usage: 'agy_cli_usage',
            statusline: 'agy_cli_statusline_probe',
            pty: 'agy_cli_statusline_probe',
            agy_cli_statusline_probe: 'agy_cli_statusline_probe',
            bridge: 'agy_cli_statusline_bridge',
            agy_cli_statusline_bridge: 'agy_cli_statusline_bridge',
          };
          if (!provMap[rawProv]) {
            throw new Error(
              `Invalid --auto-quota-provider "${flags['auto-quota-provider']}". Use agy_cli_usage | agy_cli_statusline_probe | agy_cli_statusline_bridge (or aliases: cli, statusline, bridge)`
            );
          }
          patch.autoQuota.provider = provMap[rawProv];
        }
        if (flags['auto-quota-interval-min'] !== undefined) {
          patch.autoQuota.intervalMinutes = Math.max(5, Number(flags['auto-quota-interval-min']) || 120);
        }
      }

      let savedSettings = cur;
      if (Object.keys(patch).length > 0) {
        savedSettings = runtime.saveConfig({ ...cur, ...patch });
      }

      const hasSyncPatch =
        flags['auto-sync-min'] !== undefined ||
        flags['default-device-scope'] !== undefined ||
        flags['probe-role'] !== undefined;
      let syncStatus = runtime.syncEngine.getStatus();
      if (hasSyncPatch) {
        syncStatus = await runtime.syncEngine.configure({
          enabled: Boolean(syncStatus.config.enabled),
          autoSyncMinutes: flags['auto-sync-min'] !== undefined ? Number(flags['auto-sync-min']) : undefined,
          defaultAnalyticsDeviceScope:
            flags['default-device-scope'] !== undefined ? String(flags['default-device-scope']) : undefined,
          probeRole: flags['probe-role'] !== undefined ? String(flags['probe-role']) : undefined,
        });
      }

      if (Object.keys(patch).length === 0 && !hasSyncPatch) {
        throw new Error('No configuration options provided. Run "agy-lens config --help".');
      }

      outResult(
        { ok: true, settings: savedSettings, syncConfig: syncStatus.config },
        asJson,
        ['Configuration updated.']
      );
      return;
    }

    throw new Error(`Unknown config subcommand "${sub}". Run "agy-lens config --help".`);
  } finally {
    runtime.close();
  }
}
