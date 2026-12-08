(() => {
  'use strict';
  const M = (window.__AGY_LENS_MODULES__ = window.__AGY_LENS_MODULES__ || {});

  const STRINGS = {
    'zh-CN': {
      sectionTitle: '多设备同步',
      connected: '已连接',
      disabled: '未启用',
      needsUnlock: '已暂停：需要解锁口令',
      syncNow: '立即同步',
      syncing: '同步中…',
      viewDevices: '查看设备',
      lastSync: '上次同步',
      never: '从未',
      devicesCount: '{n} 台设备',
      machineName: '本机名称',
      saveName: '保存',
      defaultScope: '分析默认视图',
      scopeLocal: '本机',
      scopeAll: '全部设备',
      autoSync: '后台自动同步',
      off: '关闭',
      everyMin: '每 {n} 分钟',
      accStore: '远端存储配置（唯一远端）',
      accOnboard: '新设备快速接入（配对 / SSH）',
      accTransfer: '手动备份与导入导出（.agylens）',
      accPeers: '已连接设备管理与隐私说明',
      backendType: '同步方式',
      preset: '快速预设',
      testConn: '测试连接',
      testing: '测试中…',
      saveEnable: '保存并启用',
      saving: '保存中…',
      disableSync: '停用同步',
      passphrase: '端到端加密口令 (E2EE)',
      passphraseHint: '已配置（留空保持不变）',
      rememberKey: '本机保存派生密钥（用于后台自动同步，仅当前系统用户可读）',
      unlockPlaceholder: '输入同步口令以解锁自动同步',
      unlockBtn: '解锁',
      destBoundNote: '安全提示：修改存储地址/桶/仓库将自动清除已存凭据，需重新填写以防凭据泄露。',
      pairTab: '限时配对文件',
      sshTab: 'SSH 一次性拉取',
      pairGenBtn: '生成 15 分钟配对文件',
      pairCodeLabel: '6 词配对码（请安全传输，文件有效期内可解密，用后请删除）',
      pairJoinTitle: '加入已有同步组',
      pairFileLabel: '选择 .agylens-profile 文件',
      pairCodeInput: '输入 6 词配对码（支持整段粘贴自动拆分）',
      pairPreviewBtn: '1. 预览目标配置',
      pairConfirmBtn: '2. 确认目标并接入',
      sshTargetLabel: 'SSH 目标主机（使用严格主机密钥校验）',
      sshPreviewBtn: '预览拉取差异',
      sshRunBtn: '确认拉取',
      exportEnc: '导出加密包 (.agylens)',
      exportPlain: '导出明文 JSON',
      importTitle: '导入离线同步包',
      importDryRun: '预览合并差异',
      importApply: '确认导入',
      privacyTitle: '数据同步边界与信任模型',
      privacyYes: '✅ 同步：账号目录、额度快照与重置记录、按模型/分钟/小时汇总的聚合用量（端到端加密）',
      privacyNo: '🔒 绝不上传：对话正文、提示词、会话标题、会话 ID、工作区路径、本地切号时间线、OAuth 凭据',
      privacyRevoke: '⚠️ 吊销丢失设备：仅点击“从远端删除”不足以阻止其继续写入，须同时吊销其云端访问凭据并轮换同步口令（keyEpoch）。',
      devicesModalTitle: '已同步设备',
      localBadge: '本机',
      filterThisDevice: '在主面板筛选此设备',
      compareAllLink: '查看各设备用量对比…',
      singleDevicesHdr: '单台设备',
      localOnlyTag: '仅本机',
      quotaGlobalTag: '全设备',
      forkBanner: '检测到设备分叉（{n} 台），已自动隔离。请在设备管理中“从远端重拉”恢复。',
      staleBanner: '{n} 台设备同步滞后（>2h），跨设备额度为估算值。',
      calibIncomplete: '部分设备滞后或存在边界桶，已跳过自动校准（~ 估算）',
      ignore: '忽略',
      unignore: '恢复',
      resetFork: '从远端重拉',
      removeLocal: '移除本地',
      removeRemote: '从远端删除',
      confirmRemoteDel: '确认删除远端数据？',
      readOnlyHint: '只读模式下无法执行同步写入或拉取',
      peerFallbackNotice: '所选设备已移除或忽略，已自动切回本机视图。',
      noPeersYet: '暂无其他已同步设备。可在上方生成配对文件或在新设备配置同一远端。',
      activeAccShow: '展开当前活跃账号',
      activeAccHide: '收起活跃账号',
      noActiveAcc: '无活跃账号信息',
      rotateKeyTitle: '轮换加密口令 (keyEpoch)',
      rotateKeyBtn: '轮换口令',
    },
    en: {
      sectionTitle: 'Multi-Device Sync',
      connected: 'Connected',
      disabled: 'Disabled',
      needsUnlock: 'Paused: Passphrase required',
      syncNow: 'Sync Now',
      syncing: 'Syncing…',
      viewDevices: 'Devices',
      lastSync: 'Last sync',
      never: 'Never',
      devicesCount: '{n} devices',
      machineName: 'Machine Name',
      saveName: 'Save',
      defaultScope: 'Default Analytics Scope',
      scopeLocal: 'This Machine',
      scopeAll: 'All Devices',
      autoSync: 'Background Auto-Sync',
      off: 'Off',
      everyMin: 'Every {n} min',
      accStore: 'Remote Storage (Single Remote)',
      accOnboard: 'New Device Onboarding (Pairing / SSH)',
      accTransfer: 'Manual Backup & Export/Import (.agylens)',
      accPeers: 'Connected Devices & Privacy',
      backendType: 'Storage Type',
      preset: 'Preset',
      testConn: 'Test Connection',
      testing: 'Testing…',
      saveEnable: 'Save & Enable',
      saving: 'Saving…',
      disableSync: 'Disable Sync',
      passphrase: 'E2EE Passphrase',
      passphraseHint: 'Configured (leave blank to keep)',
      rememberKey: 'Remember derived key on this device (for background auto-sync; current-user ACL)',
      unlockPlaceholder: 'Enter sync passphrase to unlock',
      unlockBtn: 'Unlock',
      destBoundNote: 'Security: changing endpoint/bucket/repo clears saved credentials to prevent misdirected secrets.',
      pairTab: 'Pairing File',
      sshTab: 'SSH One-Shot Pull',
      pairGenBtn: 'Generate 15m Pairing Profile',
      pairCodeLabel: '6-Word Pairing Code (sealed file is valid until expiry; delete after use)',
      pairJoinTitle: 'Join Existing Sync Group',
      pairFileLabel: 'Select .agylens-profile file',
      pairCodeInput: 'Enter 6-word pairing code (paste full code into first box)',
      pairPreviewBtn: '1. Preview Destination',
      pairConfirmBtn: '2. Approve & Join',
      sshTargetLabel: 'SSH Target (strict host-key checking enforced)',
      sshPreviewBtn: 'Preview Diff',
      sshRunBtn: 'Pull Now',
      exportEnc: 'Export Encrypted (.agylens)',
      exportPlain: 'Export Plaintext JSON',
      importTitle: 'Import Offline Bundle',
      importDryRun: 'Preview Merge Diff',
      importApply: 'Confirm Import',
      privacyTitle: 'Privacy Boundary & Trust Model',
      privacyYes: '✅ Synced (E2EE): account catalog, quota anchors/resets, per-model/minute/hour usage aggregates',
      privacyNo: '🔒 Never uploaded: prompts, responses, titles, conversation IDs, workspace paths, local switch history, OAuth tokens',
      privacyRevoke: '⚠️ Revoking a lost device requires revoking its storage access AND rotating the group passphrase (keyEpoch).',
      devicesModalTitle: 'Synced Devices',
      localBadge: 'Local',
      filterThisDevice: 'Filter in Dashboard',
      compareAllLink: 'Compare All Devices…',
      singleDevicesHdr: 'Single Device',
      localOnlyTag: 'Local only',
      quotaGlobalTag: 'All devices',
      forkBanner: 'Fork detected on {n} peer(s) and quarantined. Use "Rebuild from remote" in Peers to recover.',
      staleBanner: '{n} peer(s) stale (>2h); cross-device quota is an estimate.',
      calibIncomplete: 'Stale peer or boundary bucket present; calibration skipped (~ estimate)',
      ignore: 'Ignore',
      unignore: 'Restore',
      resetFork: 'Rebuild from remote',
      removeLocal: 'Remove local',
      removeRemote: 'Delete remote',
      confirmRemoteDel: 'Confirm remote delete?',
      readOnlyHint: 'Sync push/pull is disabled in read-only mode',
      peerFallbackNotice: 'Selected peer was removed or ignored; switched back to This Machine.',
      noPeersYet: 'No synced peers yet. Export a pairing file or configure the same remote on another device.',
      activeAccShow: 'Show active accounts',
      activeAccHide: 'Hide active accounts',
      noActiveAcc: 'No active account info',
      rotateKeyTitle: 'Rotate Passphrase (keyEpoch)',
      rotateKeyBtn: 'Rotate Key',
    },
  };

  function createSyncUi(ctx) {
    const {
      state,
      getLang,
      getJson,
      postJson,
      isReadOnlyMode,
      renderSettings,
      renderGrid,
      refreshAll,
      fmt: { esc, fmtRelTime, fmtTokens, fmtUsd, getAccountDisplayName },
    } = ctx;

    const st = {
      status: null,
      loading: false,
      busy: false,
      testing: false,
      msg: '',
      msgTone: '',
      openAccordion: '', // single-open accordion: '' | 'store' | 'onboard' | 'transfer' | 'peers'
      onboardTab: 'pair', // 'pair' | 'ssh'
      scopeMenuOpen: false,
      devicesModalOpen: false,
      devicesRange: '7d',
      devicesData: null,
      devicesLoading: false,
      expandedDeviceAccounts: new Set(),
      peerMenuOpenId: '',
      confirmRemoteDeleteId: '',
      // Drafts
      draftType: 'fs',
      draftPreset: 'gdrive',
      draftFields: {},
      draftPassphrase: '',
      draftRememberKey: false,
      draftUnlockPass: '',
      draftMachineName: '',
      // Pairing / Transfer / SSH drafts
      pairingExport: null,
      pairingFileObj: null,
      pairingWords: ['', '', '', '', '', ''],
      pairingPreview: null,
      sshTarget: '',
      sshAcceptNew: false,
      sshPreview: null,
      importBundleObj: null,
      importPassphrase: '',
      importPreview: null,
      exportPassphrase: '',
      rotatePassphrase: '',
      // Fallback notice when selected peer disappears
      fallbackNotice: '',
    };

    function L(key, vars = null) {
      const lang = getLang() === 'en' ? 'en' : 'zh-CN';
      let s = (STRINGS[lang] && STRINGS[lang][key]) || STRINGS['zh-CN'][key] || key;
      if (vars) {
        for (const [k, v] of Object.entries(vars)) {
          s = s.replace(`{${k}}`, String(v));
        }
      }
      return s;
    }

    function initDraftFromStatus(data) {
      if (!data) return;
      if (!st.draftMachineName && data.identity?.displayName) {
        st.draftMachineName = data.identity.displayName;
      }
      const store = data.config?.store;
      if (store && store.type && Object.keys(st.draftFields).length === 0) {
        st.draftType = store.type;
        st.draftPreset = store.preset || store.type;
        st.draftFields = { ...store };
        st.draftRememberKey = Boolean(data.config?.rememberMasterKey);
      } else if (!store && !st.openAccordion) {
        // Default expand store accordion when unconfigured
        st.openAccordion = 'store';
      }
    }

    async function fetchSyncStatus({ silent = true } = {}) {
      if (st.loading) return st.status;
      st.loading = true;
      try {
        const data = await getJson('/api/sync/status');
        st.status = data;
        initDraftFromStatus(data);
        // Validate current deviceScope against active peers (Claude P1 fallback)
        if (state.deviceScope && state.deviceScope.startsWith('peer:')) {
          const pid = state.deviceScope.slice(5);
          const found = (data.peers || []).find((p) => p.machineId === pid && !p.ignored);
          if (!found) {
            state.deviceScope = 'local_only';
            st.fallbackNotice = L('peerFallbackNotice');
          }
        } else if (!state.userChangedDeviceScope && data?.config?.defaultAnalyticsDeviceScope) {
          const hasPeers = (data.peers || []).some((p) => !p.ignored);
          state.deviceScope = hasPeers ? data.config.defaultAnalyticsDeviceScope : 'local_only';
        }
        renderDeviceScopePill();
        if (!silent && state.settingsOpen) renderSettings();
        return data;
      } catch {
        return null;
      } finally {
        st.loading = false;
      }
    }

    function getActivePeers() {
      return (st.status?.peers || []).filter((p) => !p.ignored);
    }

    function getPriorityWarning() {
      const meta = st.status?.syncMeta || state.quotaData?.syncMeta || state.analytics?.syncMeta;
      const warnings = [];
      if (meta?.forkedPeers?.length > 0) {
        warnings.push({
          tone: 'error',
          icon: '✕',
          text: L('forkBanner', { n: meta.forkedPeers.length }),
        });
      }
      if (st.status?.needsUnlock) {
        warnings.push({
          tone: 'warn',
          icon: '▲',
          text: L('needsUnlock'),
        });
      }
      if (meta?.stalePeers?.length > 0) {
        warnings.push({
          tone: 'warn',
          icon: '▲',
          text: L('staleBanner', { n: meta.stalePeers.length }),
        });
      }
      return { primary: warnings[0] || null, extraCount: Math.max(0, warnings.length - 1) };
    }

    function freshnessGlyph(peer) {
      if (peer.forkDetected || peer.lastError) {
        return { ch: '✕', cls: 'err', label: peer.forkDetected ? 'Fork detected' : 'Sync error' };
      }
      if (peer.stale) {
        return { ch: '▲', cls: 'warn', label: 'Stale (>2h)' };
      }
      return { ch: '●', cls: 'ok', label: 'Fresh' };
    }

    function renderDeviceScopePill() {
      const btn = document.getElementById('btn-device-scope');
      const menu = document.getElementById('device-scope-menu');
      if (!btn) return;
      const peers = getActivePeers();
      if (peers.length === 0) {
        btn.classList.add('hidden');
        if (menu) menu.classList.add('hidden');
        return;
      }
      btn.classList.remove('hidden');
      const scope = state.deviceScope || 'local_only';
      let label = L('scopeLocal');
      let icon = '🖥';
      btn.classList.remove('is-all', 'is-peer');
      if (scope === 'all_devices') {
        icon = '🌐';
        label = `${L('scopeAll')} (${peers.length + 1})`;
        btn.classList.add('is-all');
      } else if (scope.startsWith('peer:')) {
        const pid = scope.slice(5);
        const peer = peers.find((p) => p.machineId === pid);
        icon = '🖥';
        label = peer ? peer.displayName : pid;
        btn.classList.add('is-peer');
      }
      btn.innerHTML = `<span class="ds-pill-ico" aria-hidden="true">${icon}</span><span class="ds-pill-lbl truncate">${esc(label)}</span><span class="ds-pill-chev" aria-hidden="true">▾</span>`;
      btn.setAttribute('aria-expanded', String(st.scopeMenuOpen));
      btn.title = label;

      if (!menu) return;
      if (!st.scopeMenuOpen) {
        menu.classList.add('hidden');
        return;
      }
      const ro = isReadOnlyMode();
      const localName = st.status?.identity?.displayName || L('scopeLocal');
      const rows = [
        `<button type="button" class="ds-menu-item ${scope === 'local_only' ? 'active' : ''}" data-sync-scope="local_only">
           <span class="ds-menu-main"><span class="ds-dot ok" aria-hidden="true">●</span><span class="truncate">${esc(L('scopeLocal'))} · ${esc(localName)}</span></span>
         </button>`,
        `<button type="button" class="ds-menu-item ${scope === 'all_devices' ? 'active' : ''}" data-sync-scope="all_devices">
           <span class="ds-menu-main"><span class="ds-dot accent" aria-hidden="true">◉</span><span class="truncate">${esc(L('scopeAll'))} (${peers.length + 1})</span></span>
         </button>`,
        `<div class="ds-menu-sep">${esc(L('singleDevicesHdr'))}</div>`,
        ...peers.map((p) => {
          const g = freshnessGlyph(p);
          const age = p.lastContactAt ? fmtRelTime(p.lastContactAt) : L('never');
          const pScope = `peer:${p.machineId}`;
          return `<button type="button" class="ds-menu-item ${scope === pScope ? 'active' : ''}" data-sync-scope="${esc(pScope)}">
            <span class="ds-menu-main">
              <span class="ds-dot ${g.cls}" aria-label="${esc(g.label)}">${g.ch}</span>
              <span class="truncate">${esc(p.displayName)}</span>
            </span>
            <span class="ds-menu-sub">${esc(p.platform || '?')} · ${esc(age)}</span>
          </button>`;
        }),
        `<div class="ds-menu-divider"></div>`,
        `<button type="button" class="ds-menu-item" data-sync-action="open-devices-modal">
           <span class="ds-menu-main">📊 ${esc(L('compareAllLink'))}</span>
         </button>`,
        `<button type="button" class="ds-menu-item" data-sync-action="quick-sync-now" ${ro || st.busy ? 'disabled' : ''} title="${ro ? esc(L('readOnlyHint')) : ''}">
           <span class="ds-menu-main">↻ ${esc(st.busy ? L('syncing') : L('syncNow'))}</span>
         </button>`,
      ];
      menu.innerHTML = rows.join('');
      menu.classList.remove('hidden');

      const rect = btn.getBoundingClientRect();
      const vw = window.innerWidth || 400;
      const menuW = Math.min(260, vw - 16);
      menu.style.width = `${menuW}px`;
      menu.style.left = `${Math.max(8, Math.min(rect.left, vw - menuW - 8))}px`;
      menu.style.top = `${Math.min(rect.bottom + 4, (window.innerHeight || 600) - 220)}px`;
    }

    async function openDevicesModal() {
      st.scopeMenuOpen = false;
      renderDeviceScopePill();
      st.devicesModalOpen = true;
      renderDevicesModal();
      await loadDevicesData();
    }

    function closeDevicesModal() {
      st.devicesModalOpen = false;
      renderDevicesModal();
    }

    async function loadDevicesData() {
      st.devicesLoading = true;
      renderDevicesModal();
      try {
        const acc = encodeURIComponent(state.accountId || 'all');
        st.devicesData = await getJson(`/api/sync/devices?range=${encodeURIComponent(st.devicesRange)}&account=${acc}`);
      } catch (err) {
        st.devicesData = { error: err.message, devices: [] };
      } finally {
        st.devicesLoading = false;
        renderDevicesModal();
      }
    }

    function renderDevicesModal() {
      const bd = document.getElementById('devices-backdrop');
      const dlg = document.getElementById('devices-modal');
      if (!bd || !dlg) return;
      if (!st.devicesModalOpen) {
        bd.classList.add('hidden');
        dlg.classList.add('hidden');
        return;
      }
      bd.classList.remove('hidden');
      dlg.classList.remove('hidden');
      const ro = isReadOnlyMode();
      const devices = st.devicesData?.devices || [];
      const cardsHtml = st.devicesLoading
        ? `<div class="muted-note" style="padding:16px;text-align:center">Loading…</div>`
        : devices.length === 0
          ? `<div class="muted-note" style="padding:16px;text-align:center">${esc(L('noPeersYet'))}</div>`
          : devices
              .map((d) => {
                const g = d.isLocal
                  ? { ch: '●', cls: 'ok', label: 'Local' }
                  : freshnessGlyph(d);
                const age = d.isLocal ? L('localBadge') : d.lastContactAt ? fmtRelTime(d.lastContactAt) : L('never');
                const k = d.kpi || {};
                const totUsd = Number(k.costUsd || 0);
                const gemPct = totUsd > 0 ? Math.round((Number(k.geminiUsd || 0) / totUsd) * 100) : 100;
                const tpPct = Math.max(0, 100 - gemPct);
                const expanded = st.expandedDeviceAccounts.has(d.machineId);
                const actDesk = d.activeAccounts?.desktop ? getAccountDisplayName(d.activeAccounts.desktop) : '';
                const actCli = d.activeAccounts?.cli ? getAccountDisplayName(d.activeAccounts.cli) : '';
                const actText =
                  actCli || actDesk
                    ? `${actCli ? `CLI: ${actCli}` : ''}${actCli && actDesk ? ' · ' : ''}${actDesk ? `IDE: ${actDesk}` : ''}`
                    : L('noActiveAcc');
                return `
                  <div class="sync-dev-card ${d.ignored ? 'is-ignored' : ''}">
                    <div class="sync-dev-r1">
                      <div class="sync-dev-name-wrap">
                        <span class="ds-dot ${g.cls}" aria-label="${esc(g.label)}">${g.ch}</span>
                        <strong class="truncate">${esc(d.displayName)}</strong>
                        ${d.isLocal ? `<span class="pill xs accent">${esc(L('localBadge'))}</span>` : ''}
                        <span class="pill xs outline">${esc(d.platform || '?')}</span>
                      </div>
                      <span class="muted-note num" style="font-size:10.5px">${esc(age)}</span>
                    </div>
                    <div class="sync-dev-kpis num">
                      <span>${Number(k.turns || 0)} turns</span>
                      <span>·</span>
                      <span>${esc(fmtTokens(k.totalTokens || 0))}</span>
                      <span>·</span>
                      <strong>${esc(fmtUsd(totUsd))}</strong>
                    </div>
                    <div class="sync-pool-bar" title="Gemini ${gemPct}% / 3P ${tpPct}%">
                      <span class="sync-pool-gem" style="width:${gemPct}%"></span>
                      <span class="sync-pool-3p" style="width:${tpPct}%"></span>
                    </div>
                    ${expanded ? `<div class="sync-dev-act">${esc(actText)}</div>` : ''}
                    <div class="sync-dev-foot">
                      <button type="button" class="btn-link" data-sync-action="toggle-dev-acc" data-id="${esc(d.machineId)}">
                        ${esc(expanded ? L('activeAccHide') : L('activeAccShow'))}
                      </button>
                      ${
                        !d.isLocal && !d.ignored
                          ? `<button type="button" class="btn-xs" data-sync-scope="peer:${esc(d.machineId)}" data-close-modal="1">${esc(L('filterThisDevice'))}</button>`
                          : ''
                      }
                    </div>
                  </div>
                `;
              })
              .join('');

      dlg.innerHTML = `
        <div class="sync-modal-head">
          <div class="sync-modal-title-row">
            <h3 id="devices-modal-title">${esc(L('devicesModalTitle'))} (${devices.length})</h3>
            <div style="display:flex;gap:6px;align-items:center">
              <button type="button" class="btn-xs" data-sync-action="quick-sync-now" ${ro || st.busy ? 'disabled' : ''} title="${ro ? esc(L('readOnlyHint')) : ''}">↻ ${esc(st.busy ? L('syncing') : L('syncNow'))}</button>
              <button type="button" class="icon-btn" data-sync-action="close-devices-modal" aria-label="Close">×</button>
            </div>
          </div>
          <div class="seg sync-modal-range">
            ${['today', '7d', '30d']
              .map(
                (r) =>
                  `<button type="button" class="seg-btn ${st.devicesRange === r ? 'active' : ''}" data-sync-action="set-devices-range" data-range="${r}">${r === 'today' ? (getLang() === 'en' ? 'Today' : '今日') : r}</button>`
              )
              .join('')}
          </div>
        </div>
        <div class="sync-modal-body">${cardsHtml}</div>
        <div class="sync-modal-foot muted-note">${esc(L('privacyNo'))}</div>
      `;
    }

    function applyPreset(type, preset) {
      st.draftType = type;
      st.draftPreset = preset;
      const cur = { ...(st.draftFields || {}), type, preset };
      if (type === 'webdav') {
        if (preset === 'jianguoyun') {
          cur.url = 'https://dav.jianguoyun.com/dav/';
          cur.prefix = cur.prefix || 'agy-lens';
        } else if (preset === 'infinicloud') {
          cur.url = cur.url && cur.url.includes('teracloud.jp') ? cur.url : 'https://<node>.teracloud.jp/dav/';
          cur.prefix = cur.prefix || 'agy-lens';
        } else if (preset === 'nextcloud') {
          cur.url = 'https://your-nextcloud.example/remote.php/dav/files/<user>/';
          cur.prefix = cur.prefix || 'agy-lens';
        }
      } else if (type === 's3') {
        if (preset === 'r2') {
          cur.region = 'auto';
          cur.forcePathStyle = true;
          cur.endpoint = cur.endpoint || 'https://<account-id>.r2.cloudflarestorage.com';
        } else if (preset === 'aws') {
          cur.region = cur.region && cur.region !== 'auto' ? cur.region : 'us-east-1';
          cur.endpoint = cur.endpoint || 'https://s3.us-east-1.amazonaws.com';
        } else if (preset === 'b2') {
          cur.region = cur.region && cur.region !== 'auto' ? cur.region : 'us-west-004';
          cur.endpoint = cur.endpoint || 'https://s3.us-west-004.backblazeb2.com';
        }
      } else if (type === 'github') {
        cur.branch = cur.branch || 'agy-lens-sync';
      } else if (type === 'http') {
        cur.url = cur.url || 'http://127.0.0.1:4329';
      }
      st.draftFields = cur;
    }

    function renderStoreForm(ro) {
      const type = st.draftType || 'fs';
      const f = st.draftFields || {};
      const hasCreds = Boolean(st.status?.hasCredentials);
      const hasPass = Boolean(st.status?.hasPassphrase);
      const presetMap = {
        fs: [
          ['gdrive', 'Google Drive'],
          ['onedrive', 'OneDrive'],
          ['icloud', 'iCloud'],
          ['dropbox', 'Dropbox'],
          ['custom', 'Custom'],
        ],
        github: [['github', 'GitHub Private Repo']],
        s3: [
          ['r2', 'Cloudflare R2'],
          ['aws', 'AWS S3'],
          ['b2', 'Backblaze B2'],
          ['generic', 'MinIO / S3'],
        ],
        webdav: [
          ['jianguoyun', '坚果云'],
          ['infinicloud', 'InfiniCLOUD'],
          ['nextcloud', 'Nextcloud'],
          ['generic', 'Generic WebDAV'],
        ],
        http: [
          ['hub', 'agy-lens sync-hub'],
          ['worker', 'CF Worker / HTTP'],
        ],
      };

      let fieldsHtml = '';
      if (type === 'fs') {
        fieldsHtml = `
          <div class="sync-field"><label>Sync Folder Path</label>
            <input type="text" data-sync-field="rootPath" value="${esc(f.rootPath || '')}" placeholder="D:\\Files\\googledrive\\agy-lens" ${ro ? 'disabled' : ''}></div>
          <div class="sync-field"><label>Subfolder Prefix (optional)</label>
            <input type="text" data-sync-field="prefix" value="${esc(f.prefix || '')}" placeholder="agy-lens" ${ro ? 'disabled' : ''}></div>
        `;
      } else if (type === 'github') {
        fieldsHtml = `
          <div class="sync-field"><label>Owner</label><input type="text" data-sync-field="owner" value="${esc(f.owner || '')}" placeholder="username" ${ro ? 'disabled' : ''}></div>
          <div class="sync-field"><label>Private Repo</label><input type="text" data-sync-field="repo" value="${esc(f.repo || '')}" placeholder="agy-lens-sync" ${ro ? 'disabled' : ''}></div>
          <div class="sync-field"><label>Branch</label><input type="text" data-sync-field="branch" value="${esc(f.branch || 'agy-lens-sync')}" ${ro ? 'disabled' : ''}></div>
          <div class="sync-field"><label>Prefix (optional)</label><input type="text" data-sync-field="prefix" value="${esc(f.prefix || '')}" ${ro ? 'disabled' : ''}></div>
          <div class="sync-field"><label>Fine-grained PAT Token</label><input type="password" data-sync-auth="token" placeholder="${hasCreds ? 'Saved (leave blank to keep)' : 'github_pat_...'}" ${ro ? 'disabled' : ''}></div>
        `;
      } else if (type === 's3') {
        fieldsHtml = `
          <div class="sync-field"><label>Endpoint URL</label><input type="text" data-sync-field="endpoint" value="${esc(f.endpoint || '')}" placeholder="https://<account>.r2.cloudflarestorage.com" ${ro ? 'disabled' : ''}></div>
          <div class="sync-field"><label>Bucket</label><input type="text" data-sync-field="bucket" value="${esc(f.bucket || '')}" placeholder="agy-lens" ${ro ? 'disabled' : ''}></div>
          <div class="sync-field"><label>Region</label><input type="text" data-sync-field="region" value="${esc(f.region || 'auto')}" placeholder="auto" ${ro ? 'disabled' : ''}></div>
          <div class="sync-field"><label>Prefix (optional)</label><input type="text" data-sync-field="prefix" value="${esc(f.prefix || '')}" placeholder="sync" ${ro ? 'disabled' : ''}></div>
          <div class="sync-field"><label>Access Key ID</label><input type="password" data-sync-auth="accessKeyId" placeholder="${hasCreds ? 'Saved (leave blank to keep)' : ''}" ${ro ? 'disabled' : ''}></div>
          <div class="sync-field"><label>Secret Access Key</label><input type="password" data-sync-auth="secretAccessKey" placeholder="${hasCreds ? 'Saved (leave blank to keep)' : ''}" ${ro ? 'disabled' : ''}></div>
        `;
      } else if (type === 'webdav') {
        fieldsHtml = `
          <div class="sync-field"><label>WebDAV Server URL</label><input type="text" data-sync-field="url" value="${esc(f.url || '')}" placeholder="https://dav.jianguoyun.com/dav/" ${ro ? 'disabled' : ''}></div>
          <div class="sync-field"><label>Subfolder Prefix</label><input type="text" data-sync-field="prefix" value="${esc(f.prefix || 'agy-lens')}" placeholder="agy-lens" ${ro ? 'disabled' : ''}></div>
          <div class="sync-field"><label>Username</label><input type="text" data-sync-auth="username" placeholder="${hasCreds ? 'Saved (leave blank to keep)' : 'user@example.com'}" ${ro ? 'disabled' : ''}></div>
          <div class="sync-field"><label>App Password</label><input type="password" data-sync-auth="password" placeholder="${hasCreds ? 'Saved (leave blank to keep)' : ''}" ${ro ? 'disabled' : ''}></div>
        `;
      } else if (type === 'http') {
        fieldsHtml = `
          <div class="sync-field"><label>Hub / HTTP URL</label><input type="text" data-sync-field="url" value="${esc(f.url || '')}" placeholder="https://sync.example.com" ${ro ? 'disabled' : ''}></div>
          <div class="sync-field"><label>Prefix (optional)</label><input type="text" data-sync-field="prefix" value="${esc(f.prefix || '')}" ${ro ? 'disabled' : ''}></div>
          <div class="sync-field"><label>Bearer Token</label><input type="password" data-sync-auth="token" placeholder="${hasCreds ? 'Saved (leave blank to keep)' : ''}" ${ro ? 'disabled' : ''}></div>
        `;
      }

      const presets = presetMap[type] || [];
      return `
        <div class="sync-fold-body">
          <div class="sync-field">
            <label>${esc(L('backendType'))}</label>
            <div class="sync-type-pills">
              ${[
                ['fs', 'Folder'],
                ['github', 'GitHub'],
                ['s3', 'S3 / R2'],
                ['webdav', 'WebDAV'],
                ['http', 'HTTP Hub'],
              ]
                .map(
                  ([k, lbl]) =>
                    `<button type="button" class="btn-xs ${type === k ? 'primary' : ''}" data-sync-action="select-type" data-type="${k}" ${ro ? 'disabled' : ''}>${lbl}</button>`
                )
                .join('')}
            </div>
          </div>
          ${
            presets.length > 1
              ? `<div class="sync-field"><label>${esc(L('preset'))}</label>
                 <div class="sync-type-pills">${presets
                   .map(
                     ([pk, pl]) =>
                       `<button type="button" class="btn-xs ${st.draftPreset === pk ? 'primary' : ''}" data-sync-action="select-preset" data-preset="${pk}" ${ro ? 'disabled' : ''}>${pl}</button>`
                   )
                   .join('')}</div></div>`
              : ''
          }
          ${fieldsHtml}
          <div class="muted-note" style="font-size:10.5px">${esc(L('destBoundNote'))}</div>
          <div class="sync-field">
            <label>${esc(L('passphrase'))}</label>
            <input type="password" data-sync-input="passphrase" value="${esc(st.draftPassphrase)}" placeholder="${esc(hasPass ? L('passphraseHint') : 'Min 6 characters')}" ${ro ? 'disabled' : ''}>
          </div>
          <label class="sync-check-row">
            <input type="checkbox" data-sync-input="rememberKey" ${st.draftRememberKey ? 'checked' : ''} ${ro ? 'disabled' : ''}>
            <span>${esc(L('rememberKey'))}</span>
          </label>
          <div class="sync-sticky-actions">
            <button type="button" class="btn-sm" data-sync-action="test-store" ${ro || st.testing ? 'disabled' : ''}>${esc(st.testing ? L('testing') : L('testConn'))}</button>
            <button type="button" class="btn-sm primary" data-sync-action="save-store" ${ro || st.busy ? 'disabled' : ''}>${esc(st.busy ? L('saving') : L('saveEnable'))}</button>
            ${
              st.status?.config?.enabled
                ? `<button type="button" class="btn-sm danger" data-sync-action="disable-sync" ${ro || st.busy ? 'disabled' : ''}>${esc(L('disableSync'))}</button>`
                : ''
            }
          </div>
        </div>
      `;
    }

    function renderOnboardBody(ro) {
      const pairHtml = `
        <div class="sync-sub-block">
          <button type="button" class="btn-sm" data-sync-action="pairing-export" ${ro || st.busy || !st.status?.config?.enabled ? 'disabled' : ''}>${esc(L('pairGenBtn'))}</button>
          ${
            st.pairingExport
              ? `<div class="sync-pair-box">
                   <div class="muted-note" style="font-size:10.5px">${esc(L('pairCodeLabel'))}</div>
                   <div class="sync-code-display mono">${esc(st.pairingExport.pairingCode)}</div>
                   <div style="display:flex;gap:6px;flex-wrap:wrap">
                     <button type="button" class="btn-xs" data-sync-action="download-pairing">Download .agylens-profile</button>
                     <button type="button" class="btn-xs" data-sync-action="copy-pairing-code">Copy Code</button>
                   </div>
                 </div>`
              : ''
          }
        </div>
        <div class="sync-sub-block">
          <strong style="font-size:11.5px">${esc(L('pairJoinTitle'))}</strong>
          <div class="sync-field">
            <label>${esc(L('pairFileLabel'))}</label>
            <input type="file" accept=".agylens-profile,.json" data-sync-file="pairing" ${ro ? 'disabled' : ''}>
          </div>
          <div class="sync-field">
            <label>${esc(L('pairCodeInput'))}</label>
            <div class="sync-word-grid">
              ${st.pairingWords
                .map(
                  (w, i) =>
                    `<input type="text" class="sync-word-in mono" data-sync-word="${i}" value="${esc(w)}" placeholder="w${i + 1}" ${ro ? 'disabled' : ''}>`
                )
                .join('')}
            </div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="btn-sm" data-sync-action="pairing-preview" ${ro || st.busy || !st.pairingFileObj ? 'disabled' : ''}>${esc(L('pairPreviewBtn'))}</button>
            ${
              st.pairingPreview
                ? `<button type="button" class="btn-sm primary" data-sync-action="pairing-join" ${ro || st.busy ? 'disabled' : ''}>${esc(L('pairConfirmBtn'))}</button>`
                : ''
            }
          </div>
          ${
            st.pairingPreview
              ? `<div class="sync-preview-box mono">
                   <div>Type: ${esc(st.pairingPreview.storeType)} · Group: ${esc(st.pairingPreview.syncGroupId)}</div>
                   <div class="truncate">Dest: ${esc(st.pairingPreview.destination)}</div>
                 </div>`
              : ''
          }
        </div>
      `;

      const sshHtml = `
        <div class="sync-sub-block">
          <div class="sync-field">
            <label>${esc(L('sshTargetLabel'))}</label>
            <input type="text" data-sync-input="sshTarget" value="${esc(st.sshTarget)}" placeholder="k8s-gpu" ${ro ? 'disabled' : ''}>
          </div>
          <label class="sync-check-row">
            <input type="checkbox" data-sync-input="sshAcceptNew" ${st.sshAcceptNew ? 'checked' : ''} ${ro ? 'disabled' : ''}>
            <span>accept-new host key (first connection)</span>
          </label>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="btn-sm" data-sync-action="ssh-preview" ${ro || st.busy || !st.sshTarget ? 'disabled' : ''}>${esc(L('sshPreviewBtn'))}</button>
            <button type="button" class="btn-sm primary" data-sync-action="ssh-run" ${ro || st.busy || !st.sshTarget ? 'disabled' : ''}>${esc(L('sshRunBtn'))}</button>
          </div>
          ${
            st.sshPreview
              ? `<div class="sync-preview-box mono">Peer: ${esc(st.sshPreview.displayName || st.sshPreview.machineId)} · +${st.sshPreview.accountsAdded || 0} acc · +${st.sshPreview.anchorsAdded || 0} anchors · ${st.sshPreview.rollupsWritten || 0} rollups</div>`
              : ''
          }
        </div>
      `;

      return `
        <div class="sync-fold-body">
          <div class="seg">
            <button type="button" class="seg-btn ${st.onboardTab === 'pair' ? 'active' : ''}" data-sync-action="onboard-tab" data-tab="pair">${esc(L('pairTab'))}</button>
            <button type="button" class="seg-btn ${st.onboardTab === 'ssh' ? 'active' : ''}" data-sync-action="onboard-tab" data-tab="ssh">${esc(L('sshTab'))}</button>
          </div>
          ${st.onboardTab === 'pair' ? pairHtml : sshHtml}
        </div>
      `;
    }

    function renderTransferBody(ro) {
      return `
        <div class="sync-fold-body">
          <div class="sync-field">
            <label>Export Passphrase (.agylens)</label>
            <input type="password" data-sync-input="exportPassphrase" value="${esc(st.exportPassphrase)}" placeholder="Required for encrypted export" ${ro ? 'disabled' : ''}>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="btn-sm" data-sync-action="export-enc" ${ro || st.busy ? 'disabled' : ''}>${esc(L('exportEnc'))}</button>
            <button type="button" class="btn-sm" data-sync-action="export-plain" ${ro || st.busy ? 'disabled' : ''}>${esc(L('exportPlain'))}</button>
          </div>
          <div class="sync-sub-block">
            <strong style="font-size:11.5px">${esc(L('importTitle'))}</strong>
            <input type="file" accept=".agylens,.json" data-sync-file="import" ${ro ? 'disabled' : ''}>
            <input type="password" data-sync-input="importPassphrase" value="${esc(st.importPassphrase)}" placeholder="Passphrase (if encrypted)" ${ro ? 'disabled' : ''}>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button type="button" class="btn-sm" data-sync-action="import-dry" ${ro || st.busy || !st.importBundleObj ? 'disabled' : ''}>${esc(L('importDryRun'))}</button>
              <button type="button" class="btn-sm primary" data-sync-action="import-apply" ${ro || st.busy || !st.importBundleObj ? 'disabled' : ''}>${esc(L('importApply'))}</button>
            </div>
            ${
              st.importPreview
                ? `<div class="sync-preview-box mono">${esc(st.importPreview.displayName || st.importPreview.machineId)} · +${st.importPreview.accountsAdded || 0} acc · +${st.importPreview.anchorsAdded || 0} anchors · ${st.importPreview.rollupsWritten || 0} rollups</div>`
                : ''
            }
          </div>
        </div>
      `;
    }

    function renderPeersBody(ro) {
      const peers = st.status?.peers || [];
      const listHtml =
        peers.length === 0
          ? `<div class="muted-note" style="font-size:11px">${esc(L('noPeersYet'))}</div>`
          : peers
              .map((p) => {
                const g = freshnessGlyph(p);
                const age = p.lastContactAt ? fmtRelTime(p.lastContactAt) : L('never');
                const menuOpen = st.peerMenuOpenId === p.machineId;
                const confirmingDel = st.confirmRemoteDeleteId === p.machineId;
                return `
                  <div class="sync-peer-row">
                    <div class="sync-peer-info">
                      <div class="sync-peer-top">
                        <span class="ds-dot ${g.cls}" aria-label="${esc(g.label)}">${g.ch}</span>
                        <strong class="truncate">${esc(p.displayName)}</strong>
                        ${p.ignored ? `<span class="pill xs outline">ignored</span>` : ''}
                        ${p.forkDetected ? `<span class="pill xs err">FORK</span>` : ''}
                      </div>
                      <div class="muted-note num" style="font-size:10px">${esc(p.platform || '?')} · seq ${p.lastSeq} · ${esc(age)}</div>
                    </div>
                    <div class="sync-peer-ops">
                      ${
                        p.forkDetected
                          ? `<button type="button" class="btn-xs primary" data-sync-action="peer-op" data-id="${esc(p.machineId)}" data-op="reset_from_remote" ${ro || st.busy ? 'disabled' : ''}>${esc(L('resetFork'))}</button>`
                          : ''
                      }
                      <button type="button" class="icon-btn" data-sync-action="toggle-peer-menu" data-id="${esc(p.machineId)}" aria-label="Peer actions">⋯</button>
                    </div>
                    ${
                      menuOpen
                        ? `<div class="sync-peer-menu">
                             <button type="button" class="btn-xs" data-sync-action="peer-op" data-id="${esc(p.machineId)}" data-op="${p.ignored ? 'unignore' : 'ignore'}" ${ro ? 'disabled' : ''}>${esc(p.ignored ? L('unignore') : L('ignore'))}</button>
                             <button type="button" class="btn-xs" data-sync-action="peer-op" data-id="${esc(p.machineId)}" data-op="reset_from_remote" ${ro ? 'disabled' : ''}>${esc(L('resetFork'))}</button>
                             <button type="button" class="btn-xs" data-sync-action="peer-op" data-id="${esc(p.machineId)}" data-op="remove_local" ${ro ? 'disabled' : ''}>${esc(L('removeLocal'))}</button>
                             ${
                               confirmingDel
                                 ? `<button type="button" class="btn-xs danger" data-sync-action="peer-op" data-id="${esc(p.machineId)}" data-op="remove_remote" ${ro ? 'disabled' : ''}>${esc(L('confirmRemoteDel'))}</button>`
                                 : `<button type="button" class="btn-xs danger" data-sync-action="ask-remote-del" data-id="${esc(p.machineId)}" ${ro ? 'disabled' : ''}>${esc(L('removeRemote'))}</button>`
                             }
                           </div>`
                        : ''
                    }
                  </div>
                `;
              })
              .join('');

      return `
        <div class="sync-fold-body">
          ${listHtml}
          <div class="sync-sub-block">
            <strong style="font-size:11px">${esc(L('rotateKeyTitle'))}</strong>
            <div class="sync-inline-row">
              <input type="password" data-sync-input="rotatePassphrase" value="${esc(st.rotatePassphrase)}" placeholder="New passphrase (min 6 chars)" ${ro || !st.status?.config?.enabled ? 'disabled' : ''}>
              <button type="button" class="btn-xs" data-sync-action="rotate-key" ${ro || st.busy || !st.status?.config?.enabled ? 'disabled' : ''}>${esc(L('rotateKeyBtn'))}</button>
            </div>
          </div>
          <div class="sync-privacy-box">
            <strong>${esc(L('privacyTitle'))}</strong>
            <div>${esc(L('privacyYes'))}</div>
            <div>${esc(L('privacyNo'))}</div>
            <div class="muted-note">${esc(L('privacyRevoke'))}</div>
            ${st.status?.backupsDir ? `<div class="muted-note mono" style="font-size:10px">Backups (${st.status.backupCount}): ${esc(st.status.backupsDir)}</div>` : ''}
          </div>
        </div>
      `;
    }

    function renderSettingsSyncSection() {
      const ro = isReadOnlyMode();
      const s = st.status;
      const cfg = s?.config || {};
      const id = s?.identity || {};
      const peers = s?.peers || [];
      const activeCount = peers.filter((p) => !p.ignored).length;
      const statusDot = !cfg.enabled ? 'muted' : s?.needsUnlock ? 'warn' : cfg.lastError ? 'err' : 'ok';
      const statusLabel = !cfg.enabled
        ? L('disabled')
        : s?.needsUnlock
          ? L('needsUnlock')
          : `${L('connected')} · ${(cfg.store?.type || '').toUpperCase()}`;
      const lastSyncTs = Math.max(Number(cfg.lastPushAt || 0), Number(cfg.lastPullAt || 0));
      const { primary: warnPrimary, extraCount } = getPriorityWarning();

      const accItem = (key, title, summary, bodyHtml) => {
        const open = st.openAccordion === key;
        return `
          <div class="set-fold-block">
            <button type="button" class="set-fold-toggle is-full ${open ? 'open' : ''}" data-sync-action="toggle-acc" data-acc="${key}" aria-expanded="${open}">
              <span class="set-fold-toggle-left">
                <svg class="icon chevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
                <span class="truncate">${esc(title)}</span>
              </span>
              ${summary ? `<span class="set-fold-summary num truncate">${esc(summary)}</span>` : ''}
            </button>
            ${open ? bodyHtml : ''}
          </div>
        `;
      };

      return `
        <section class="set-section" id="set-section-sync">
          <div class="set-title-row">
            <h3 class="set-title"><span>${esc(L('sectionTitle'))}</span></h3>
            <span class="pill outline num">${esc(L('devicesCount', { n: activeCount + 1 }))}</span>
          </div>
          <div class="set-card">
            <div class="sync-status-head">
              <div class="sync-status-meta">
                <div class="sync-status-line">
                  <span class="ds-dot ${statusDot}" aria-hidden="true">●</span>
                  <strong class="truncate">${esc(statusLabel)}</strong>
                </div>
                <div class="muted-note num" style="font-size:10.5px">
                  ${esc(L('lastSync'))}: ${esc(lastSyncTs ? fmtRelTime(lastSyncTs) : L('never'))}
                </div>
              </div>
              <div class="sync-status-btns">
                <button type="button" class="btn-xs primary" data-sync-action="quick-sync-now" ${ro || st.busy || !cfg.enabled || s?.needsUnlock ? 'disabled' : ''} title="${ro ? esc(L('readOnlyHint')) : ''}">${esc(st.busy ? L('syncing') : L('syncNow'))}</button>
                <button type="button" class="btn-xs" data-sync-action="open-devices-modal">${esc(L('viewDevices'))}</button>
              </div>
            </div>

            ${
              warnPrimary
                ? `<div class="sync-warn-chip ${warnPrimary.tone}">
                     <span>${warnPrimary.icon} ${esc(warnPrimary.text)}</span>
                     ${extraCount > 0 ? `<span class="muted-note">+${extraCount}</span>` : ''}
                   </div>`
                : ''
            }
            ${
              s?.needsUnlock
                ? `<div class="sync-inline-row">
                     <input type="password" data-sync-input="unlockPass" value="${esc(st.draftUnlockPass)}" placeholder="${esc(L('unlockPlaceholder'))}" ${ro ? 'disabled' : ''}>
                     <button type="button" class="btn-xs primary" data-sync-action="unlock-key" ${ro || st.busy ? 'disabled' : ''}>${esc(L('unlockBtn'))}</button>
                   </div>`
                : ''
            }
            ${st.msg ? `<div class="sync-msg ${st.msgTone}">${esc(st.msg)}</div>` : ''}
            ${cfg.lastError && !st.msg ? `<div class="sync-msg err">${esc(cfg.lastError)}</div>` : ''}

            <div class="sync-field">
              <label>${esc(L('machineName'))} <span class="muted-note mono" style="font-size:10px">${esc(id.machineId || '')}</span></label>
              <div class="sync-inline-row">
                <input type="text" data-sync-input="machineName" value="${esc(st.draftMachineName || id.displayName || '')}" maxlength="48" ${ro ? 'disabled' : ''}>
                <button type="button" class="btn-xs" data-sync-action="save-machine-name" ${ro || st.busy ? 'disabled' : ''}>${esc(L('saveName'))}</button>
              </div>
            </div>

            <div class="set-mod-row">
              <span class="set-mod-name">${esc(L('defaultScope'))}</span>
              <div class="seg">
                <button type="button" class="seg-btn ${(cfg.defaultAnalyticsDeviceScope || 'local_only') === 'local_only' ? 'active' : ''}" data-sync-action="set-def-scope" data-scope="local_only" ${ro ? 'disabled' : ''}>${esc(L('scopeLocal'))}</button>
                <button type="button" class="seg-btn ${cfg.defaultAnalyticsDeviceScope === 'all_devices' ? 'active' : ''}" data-sync-action="set-def-scope" data-scope="all_devices" ${ro ? 'disabled' : ''}>${esc(L('scopeAll'))}</button>
              </div>
            </div>

            <div class="set-mod-row">
              <span class="set-mod-name">${esc(L('autoSync'))}</span>
              <select class="sync-select" data-sync-action="set-auto-sync" ${ro ? 'disabled' : ''}>
                ${[0, 5, 15, 30, 60]
                  .map(
                    (m) =>
                      `<option value="${m}" ${Number(cfg.autoSyncMinutes || 0) === m ? 'selected' : ''}>${esc(m === 0 ? L('off') : L('everyMin', { n: m }))}</option>`
                  )
                  .join('')}
              </select>
            </div>

            ${accItem('store', L('accStore'), cfg.store?.type ? cfg.store.type.toUpperCase() : '', renderStoreForm(ro))}
            ${accItem('onboard', L('accOnboard'), '', renderOnboardBody(ro))}
            ${accItem('transfer', L('accTransfer'), '', renderTransferBody(ro))}
            ${accItem('peers', L('accPeers'), String(peers.length), renderPeersBody(ro))}
          </div>
        </section>
      `;
    }

    function readStoreAuthInputs(root) {
      const auth = {};
      if (!root) return auth;
      root.querySelectorAll('[data-sync-auth]').forEach((el) => {
        const k = el.getAttribute('data-sync-auth');
        const v = String(el.value || '').trim();
        if (k && v) auth[k] = v;
      });
      return auth;
    }

    function downloadJsonFile(obj, filename) {
      const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function bindEvents() {
      document.addEventListener('click', async (ev) => {
        const scopeBtn = ev.target.closest('#btn-device-scope');
        if (scopeBtn) {
          ev.stopPropagation();
          st.scopeMenuOpen = !st.scopeMenuOpen;
          renderDeviceScopePill();
          return;
        }

        const scopeChoice = ev.target.closest('[data-sync-scope]');
        if (scopeChoice) {
          const nextScope = scopeChoice.getAttribute('data-sync-scope');
          state.deviceScope = nextScope || 'local_only';
          state.userChangedDeviceScope = true;
          st.scopeMenuOpen = false;
          if (scopeChoice.getAttribute('data-close-modal') === '1') {
            st.devicesModalOpen = false;
            renderDevicesModal();
          }
          renderDeviceScopePill();
          await refreshAll();
          return;
        }

        if (st.scopeMenuOpen && !ev.target.closest('#device-scope-menu')) {
          st.scopeMenuOpen = false;
          renderDeviceScopePill();
        }

        if (ev.target.id === 'devices-backdrop') {
          closeDevicesModal();
          return;
        }

        const actEl = ev.target.closest('[data-sync-action]');
        if (!actEl) return;
        const action = actEl.getAttribute('data-sync-action');
        const section = document.getElementById('set-section-sync');

        try {
          if (action === 'toggle-acc') {
            const acc = actEl.getAttribute('data-acc');
            st.openAccordion = st.openAccordion === acc ? '' : acc;
            renderSettings();
            return;
          }
          if (action === 'open-devices-modal') {
            await openDevicesModal();
            return;
          }
          if (action === 'close-devices-modal') {
            closeDevicesModal();
            return;
          }
          if (action === 'set-devices-range') {
            st.devicesRange = actEl.getAttribute('data-range') || '7d';
            await loadDevicesData();
            return;
          }
          if (action === 'toggle-dev-acc') {
            const id = actEl.getAttribute('data-id');
            if (st.expandedDeviceAccounts.has(id)) st.expandedDeviceAccounts.delete(id);
            else st.expandedDeviceAccounts.add(id);
            renderDevicesModal();
            return;
          }
          if (action === 'select-type') {
            const nextType = actEl.getAttribute('data-type');
            const defaultPreset =
              nextType === 's3' ? 'r2' : nextType === 'webdav' ? 'jianguoyun' : nextType === 'fs' ? 'gdrive' : nextType;
            st.draftFields = {};
            applyPreset(nextType, defaultPreset);
            renderSettings();
            return;
          }
          if (action === 'select-preset') {
            applyPreset(st.draftType, actEl.getAttribute('data-preset'));
            renderSettings();
            return;
          }
          if (action === 'onboard-tab') {
            st.onboardTab = actEl.getAttribute('data-tab') || 'pair';
            renderSettings();
            return;
          }
          if (action === 'toggle-peer-menu') {
            const pid = actEl.getAttribute('data-id');
            st.peerMenuOpenId = st.peerMenuOpenId === pid ? '' : pid;
            st.confirmRemoteDeleteId = '';
            renderSettings();
            return;
          }
          if (action === 'ask-remote-del') {
            st.confirmRemoteDeleteId = actEl.getAttribute('data-id') || '';
            renderSettings();
            return;
          }
          if (action === 'save-machine-name') {
            st.busy = true;
            st.msg = '';
            renderSettings();
            await postJson('/api/sync/machine', { displayName: st.draftMachineName });
            st.msg = 'Machine name saved.';
            st.msgTone = 'ok';
            await fetchSyncStatus({ silent: false });
            return;
          }
          if (action === 'set-def-scope') {
            await postJson('/api/sync/config', {
              enabled: Boolean(st.status?.config?.enabled),
              defaultAnalyticsDeviceScope: actEl.getAttribute('data-scope'),
            });
            await fetchSyncStatus({ silent: false });
            return;
          }
          if (action === 'unlock-key') {
            st.busy = true;
            st.msg = '';
            renderSettings();
            await postJson('/api/sync/unlock', { passphrase: st.draftUnlockPass });
            st.draftUnlockPass = '';
            st.msg = 'Sync key unlocked for this session.';
            st.msgTone = 'ok';
            await fetchSyncStatus({ silent: false });
            return;
          }
          if (action === 'test-store') {
            st.testing = true;
            st.msg = '';
            renderSettings();
            const store = { ...st.draftFields, type: st.draftType, preset: st.draftPreset };
            const storeAuth = readStoreAuthInputs(section);
            const res = await postJson('/api/sync/test', { store, storeAuth, useSavedAuth: true });
            st.msg = `OK · ${res.latencyMs}ms · ${res.objectCount} objects · meta=${res.hasMeta ? 'found' : 'new'}`;
            st.msgTone = 'ok';
            return;
          }
          if (action === 'save-store') {
            st.busy = true;
            st.msg = '';
            renderSettings();
            const store = { ...st.draftFields, type: st.draftType, preset: st.draftPreset };
            const storeAuth = readStoreAuthInputs(section);
            await postJson('/api/sync/config', {
              enabled: true,
              store,
              storeAuth: Object.keys(storeAuth).length > 0 ? storeAuth : null,
              passphrase: st.draftPassphrase,
              rememberMasterKey: st.draftRememberKey,
            });
            st.draftPassphrase = '';
            st.msg = 'Sync configuration verified and saved.';
            st.msgTone = 'ok';
            await fetchSyncStatus({ silent: false });
            return;
          }
          if (action === 'disable-sync') {
            st.busy = true;
            renderSettings();
            await postJson('/api/sync/config', { enabled: false });
            st.msg = 'Sync disabled.';
            st.msgTone = 'ok';
            await fetchSyncStatus({ silent: false });
            return;
          }
          if (action === 'quick-sync-now') {
            st.busy = true;
            st.msg = '';
            renderDeviceScopePill();
            if (state.settingsOpen) renderSettings();
            if (st.devicesModalOpen) renderDevicesModal();
            const res = await postJson('/api/sync/now', {});
            st.msg = `Synced: seq=${res.push?.seq || '-'}, peers=${res.pull?.peersProcessed ?? 0}`;
            st.msgTone = 'ok';
            await fetchSyncStatus({ silent: false });
            if (st.devicesModalOpen) await loadDevicesData();
            await refreshAll();
            return;
          }
          if (action === 'peer-op') {
            const machineId = actEl.getAttribute('data-id');
            const op = actEl.getAttribute('data-op');
            st.busy = true;
            st.peerMenuOpenId = '';
            st.confirmRemoteDeleteId = '';
            renderSettings();
            await postJson('/api/sync/peer', { machineId, action: op });
            st.msg = `Peer ${op} completed.`;
            st.msgTone = 'ok';
            await fetchSyncStatus({ silent: false });
            await refreshAll();
            return;
          }
          if (action === 'rotate-key') {
            st.busy = true;
            renderSettings();
            const res = await postJson('/api/sync/rotate-key', { newPassphrase: st.rotatePassphrase });
            st.rotatePassphrase = '';
            st.msg = `Key rotated to keyEpoch=${res.keyEpoch}. Update passphrase on other devices.`;
            st.msgTone = 'ok';
            await fetchSyncStatus({ silent: false });
            return;
          }
          if (action === 'pairing-export') {
            st.busy = true;
            renderSettings();
            st.pairingExport = await postJson('/api/sync/pairing/export', { ttlMinutes: 15 });
            st.msg = '15-minute pairing profile generated.';
            st.msgTone = 'ok';
            return;
          }
          if (action === 'download-pairing' && st.pairingExport?.profile) {
            downloadJsonFile(st.pairingExport.profile, 'agy-lens.agylens-profile');
            return;
          }
          if (action === 'copy-pairing-code' && st.pairingExport?.pairingCode) {
            navigator.clipboard?.writeText?.(st.pairingExport.pairingCode).catch(() => {});
            st.msg = 'Pairing code copied.';
            st.msgTone = 'ok';
            return;
          }
          if (action === 'pairing-preview') {
            st.busy = true;
            renderSettings();
            const code = st.pairingWords.map((w) => w.trim()).filter(Boolean).join('-');
            st.pairingPreview = await postJson('/api/sync/pairing/preview', {
              profile: st.pairingFileObj,
              pairingCode: code,
            });
            return;
          }
          if (action === 'pairing-join') {
            st.busy = true;
            renderSettings();
            const code = st.pairingWords.map((w) => w.trim()).filter(Boolean).join('-');
            await postJson('/api/sync/pairing/join', {
              profile: st.pairingFileObj,
              pairingCode: code,
              rememberMasterKey: st.draftRememberKey,
              approvedDestination: st.pairingPreview?.destination || '',
            });
            st.pairingPreview = null;
            st.pairingFileObj = null;
            st.pairingWords = ['', '', '', '', '', ''];
            st.msg = 'Joined sync group and pulled peers!';
            st.msgTone = 'ok';
            await fetchSyncStatus({ silent: false });
            await refreshAll();
            return;
          }
          if (action === 'ssh-preview' || action === 'ssh-run') {
            st.busy = true;
            renderSettings();
            const res = await postJson('/api/sync/bootstrap/ssh', {
              target: st.sshTarget,
              dryRun: action === 'ssh-preview',
              acceptNewHostKey: st.sshAcceptNew,
            });
            st.sshPreview = res;
            if (action === 'ssh-run') {
              st.msg = `SSH pull completed from ${res.displayName || res.machineId}.`;
              st.msgTone = 'ok';
              await fetchSyncStatus({ silent: false });
              await refreshAll();
            }
            return;
          }
          if (action === 'export-enc' || action === 'export-plain') {
            st.busy = true;
            renderSettings();
            const plain = action === 'export-plain';
            const res = await postJson('/api/sync/export', {
              plaintext: plain,
              passphrase: st.exportPassphrase,
            });
            downloadJsonFile(res.bundle, plain ? 'agy-lens-backup.json' : 'agy-lens-backup.agylens');
            st.msg = 'Bundle downloaded.';
            st.msgTone = 'ok';
            return;
          }
          if (action === 'import-dry' || action === 'import-apply') {
            st.busy = true;
            renderSettings();
            const res = await postJson('/api/sync/import', {
              bundle: st.importBundleObj,
              passphrase: st.importPassphrase,
              dryRun: action === 'import-dry',
            });
            st.importPreview = res;
            if (action === 'import-apply') {
              st.msg = `Imported from ${res.displayName || res.machineId}.`;
              st.msgTone = 'ok';
              await fetchSyncStatus({ silent: false });
              await refreshAll();
            }
            return;
          }
        } catch (err) {
          st.msg = err?.message || String(err);
          st.msgTone = 'err';
        } finally {
          st.busy = false;
          st.testing = false;
          renderDeviceScopePill();
          if (state.settingsOpen) renderSettings();
          if (st.devicesModalOpen) renderDevicesModal();
        }
      });

      document.addEventListener('input', (ev) => {
        const el = ev.target;
        const field = el.getAttribute?.('data-sync-field');
        if (field) {
          st.draftFields[field] = el.value;
          return;
        }
        const inp = el.getAttribute?.('data-sync-input');
        if (inp) {
          if (inp === 'passphrase') st.draftPassphrase = el.value;
          else if (inp === 'unlockPass') st.draftUnlockPass = el.value;
          else if (inp === 'machineName') st.draftMachineName = el.value;
          else if (inp === 'sshTarget') st.sshTarget = el.value;
          else if (inp === 'exportPassphrase') st.exportPassphrase = el.value;
          else if (inp === 'importPassphrase') st.importPassphrase = el.value;
          else if (inp === 'rotatePassphrase') st.rotatePassphrase = el.value;
          return;
        }
        const wIdx = el.getAttribute?.('data-sync-word');
        if (wIdx != null) {
          const idx = Number(wIdx);
          const parts = String(el.value || '').trim().split(/[\s,-]+/).filter(Boolean);
          if (parts.length > 1) {
            for (let i = 0; i < 6 && i < parts.length; i++) st.pairingWords[i] = parts[i];
            renderSettings();
          } else {
            st.pairingWords[idx] = el.value;
          }
        }
      });

      document.addEventListener('change', async (ev) => {
        const el = ev.target;
        const inp = el.getAttribute?.('data-sync-input');
        if (inp === 'rememberKey') {
          st.draftRememberKey = Boolean(el.checked);
          return;
        }
        if (inp === 'sshAcceptNew') {
          st.sshAcceptNew = Boolean(el.checked);
          return;
        }
        if (el.getAttribute?.('data-sync-action') === 'set-auto-sync') {
          try {
            await postJson('/api/sync/config', {
              enabled: Boolean(st.status?.config?.enabled),
              autoSyncMinutes: Number(el.value || 0),
            });
            await fetchSyncStatus({ silent: false });
          } catch (err) {
            st.msg = err.message;
            st.msgTone = 'err';
            renderSettings();
          }
          return;
        }
        const fileKind = el.getAttribute?.('data-sync-file');
        if (fileKind && el.files && el.files[0]) {
          try {
            const text = await el.files[0].text();
            const parsed = JSON.parse(text);
            if (fileKind === 'pairing') {
              st.pairingFileObj = parsed;
              st.pairingPreview = null;
            } else if (fileKind === 'import') {
              st.importBundleObj = parsed;
              st.importPreview = null;
            }
            renderSettings();
          } catch {
            st.msg = 'Invalid JSON file selected.';
            st.msgTone = 'err';
            renderSettings();
          }
        }
      });
    }

    bindEvents();

    return {
      fetchSyncStatus,
      renderSettingsSyncSection,
      renderDeviceScopePill,
      openDevicesModal,
      getActivePeers,
      getPriorityWarning,
      L,
      getStatus: () => st.status,
    };
  }

  M.createSyncUi = createSyncUi;
})();
