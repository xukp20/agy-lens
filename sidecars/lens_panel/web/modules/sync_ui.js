(() => {
  'use strict';
  const M = (window.__AGY_LENS_MODULES__ = window.__AGY_LENS_MODULES__ || {});

  const SVG_COPY = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="5" width="8.5" height="8.5" rx="1.5"/><path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5"/></svg>`;
  const SVG_CHECK = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 8.4 6.5 11.7 13 4.8"/></svg>`;
  const SVG_SYNC_OK = `<svg class="sync-priv-ico ok" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M5.4 8.2 7.2 10 10.8 6.2"/></svg>`;
  const SVG_SYNC_LOCK = `<svg class="sync-priv-ico muted" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2"/></svg>`;
  const SVG_SYNC_SHIELD = `<svg class="sync-priv-ico warn" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.2 13 4.2v3.6c0 3-2.1 5.1-5 6-2.9-.9-5-3-5-6V4.2L8 2.2z"/><path d="M8 5.8v3"/><circle cx="8" cy="11" r=".6" fill="currentColor" stroke="none"/></svg>`;
  const SVG_UPLOAD = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 11V3.5"/><path d="M5 6.2 8 3.2l3 3"/><path d="M2.5 11.5v1.3c0 .4.3.7.7.7h9.6c.4 0 .7-.3.7-.7v-1.3"/></svg>`;
  const SPINNER_HTML = `<span class="sync-spinner" aria-hidden="true"></span>`;

  const STRINGS = {
    'zh-CN': {
      sectionTitle: '多设备同步',
      sectionTip: '在多台电脑（Windows / macOS / Linux）之间端到端加密同步账号目录、额度锚点与聚合用量。展开即可配置云端后端、快速配对或导入导出离线包。',
      connected: '已连接',
      disabled: '未启用',
      needsUnlock: '已暂停：需要解锁口令',
      syncNow: '立即同步',
      syncing: '同步中…',
      viewDevices: '查看设备',
      lastSync: '上次同步',
      lastPushShort: '上传',
      lastPullShort: '拉取',
      localPushPullTip: '本机上次上传：{push} · 本机上次拉取：{pull}',
      peerUploadPullTip: '该设备上次上传：{push} · 本机上次拉取：{pull}',
      never: '从未',
      devicesCount: '{n} 台设备',
      machineName: '本机名称',
      machineNameTip: '用于在多设备总览和额度锚点来源中区分当前电脑（例如 "Win-台式机"、"MacBook-Neo"）。',
      saveName: '保存',
      savingShort: '保存中…',
      defaultScope: '分析默认视图',
      defaultScopeTip: '设置打开面板时分析图表默认展示「仅本机」还是「全部已同步设备」的汇总用量。额度预算卡在多设备同步后始终按全设备合并计算。',
      scopeLocal: '本机',
      scopeAll: '全部设备',
      autoSync: '后台自动同步',
      autoSyncTip: '定时在后台执行拉取与推送。需要开启「本机记住派生密钥」或已在当前会话中解锁口令才会自动运行。',
      off: '关闭',
      everyMin: '每 {n} 分钟',
      accStore: '远端存储配置',
      accStoreTip: '配置并保存多个同步后端（同步盘、WebDAV、S3/R2、GitHub、自建 Hub），同一时间仅启用一个远端，并支持在已保存的远端之间切换或一键迁移。',
      accOnboard: '新设备快速接入',
      accOnboardTip: '提供两种零手填接入方式：\n1. 限时配对文件：导出 15 分钟有效加密配对包 + 6 词口令，在新设备导入即可自动配置好同一远端与密钥；\n2. SSH 一次性拉取：无需云端，直接通过 SSH 从另一台机器拉取其已同步快照到本地。',
      accTransfer: '手动备份与导入导出',
      accTransferTip: '离线导出当前机器的加密同步包（.agylens）或明文 JSON，用于在无网络/隔离环境下手动迁移数据，或导入他人/旧机器备份文件。',
      accPeers: '设备管理与安全边界',
      accPeersTip: '查看与管理已同步的对端设备（忽略、恢复、分叉重拉、删除远端数据）、轮换同步组加密口令（keyEpoch），以及查看严格的数据同步边界声明。',
      savedRemotesTitle: '已保存的远端',
      savedRemotesTip: '可以预先添加多个远端配置（例如坚果云 + Cloudflare R2 + Google Drive），仅启用其中一个，随时切换或将当前同步组数据迁移到另一远端。',
      addRemoteBtn: '+ 新增远端',
      activeTag: '当前启用',
      credsSavedTag: '已存凭据',
      credsEmptyTag: '无凭据',
      editBtn: '编辑',
      switchBtn: '启用',
      switchBtnTip: '启用此远端作为本机同步目标：若目标已有同步组会校验口令后加入并拉取/推送数据；若为空则初始化新同步组。',
      switchStandaloneBtn: '独立启用',
      switchStandaloneBtnTip: '仅切换本机至此远端，不向旧远端发迁移通知。若目标为空将初始化独立同步组并推送本机数据；若多台设备都独立启用同一目标（同口令）则会自动组成该新组，未切换的设备继续留在旧远端。',
      switchingBtn: '切换中…',
      migrateBtn: '迁移至此',
      migrateBtnTip: '推荐（全组搬家）：先从当前远端拉取最新状态，保留原同步组与密钥并推送至此处，同时在旧远端发出签名迁移通知，让其他设备下次同步时一键跟随切换。',
      migratingBtn: '迁移中…',
      deleteBtn: '删除',
      profileNameLabel: '配置名称',
      profileNameTip: '给这组远端配置起一个好认的名字（如 "坚果云主力"、"R2 备用"），方便在多远端列表中区分。',
      profileNamePlaceholder: '例如：坚果云 / Cloudflare R2',
      backendType: '同步方式',
      backendTypeTip: '选择云端或本地同步盘后端类型。所有数据在离开本机前都会进行 AES-256-GCM 端到端加密。',
      preset: '快速预设',
      presetTip: '一键预填常见服务商的默认端点、区域与路径格式，并生成对应的分步配置教程。',
      typeFs: '同步文件夹',
      typeGithub: 'GitHub',
      typeGithubRec: 'GitHub · 推荐',
      typeS3: 'S3 / R2',
      typeWebdav: 'WebDAV',
      typeHttp: 'HTTP Hub',
      masterToggleTip: '开启或暂停多设备云端同步。关闭后将停止后台自动同步，但会保留所有已保存的远端配置。',
      masterToggleNeedRemoteTip: '尚未配置远端存储：请先在下方「远端存储配置」填写并保存至少一个远端后，再开启同步开关。',
      autoDetectedHint: '已从本机配置自动填充默认值（{detail}），可按需修改。',
      autoSyncPausedNote: '当前云端同步未启用，定时同步暂不运行；开启上方同步开关后自动生效。',
      shareProfilesLabel: '同步组内共享云端远端配置',
      shareProfilesTip: '自动在同组机器之间同步云端远端清单（S3/R2、WebDAV、自建 HTTP、GitHub 仓库模板）与删除状态。本机同步盘目录（Google Drive/OneDrive/iCloud）与本机 gh CLI 授权永远不同步。',
      shareCredsLabel: '同时加密同步云端凭据（默认关闭）',
      shareCredsTip: '开启后，各云端远端的 Access Key / 应用密码 / Token 会随同远端清单一起用同步组 E2EE 主密钥加密同步，免去在每台新机器重复填密钥。',
      shareCredsExplainTitle: '实现方式与开启须知',
      shareCredsExplainBody: '• 凭据仅在云端同步时随 remote_profiles 分片使用同步组 E2EE 主密钥（per-blob HKDF + AES-256-GCM + AAD）端到端加密传输，云端看不到明文。\n• 绝不写入离线备份包、本地同步文件夹或 SSH 引导快照。\n• 严格按目标地址绑定（防跨域名复用），强制拦截内网/非 HTTPS 地址。\n• 须知：E2EE 仅防云端服务商窃听，无法防范同组内已被攻破的设备；建议仅在全部为本人信任的自有设备时开启，若任一设备丢失请同时吊销各云端密钥并轮换同步口令。',
      autoFollowLabel: '发现同组迁移时自动跟随（默认关闭）',
      autoFollowTip: '开启后，当本机下次手动或自动同步检测到同组其他设备发布了远端迁移通知时，自动校验目标同步组 HMAC 并静默切换，无需手动点击确认横幅。',
      autoFollowExplainTitle: '自动跟随说明与须知',
      autoFollowExplainBody: '• 仅在本机下次手动同步或后台自动同步拉取到同组 migration_notice.enc 时触发。\n• 切换前仍强制校验公网 HTTPS（防 SSRF）、目标地址绑定与目标远端 meta.json 的同步组 HMAC 签名。\n• 若目标缺少本机凭据或校验失败，自动回退为保留手动确认横幅，不中断当前同步。\n• 须知：建议仅在无头服务器（如 Linux GPU 节点）或全为本人信任的自有设备开启。',
      syncPrefsLabel: '跨设备同步偏好与自定义定价',
      syncPrefsTip: '将界面语言、模块开关与排序、展示与缓存口径、自动切号策略、自动额度消费门槛、分层估算开关及自定义模型定价作为独立加密分片跨机同步。本机路径、端口、窗口布局、数据源开关与桌面端同步策略（desktopSyncMode）始终留在本机，且首次开启绝不覆盖已有配置。',
      syncPrefsExplainTitle: '同步范围与防覆盖说明',
      syncPrefsExplainBody: '• 同步内容：界面语言、模块开关/排序、额度与速度展示口径、自动切号策略、自动额度冷却与门槛、校准/分层估算开关、自定义模型定价（含删除）。\n• 留在本机：桌面端同步策略（按系统区分）、CLI 路径、监听/自动对齐开关、小窗端口、窗口宽度阈值与折叠状态。\n• 防覆盖保护：首次开启绝不以默认值覆盖其他设备；两台老设备已有不同配置互不覆盖，此后在任一设备修改将自动跨机同步。',
      profileLocalTag: '路径仅本机',
      profileLocalTagTip: '本地网盘挂载路径因操作系统不同不会跨机同步配置；各设备分别填好本机网盘目录后，仍可通过网盘客户端跨机同步加密数据。',
      profileSharedLocalAuthTag: '云端共享 · 本机认证',
      profileSharedLocalAuthTagTip: '仓库与分支配置会随同步组共享给其他设备，认证复用各机本地 gh CLI 登录态，不同步 token。',
      profileSharedTag: '云端共享',
      profileSharedTagTip: '配置会随同步组自动同步给其他设备；开启「同步云端凭据」时凭据也会端到端加密同步。',
      profilePendingDelTag: '对端已删',
      migBannerTitle: '同组设备已将主力远端迁移至「{name}」',
      migBannerFollowBtn: '一键跟随切换',
      migBannerFollowingBtn: '校验并切换中…',
      migBannerDismissBtn: '忽略',
      msgSharePrefsSaved: '远端配置共享设置已更新。',
      msgMigrationFollowed: '已验证目标同步组并跟随切换至「{name}」。',
      msgAutoFollowed: '已自动校验并跟随迁移至「{name}」（已推送 seq={seq}）。',
      msgAutoFollowFallback: '发现迁移至「{name}」，但自动跟随未完成（{err}），请确认凭据后手动点击跟随。',
      msgMigrationDismissed: '已忽略本次远端迁移提示。',
      saveAsPathPrompt: '当前环境无图形保存窗口，请输入本机目标保存路径（支持 ~/ 或目录路径），或直接下载到当前客户端浏览器：',
      saveAsPathPlaceholder: '例如：~/agy-lens-backup.agylens 或 /tmp/backup.agylens',
      saveAsPathBtn: '保存到此路径',
      saveAsCopyContentBtn: '复制文件内容',
      saveAsBrowserBtn: '下载到外部浏览器',
      saveAsCancelBtn: '取消',
      msgContentCopied: '已复制完整文件内容到剪贴板，可直接在本地粘贴保存。',
      msgBrowserDownloadHint: '已触发浏览器下载（通常位于本机浏览器的「下载 / Downloads」目录）；服务器原件仍在：{path}',
      msgWebviewDownloadHint: '已尝试触发下载，但 IDE 侧栏 WebView 沙箱通常会拦截文件下载。建议改用上方「保存到此路径」或「复制文件内容」，也可在外部浏览器打开后下载；服务器原件仍在：{path}',
      needEnableHint: '请先在设置中启用并解锁云端同步',
      msgNeedRemoteFirst: '尚未配置远端存储，请先在下方填写并启用一个远端。',
      msgSavedToPath: '已保存至：{path}',
      msgSavedPicker: '已保存文件：{name}',
      msgSavedAsPath: '已另存为：{path}',
      msgFolderOpened: '已打开所在目录。',
      msgFolderHeadless: '当前为无桌面/远端服务器环境，无法弹出本地目录窗口；文件已保存至 {path}，请点击「复制路径」或「另存为」下载。',
      openFolderBtn: '打开所在目录',
      copyPathBtn: '复制路径',
      saveAsBtn: '另存为…',
      msgPathCopied: '文件路径已复制。',
      msgSyncedWarn: '同步已执行（推送 seq={seq}），但有 {issues} 台对端存在分叉或拉取失败，请检查「设备管理」。',
      msgMasterEnabled: '已启用多设备云端同步。',
      msgMasterDisabled: '已暂停多设备云端同步（后台自动同步已停止）。',
      errNotConfigured: '多设备云端同步尚未配置或未启用，请先在「远端存储配置」中配置并开启同步。',
      errExportPassMin: '导出加密包（.agylens）需要填写至少 8 位加密口令。',
      errPassMin: '端到端加密口令至少需要 8 位字符。',
      errPassRequired: '请输入端到端加密口令（至少 8 位）。',
      errPassWrong: '同步口令不正确，请核对后重试。',
      errStoreRequired: '请先填写完整的远端存储配置。',
      errDeleteActive: '无法删除当前正在启用的远端，请先关闭同步或切换到其他远端。',
      errReadOnly: '当前为只读模式，无法执行同步写入操作。',
      presetGdrive: 'Google Drive',
      presetOnedrive: 'OneDrive',
      presetIcloud: 'iCloud',
      presetDropbox: 'Dropbox',
      presetCustom: '自定义目录',
      presetGithub: 'GitHub 私有仓库',
      presetR2: 'Cloudflare R2',
      presetAws: 'AWS S3',
      presetB2: 'Backblaze B2',
      presetGenericS3: 'MinIO / 通用 S3',
      presetJianguoyun: '坚果云',
      presetInfinicloud: 'InfiniCLOUD',
      presetNextcloud: 'Nextcloud',
      presetGenericDav: '通用 WebDAV',
      presetHub: '自建 sync-hub',
      presetWorker: 'CF Worker / HTTP',
      guideToggle: '快速配置指南与 Agent 教程',
      guideRepoHint: '完整图文教程见仓库：{doc}',
      guideCopyBtn: '复制给 Agent',
      guideCopiedBtn: '已复制',
      // Field labels & tips
      fldRootPath: '同步文件夹路径',
      fldRootPathTip: '指向本机同步盘客户端（Google Drive / OneDrive / iCloud / Dropbox）里的一个专属空文件夹绝对路径。',
      fldPrefix: '子目录前缀（可选）',
      fldPrefixTip: '在远端存储根目录下划分的英文子目录名（仅支持字母、数字、点、下划线、连字符和斜杠），例如 agy-lens。',
      fldOwner: '仓库所有者 (Owner)',
      fldOwnerTip: '你的 GitHub 用户名或组织名（即 github.com/<owner>/<repo> 中的第一段）。',
      fldRepo: '私有仓库名',
      fldRepoTip: '专门用于存放 AGY Lens 加密同步数据的 GitHub 私有仓库名称，强烈建议设为 Private。',
      fldBranch: '同步分支',
      fldBranchTip: '存放加密快照的分支名（默认 agy-lens-sync，避免与代码主分支混杂）。',
      fldPat: '细粒度访问令牌 (Fine-grained PAT)',
      fldPatTip: '在 GitHub Settings → Developer settings → Fine-grained tokens 中创建，仅需授予该私有仓库的 Contents: Read & Write 权限。',
      ghAuthModeLabel: 'GitHub 认证方式',
      ghAuthModeTip: 'Fine-grained PAT 仅限单个私仓且可封入配对文件分发给其他设备；本机 gh CLI 零手填、动态取令牌不落盘（适合本机与 Agent 快速接入，不支持封入跨机配对包）。',
      ghAuthPat: 'Fine-grained PAT',
      ghAuthCli: '本机 gh CLI（免填令牌）',
      ghCliReadyNote: '已检测到本机 gh CLI 登录（{owner}），同步时将动态取内存令牌，不落盘。',
      ghCliNotReadyNote: '未检测到已登录的本机 gh CLI，请先在终端运行 gh auth login，或切换为 PAT 模式。',
      ghCreateRepoBtn: '用 gh 一键创建私仓',
      ghCreatingRepoBtn: '创建私仓中…',
      msgGhRepoCreated: '已通过 gh 创建私有仓库 {repo}。',
      msgGhRepoExists: '私有仓库 {repo} 已存在，可直接测试连接并启用。',
      fldEndpoint: '服务端点 URL',
      fldEndpointTip: 'S3 兼容存储的 HTTPS 端点地址。Cloudflare R2 为 https://<AccountID>.r2.cloudflarestorage.com。',
      fldBucket: '存储桶名称 (Bucket)',
      fldBucketTip: '你在对象存储控制台创建的 Bucket 名称（例如 agy-lens）。',
      fldRegion: '区域 (Region)',
      fldRegionTip: '对象存储所在区域。Cloudflare R2 填 auto；AWS S3 / Backblaze B2 填桶对应的区域代码（如 us-east-1）。',
      fldAccessKey: '访问密钥 ID (Access Key ID)',
      fldAccessKeyTip: '对象存储 API Token 对应的 Access Key ID，建议只授予目标 Bucket 的读写权限。',
      fldSecretKey: '访问密钥 Secret (Secret Access Key)',
      fldSecretKeyTip: '与 Access Key ID 成对生成的 Secret Access Key，仅保存在本机 0600 权限凭据文件中。',
      fldDavUrl: 'WebDAV 服务地址',
      fldDavUrlTip: 'WebDAV 根目录 URL。坚果云请填 https://dav.jianguoyun.com/dav/我的坚果云/（或已创建的顶层同步文件夹地址）。',
      fldDavUser: '用户名 / 账号',
      fldDavUserTip: 'WebDAV 登录账号（坚果云为注册邮箱，InfiniCLOUD / Nextcloud 为对应用户名）。',
      fldDavPass: '应用专用密码',
      fldDavPassTip: '请在网盘安全设置中生成的 WebDAV 第三方应用密码（不要使用网页登录密码）。',
      fldHttpUrl: 'Hub / HTTP 服务地址',
      fldHttpUrlTip: '自建 agy-lens sync-hub 或 Cloudflare Worker HTTP 同步服务的根地址（例如 https://sync.example.com）。',
      fldBearer: '访问令牌 (Bearer Token)',
      fldBearerTip: '服务端配置的访问令牌（对应 sync-hub 启动时的 --token-env 或 Worker 环境变量）。',
      credsSavedPlaceholder: '已保存（留空保持不变）',
      destBoundNote: '安全保护：若修改存储地址、桶或仓库路径，旧凭据会自动失效，需重新填写以防凭据发送到错误目标。',
      passphrase: '端到端加密口令 (E2EE)',
      passphraseTip: '所有同步数据在上传前由本口令经 scrypt 派生密钥做 AES-256-GCM 加密，云端永远看不到明文。同一同步组内的所有设备必须使用相同口令（至少 8 位）。',
      passphraseHint: '已配置（留空保持不变）',
      passphraseMin: '至少 8 位字符（加入已有同步组时也可直接粘贴紧急恢复密钥 AGYRK-1-...）',
      rememberKey: '本机记住派生密钥',
      rememberKeyTip: '开启后，派生出的加密密钥会以当前系统用户独占权限保存在本机，用于重启后自动执行后台同步而无需每次手动解锁。若设备为公共电脑请关闭。',
      unlockPlaceholder: '输入同步口令或紧急恢复密钥 (AGYRK-1-...)',
      unlockBtn: '解锁',
      unlockingBtn: '解锁中…',
      forgotPassLink: '忘记口令？',
      testConn: '测试连接',
      testing: '测试中…',
      saveProfileOnly: '仅保存配置',
      savingProfile: '保存中…',
      saveEnable: '保存并启用',
      saving: '启用中…',
      disableSync: '停用同步',
      disabling: '停用中…',
      // Onboarding
      pairTab: '限时配对文件',
      sshTab: 'SSH 一次性拉取',
      pairExportTitle: '在已配置的设备上生成配对包',
      pairExportTip: '将当前已启用的远端配置与同步密钥用随机 6 词配对码临时封包（15 分钟过期）。发送文件与配对码给另一台机器即可 10 秒完成接入。',
      pairGenBtn: '生成 15 分钟配对文件',
      pairGenBusy: '生成中…',
      pairCodeLabel: '6 词配对码（请与文件分渠道传输，用后删除）',
      pairDownloadBtn: '下载 .agylens-profile',
      pairCopyBtn: '复制配对码',
      pairJoinTitle: '在新设备上导入配对包加入',
      pairJoinTip: '选择另一台设备生成的 .agylens-profile 文件，粘贴 6 词配对码，先预览确认目标地址无误，再点击确认接入。',
      pairFileLabel: '配对文件 (.agylens-profile)',
      pairCodeInput: '6 词配对码（支持整段粘贴自动拆分）',
      pairPreviewBtn: '1. 预览目标配置',
      pairPreviewBusy: '预览中…',
      pairConfirmBtn: '2. 确认目标并接入',
      pairConfirmBusy: '接入中…',
      pairDestType: '存储类型',
      pairDestGroup: '同步组',
      pairDestTarget: '目标地址',
      sshIntroTip: '无需任何云盘：通过本机已配好的 SSH（如 ~/.ssh/config 中的主机别名）一次性调用远端 agy-lens 导出加密/结构化快照并合并到本机。不会上传本机任何凭据。',
      sshTargetLabel: 'SSH 目标主机',
      sshTargetTip: '支持 ~/.ssh/config 中的别名（如 k8s-gpu、mac-local）或 user@host 格式。默认启用严格主机密钥校验。',
      sshAcceptNew: '首次连接自动信任主机指纹',
      sshAcceptNewTip: '对应 SSH StrictHostKeyChecking=accept-new。仅首次连接新主机时建议开启，已有主机指纹变更时仍会被拒绝。',
      sshPreviewBtn: '预览拉取差异',
      sshPreviewBusy: '预览拉取中…',
      sshRunBtn: '确认拉取',
      sshRunBusy: '拉取合并中…',
      // File picker
      chooseFileBtn: '选择文件',
      noFileChosen: '未选择文件',
      clearFileBtn: '清除',
      loadPathBtn: '读取',
      loadingPathBtn: '读取中…',
      pairPathPlaceholder: '或直接输入/粘贴本地路径（如 C:\\...\\agy-lens.agylens-profile）',
      importPathPlaceholder: '或直接输入/粘贴本地路径（如 C:\\...\\agy-lens-backup.agylens）',
      msgFilePathLoaded: '已从本地路径读取：{name}',
      // Offline transfer
      exportTitle: '导出本机离线同步包',
      exportTip: '将本机的账号目录、额度锚点与聚合用量打包导出。加密包（.agylens）使用下方口令做 AES-256-GCM 加密，适合跨机器安全拷贝；明文 JSON 便于人工核对或归档。',
      exportPassLabel: '导出加密口令 (.agylens)',
      exportPassTip: '仅用于加密本次导出的单个 .agylens 离线文件（与云端同步组口令相互独立，互不影响）。至少 8 位，支持一键随机生成并复制；导入该文件时输入同一口令即可解密。导出明文 JSON 无需填写。',
      exportPassPlaceholder: '至少 8 位（仅对本次导出有效，可自动生成）',
      exportPassGenBtn: '随机生成',
      exportPassCopyBtn: '复制',
      exportPassCopiedBtn: '已复制 ✓',
      msgExportPassGen: '已生成单次加密口令（仅用于本次导出文件），建议先复制留存再点击导出。',
      msgExportPassCopied: '导出加密口令已复制到剪贴板。',
      exportEnc: '导出加密包 (.agylens)',
      exportEncBusy: '加密导出中…',
      exportPlain: '导出明文 JSON',
      exportPlainBusy: '导出中…',
      importTitle: '导入离线同步包',
      importTip: '选择另一台机器导出的 .agylens 或 .json 备份文件，先预览将新增的账号与锚点数量，确认无误后再写入本机（写入前自动创建 SQLite 备份）。',
      importFileLabel: '选择备份文件 (.agylens / .json)',
      importPassLabel: '解密口令（加密包必填）',
      importPassPlaceholder: '若导入 .agylens 加密包请输入口令',
      importDryRun: '预览合并差异',
      importDryBusy: '解析预览中…',
      importApply: '确认导入',
      importApplyBusy: '导入合并中…',
      previewSummary: '{name} · 新增 {acc} 个账号 · 新增 {anc} 条锚点 · 写入 {rol} 条聚合记录',
      previewSelfSkipped: '「{name}」为本机导出包 · 已幂等跳过（本机数据无变更）',
      previewUpToDate: '「{name}」快照已是最新（seq={seq}）· 已幂等跳过（无变更）',
      previewRollbackSkipped: '「{name}」快照已跳过：{reason}',
      msgImportSelfSkipped: '该离线包来自本机（{name}），已幂等跳过，本机数据无变更。',
      msgImportUpToDate: '来自「{name}」的离线快照已是最新，已幂等跳过，无变更。',
      // Peers & Rotate & Privacy
      peersSubTitle: '已同步对端设备',
      rotateKeyTitle: '轮换同步组加密口令',
      rotateKeyTip: '当某台设备丢失或需更换口令时，轮换会升级云端 keyEpoch 并重新加密后续快照。轮换后需在其余信任设备上使用新口令重新解锁。',
      rotateNeedEnableHint: '需先在「远端存储配置」中启用并解锁云端同步后，才可轮换同步组口令。',
      rotatePassPlaceholder: '输入新口令（至少 8 位）',
      rotateKeyBtn: '轮换口令',
      rotateKeyBusy: '轮换中…',
      rotateUnlockedHint: '本机已解锁：即使忘记旧口令，也可直接输入新口令完成轮换，或立即导出紧急恢复密钥备用。',
      recoveryKeyTitle: '紧急恢复密钥（防忘记口令）',
      recoveryKeyTip: '恢复密钥封装了当前同步组的派生主密钥与校验码，永不上传云端。请妥善保存到密码管理器或本地文件；日后若忘记口令，可直接粘贴恢复密钥解锁并轮换新口令。',
      recoveryKeyRevealBtn: '查看 / 导出恢复密钥',
      recoveryKeyRevealBusy: '生成中…',
      recoveryKeyCopyBtn: '复制恢复密钥',
      recoveryKeyCopiedBtn: '已复制 ✓',
      recoveryKeySaveBtn: '保存恢复卡片 (.txt)',
      recoveryKeyDismissBtn: '收起',
      recoveryKeyBannerHint: '请妥善保存这份紧急恢复密钥（轮换口令后旧恢复密钥会失效）：',
      msgRecoverySaved: '恢复卡片已保存：{path}',
      resetGroupTitle: '忘记口令？重置云端同步组（保留本机历史）',
      resetGroupTip: '当所有设备均忘记口令且未留存恢复密钥时使用：自动备份本机 SQLite 数据库，清理云端旧密文，以新口令建立全新同步组并重新上传本机完整历史（不会删除本机数据）。',
      resetGroupToggleBtn: '展开云端重建',
      resetGroupHideBtn: '收起',
      resetGroupDesc: '本机全部历史记录将完整保留并自动备份；云端旧同步组的不可解密密文将被清理，其他设备需使用新口令重新接入。',
      resetGroupConfirmLabel: '我已了解：保留本机历史，清空云端旧密文并重建新同步组',
      resetGroupPassPlaceholder: '设置新同步组口令（至少 8 位）',
      resetGroupBtn: '重置并重建同步组',
      resetGroupBusy: '重置中…',
      msgGroupReset: '云端同步组已重建（清理 {cleaned} 个旧对象，已推送 seq={seq}），请保存下方新恢复密钥！',
      privacyTitle: '数据同步边界与信任模型',
      privacyYesLabel: '会同步（端到端加密）',
      privacyYesDesc: '账号目录、额度快照与重置记录、按模型/分钟/小时汇总的聚合用量。',
      privacyNoLabel: '绝不上传',
      privacyNoDesc: '对话正文、提示词、会话标题、会话 ID、工作区路径、本地切号时间线、OAuth 凭据。',
      privacyRevokeLabel: '丢失设备吊销',
      privacyRevokeDesc: '仅删除远端数据不足以阻止旧设备继续写入，须同时吊销其云端访问凭据并轮换同步口令（keyEpoch）。',
      backupsLine: '本地自动导入前备份（{n} 份）：{dir}',
      // Devices modal & statuses
      devicesModalTitle: '已同步设备',
      localBadge: '本机',
      ignoredTag: '已忽略',
      forkTag: '分叉',
      filterThisDevice: '在主面板筛选此设备',
      compareAllLink: '查看各设备用量对比…',
      singleDevicesHdr: '单台设备',
      localOnlyTag: '仅本机',
      quotaGlobalTag: '全设备',
      forkBanner: '检测到设备分叉（{n} 台），已自动隔离。请在设备管理中「从远端重拉」恢复。',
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
      noPeersYet: '暂无其他已同步设备。可在「新设备快速接入」生成配对文件，或在新设备配置同一远端。',
      activeAccShow: '展开当前活跃账号',
      activeAccHide: '收起活跃账号',
      noActiveAcc: '无活跃账号信息',
      loadingText: '加载中…',
      turnsUnit: '{n} 轮',
      // Action feedback messages (localized!)
      msgMachineSaved: '本机名称已保存。',
      msgUnlocked: '同步口令已在当前会话解锁。',
      msgTestOk: '连接成功 · 延迟 {ms}ms · {n} 个对象 · 同步组{meta}',
      msgMetaFound: '已存在',
      msgMetaNew: '将新建',
      msgStoreSaved: '远端配置已验证并启用。',
      msgProfileSaved: '远端配置「{name}」已保存（未更改当前启用的远端）。',
      msgProfileDeleted: '已删除远端配置。',
      msgProfileSwitched: '已切换并启用远端「{name}」。',
      msgProfileMigrated: '已迁移至「{name}」（迁移前拉取 {pulled} 台对端，已推送 seq={seq}）。请在其余设备上切换或重新配对此远端。',
      msgSyncDisabled: '已停用云端同步。',
      msgSyncedOk: '同步完成：推送 seq={seq}，处理 {peers} 台对端设备。',
      msgPeerOpOk: '对端设备操作已完成。',
      msgKeyRotated: '同步组口令已轮换至 keyEpoch={epoch}，请在其他设备上更新口令。',
      msgPairGenerated: '已生成 15 分钟限时配对包，请下载文件并安全发送 6 词配对码。',
      msgPairCopied: '6 词配对码已复制。',
      msgPairJoined: '已成功接入同步组并拉取对端数据！',
      msgSshPulled: '已从 {name} 拉取并合并数据。',
      msgExported: '离线同步包已生成并下载。',
      msgImported: '已导入来自 {name} 的离线同步数据。',
      msgInvalidJson: '所选文件不是有效的 JSON / .agylens 同步包。',
      msgAutoSyncSaved: '后台自动同步间隔已更新。',
      msgNeedEnableForPair: '请先在「远端存储配置」启用云端同步，再生成配对文件。',
      msgNeedPassForActivate: '如果目标远端为新同步组或需验证，请先在下方填写端到端加密口令（至少 8 位）后再点击启用/迁移。',
    },
    en: {
      sectionTitle: 'Multi-Device Sync',
      sectionTip: 'End-to-end encrypted sync for accounts, quota anchors, and usage aggregates across Windows, macOS, and Linux.',
      connected: 'Connected',
      disabled: 'Disabled',
      needsUnlock: 'Paused: Passphrase required',
      syncNow: 'Sync Now',
      syncing: 'Syncing…',
      viewDevices: 'Devices',
      lastSync: 'Last sync',
      lastPushShort: 'Pushed',
      lastPullShort: 'Pulled',
      localPushPullTip: 'Last pushed by this device: {push} · Last pulled: {pull}',
      peerUploadPullTip: 'Last pushed by this peer: {push} · Last pulled locally: {pull}',
      never: 'Never',
      devicesCount: '{n} devices',
      machineName: 'Machine Name',
      machineNameTip: 'Friendly display name used in Devices Overview and quota anchor provenance (e.g. "Win-Desktop", "MacBook-Neo").',
      saveName: 'Save',
      savingShort: 'Saving…',
      defaultScope: 'Default Analytics Scope',
      defaultScopeTip: 'Controls whether dashboard analytics default to This Machine or All Devices. Quota budget always merges across all synced devices.',
      scopeLocal: 'This Machine',
      scopeAll: 'All Devices',
      autoSync: 'Background Auto-Sync',
      autoSyncTip: 'Automatically push and pull on a schedule. Requires "Remember derived key" or an unlocked session passphrase.',
      off: 'Off',
      everyMin: 'Every {n} min',
      accStore: 'Remote Storage',
      accStoreTip: 'Save multiple remote backends (Drive, WebDAV, S3/R2, GitHub, Self-Hosted Hub), keep one active at a time, and switch or migrate between them.',
      accOnboard: 'New Device Onboarding',
      accOnboardTip: 'Two zero-typing ways to connect another machine:\n1. Pairing File: generate a 15-minute sealed profile + 6-word code to join in 10 seconds;\n2. SSH One-Shot Pull: pull a peer snapshot directly over SSH with no cloud storage.',
      accTransfer: 'Manual Backup & Export/Import',
      accTransferTip: 'Export an encrypted .agylens bundle or plaintext JSON for offline transfer, or import a bundle from another machine.',
      accPeers: 'Devices & Privacy Boundary',
      accPeersTip: 'Manage synced peers (ignore, restore, rebuild forked peer, delete remote data), rotate group passphrase (keyEpoch), and inspect privacy guarantees.',
      savedRemotesTitle: 'Saved Remotes',
      savedRemotesTip: 'Pre-configure multiple remotes (e.g. Jianguoyun + Cloudflare R2 + Google Drive), keep one active, and switch or migrate data anytime.',
      addRemoteBtn: '+ Add Remote',
      activeTag: 'Active',
      credsSavedTag: 'Creds saved',
      credsEmptyTag: 'No creds',
      editBtn: 'Edit',
      switchBtn: 'Activate',
      switchBtnTip: 'Activate this remote on this device: joins an existing sync group after verifying passphrase, or initializes a new group if empty.',
      switchStandaloneBtn: 'Standalone',
      switchStandaloneBtnTip: 'Switch only this device to this remote without sending a migration notice to peers on the old remote. Initializes an independent sync group if empty (other devices activating the same remote with the same passphrase will join it; others stay on the old remote).',
      switchingBtn: 'Switching…',
      migrateBtn: 'Migrate Here',
      migrateBtnTip: 'Recommended (move whole group): pulls latest peers from current remote, preserves sync group & key on the new remote, pushes state, and posts a signed migration notice on the old remote so peers can follow with one click.',
      migratingBtn: 'Migrating…',
      deleteBtn: 'Delete',
      profileNameLabel: 'Profile Name',
      profileNameTip: 'A friendly label to distinguish this remote in your Saved Remotes list (e.g. "R2 Primary", "Jianguoyun").',
      profileNamePlaceholder: 'e.g. Cloudflare R2 / Jianguoyun',
      backendType: 'Storage Type',
      backendTypeTip: 'Choose your storage backend. All payloads are AES-256-GCM encrypted on-device before upload.',
      preset: 'Quick Preset',
      presetTip: 'Pre-fills standard endpoint, region, and path defaults for popular providers with a step-by-step quick guide.',
      typeFs: 'Sync Folder',
      typeGithub: 'GitHub',
      typeGithubRec: 'GitHub ★',
      typeS3: 'S3 / R2',
      typeWebdav: 'WebDAV',
      typeHttp: 'HTTP Hub',
      masterToggleTip: 'Enable or pause multi-device cloud sync. Turning off stops background auto-sync while keeping all saved remote profiles.',
      masterToggleNeedRemoteTip: 'No remote saved yet: configure and save at least one remote below before enabling sync.',
      autoDetectedHint: 'Auto-filled from local environment ({detail}); edit freely if needed.',
      autoSyncPausedNote: 'Cloud sync is currently off, so background auto-sync is paused until sync is enabled above.',
      shareProfilesLabel: 'Share cloud remote configs across group',
      shareProfilesTip: 'Syncs cloud remote definitions (S3/R2, WebDAV, HTTP, GitHub repo templates) and deletions across devices in this group. Local sync folders (Google Drive/OneDrive/iCloud) and local gh CLI auth never sync.',
      shareCredsLabel: 'Also sync encrypted cloud credentials (Off by default)',
      shareCredsTip: 'Encrypts remote Access Keys / App Passwords / Tokens with the group E2EE master key so other trusted devices can switch remotes without re-entering secrets.',
      shareCredsExplainTitle: 'How it works & security notice',
      shareCredsExplainBody: '• Credentials are only transmitted during live cloud sync inside an E2EE per-blob HKDF + AES-256-GCM remote_profiles shard (cloud providers never see plaintext).\n• Never written to offline bundles, local sync folders, or SSH bootstrap exports.\n• Strictly bound to exact public HTTPS destination bindings (blocking private/loopback SSRF).\n• Notice: E2EE protects against storage providers, not compromised peer devices. Enable only on your own trusted machines; if a device is lost, revoke cloud keys and rotate your sync passphrase.',
      autoFollowLabel: 'Auto-follow group remote migrations (Off by default)',
      autoFollowTip: 'When enabled, the next manual or scheduled sync automatically verifies the target group HMAC and switches without prompting when a peer migrates the group.',
      autoFollowExplainTitle: 'Auto-follow behavior & notice',
      autoFollowExplainBody: '• Evaluated during this device’s next manual or scheduled sync upon reading a peer migration_notice.enc.\n• Still enforces public HTTPS SSRF checks, exact destination binding, and target meta.json HMAC verification before switching.\n• Automatically falls back to the manual confirmation banner if target credentials are missing or verification fails.\n• Notice: Best for headless servers or when every device in the sync group is your own trusted machine.',
      syncPrefsLabel: 'Sync preferences & custom pricing',
      syncPrefsTip: 'Syncs language, module visibility/order, display/cache metrics, auto-switch policies, auto-quota thresholds, estimation toggles, and custom model pricing as an E2EE shard. Local paths, ports, layout, sources, and OS-specific desktop sync mode always stay local, with zero-clobber baseline protection.',
      syncPrefsExplainTitle: 'Synced scope & zero-clobber protection',
      syncPrefsExplainBody: '• Synced: language, module visibility/order, quota/speed/cache display preferences, auto-switch policies, auto-quota thresholds, calibration/estimation settings, and custom model pricing overrides (including deletions).\n• Local-only: OS-specific desktop sync mode, CLI path, watcher/auto-quota enable switches, companion port, layout thresholds, and fold state.\n• Safe onboarding: untouched defaults never overwrite peers; existing differences stay intact until explicitly edited.',
      profileLocalTag: 'Local path',
      profileLocalTagTip: 'Local sync-folder paths are OS-specific and never synced across machines. Configure each machine’s own folder path to sync encrypted data via your drive client.',
      profileSharedLocalAuthTag: 'Shared · Local auth',
      profileSharedLocalAuthTagTip: 'Repo and branch config syncs across the group, while authentication uses each machine’s own gh CLI login (tokens never sync).',
      profileSharedTag: 'Shared',
      profileSharedTagTip: 'Config syncs across devices in this group; credentials also sync end-to-end encrypted when credential sharing is enabled.',
      profilePendingDelTag: 'Deleted on peer',
      migBannerTitle: 'A peer migrated this sync group to "{name}"',
      migBannerFollowBtn: 'Verify & Follow',
      migBannerFollowingBtn: 'Verifying…',
      migBannerDismissBtn: 'Dismiss',
      msgSharePrefsSaved: 'Remote profile sharing preferences updated.',
      msgMigrationFollowed: 'Verified target group and switched to "{name}".',
      msgAutoFollowed: 'Auto-verified and followed migration to "{name}" (pushed seq={seq}).',
      msgAutoFollowFallback: 'Migration to "{name}" detected, but auto-follow did not complete ({err}); please follow manually.',
      msgMigrationDismissed: 'Migration notice dismissed.',
      saveAsPathPrompt: 'No native GUI save dialog on this host. Enter a destination path on this host (supports ~/ or directory), or download to your local browser:',
      saveAsPathPlaceholder: 'e.g. ~/agy-lens-backup.agylens or /tmp/backup.agylens',
      saveAsPathBtn: 'Save to Path',
      saveAsCopyContentBtn: 'Copy Content',
      saveAsBrowserBtn: 'Browser Download',
      saveAsCancelBtn: 'Cancel',
      msgContentCopied: 'Full file content copied to clipboard.',
      msgBrowserDownloadHint: 'Triggered browser download (check your browser Downloads folder); host copy remains at: {path}',
      msgWebviewDownloadHint: 'Attempted browser download, but IDE sidebar WebViews usually block direct downloads. Use "Save to Path" or "Copy Content" above, or open in an external browser; host copy remains at: {path}',
      needEnableHint: 'Enable and unlock cloud sync in Settings first',
      msgNeedRemoteFirst: 'No remote configured yet. Set up and save a remote below first.',
      msgSavedToPath: 'Saved to: {path}',
      msgSavedPicker: 'Saved file: {name}',
      msgSavedAsPath: 'Saved as: {path}',
      msgFolderOpened: 'Opened export folder.',
      msgFolderHeadless: 'Headless/remote Linux environment has no desktop file manager; file is saved at {path}. Use Copy Path or Save As to download.',
      openFolderBtn: 'Open Folder',
      copyPathBtn: 'Copy Path',
      saveAsBtn: 'Save As…',
      msgPathCopied: 'File path copied.',
      msgSyncedWarn: 'Sync ran (pushed seq={seq}), but {issues} peer(s) had fork/pull errors; check Devices.',
      msgMasterEnabled: 'Cloud sync enabled.',
      msgMasterDisabled: 'Cloud sync paused (background auto-sync stopped).',
      errNotConfigured: 'Multi-device cloud sync is not configured or enabled yet.',
      errExportPassMin: 'Passphrase (min 8 chars) is required for encrypted .agylens export.',
      errPassMin: 'E2EE passphrase must be at least 8 characters.',
      errPassRequired: 'E2EE passphrase is required (min 8 chars).',
      errPassWrong: 'Incorrect sync passphrase. Please try again.',
      errStoreRequired: 'Storage backend configuration is required.',
      errDeleteActive: 'Cannot delete the currently active remote; disable sync or switch first.',
      errReadOnly: 'Sync mutations are disabled in read-only mode.',
      presetGdrive: 'Google Drive',
      presetOnedrive: 'OneDrive',
      presetIcloud: 'iCloud',
      presetDropbox: 'Dropbox',
      presetCustom: 'Custom Folder',
      presetGithub: 'GitHub Private Repo',
      presetR2: 'Cloudflare R2',
      presetAws: 'AWS S3',
      presetB2: 'Backblaze B2',
      presetGenericS3: 'MinIO / S3',
      presetJianguoyun: 'Jianguoyun',
      presetInfinicloud: 'InfiniCLOUD',
      presetNextcloud: 'Nextcloud',
      presetGenericDav: 'Generic WebDAV',
      presetHub: 'agy-lens sync-hub',
      presetWorker: 'CF Worker / HTTP',
      guideToggle: 'Quick Setup Steps & Agent Guide',
      guideRepoHint: 'Full tutorial in repo: {doc}',
      guideCopyBtn: 'Copy for Agent',
      guideCopiedBtn: 'Copied',
      fldRootPath: 'Sync Folder Path',
      fldRootPathTip: 'Absolute local path to a dedicated subfolder inside your desktop sync drive (Google Drive / OneDrive / iCloud / Dropbox).',
      fldPrefix: 'Subfolder Prefix (optional)',
      fldPrefixTip: 'ASCII subfolder path under the storage root (letters, digits, dot, underscore, hyphen, slash), e.g. agy-lens.',
      fldOwner: 'Owner',
      fldOwnerTip: 'Your GitHub username or organization name (the first segment in github.com/<owner>/<repo>).',
      fldRepo: 'Private Repo',
      fldRepoTip: 'Dedicated GitHub private repository name for AGY Lens encrypted sync data.',
      fldBranch: 'Branch',
      fldBranchTip: 'Dedicated branch for encrypted snapshots (default: agy-lens-sync).',
      fldPat: 'Fine-grained PAT Token',
      fldPatTip: 'Create in GitHub Settings → Developer settings → Fine-grained tokens with Contents: Read & Write permission scoped only to this private repo.',
      ghAuthModeLabel: 'GitHub Auth Mode',
      ghAuthModeTip: 'Fine-grained PAT is scoped to one private repo and works with Pairing Files; Local gh CLI needs zero manual token and keeps tokens in-memory (cannot be sealed into pairing files).',
      ghAuthPat: 'Fine-grained PAT',
      ghAuthCli: 'Local gh CLI (Zero-token)',
      ghCliReadyNote: 'Local gh CLI is signed in ({owner}); tokens are fetched in-memory on demand and never saved to disk.',
      ghCliNotReadyNote: 'Local gh CLI is not signed in. Run "gh auth login" first or switch to PAT mode.',
      ghCreateRepoBtn: 'Create Private Repo via gh',
      ghCreatingRepoBtn: 'Creating repo…',
      msgGhRepoCreated: 'Created private repository {repo} via gh.',
      msgGhRepoExists: 'Repository {repo} already exists and is ready.',
      fldEndpoint: 'Endpoint URL',
      fldEndpointTip: 'HTTPS endpoint for S3-compatible storage. For Cloudflare R2: https://<AccountID>.r2.cloudflarestorage.com.',
      fldBucket: 'Bucket',
      fldBucketTip: 'Bucket name created in your object storage console (e.g. agy-lens).',
      fldRegion: 'Region',
      fldRegionTip: 'Bucket region. Use "auto" for Cloudflare R2, or the provider region code (e.g. us-east-1) for AWS S3 / B2.',
      fldAccessKey: 'Access Key ID',
      fldAccessKeyTip: 'S3 API Access Key ID, scoped to the target bucket only.',
      fldSecretKey: 'Secret Access Key',
      fldSecretKeyTip: 'Paired S3 Secret Access Key, stored locally with current-user 0600 permissions.',
      fldDavUrl: 'WebDAV Server URL',
      fldDavUrlTip: 'WebDAV root URL. For Jianguoyun, include your top-level sync folder (e.g. https://dav.jianguoyun.com/dav/我的坚果云/).',
      fldDavUser: 'Username',
      fldDavUserTip: 'WebDAV login username (registered email for Jianguoyun, username for InfiniCLOUD / Nextcloud).',
      fldDavPass: 'App Password',
      fldDavPassTip: 'App-specific WebDAV password generated in your provider security settings (not your main login password).',
      fldHttpUrl: 'Hub / HTTP URL',
      fldHttpUrlTip: 'Base URL of your self-hosted agy-lens sync-hub or Cloudflare Worker sync endpoint.',
      fldBearer: 'Bearer Token',
      fldBearerTip: 'Authorization token configured on the sync-hub (--token-env) or Worker server.',
      credsSavedPlaceholder: 'Saved (leave blank to keep)',
      destBoundNote: 'Security: changing endpoint, bucket, or repo clears saved credentials to prevent misdirected secrets.',
      passphrase: 'E2EE Passphrase',
      passphraseTip: 'Derives an AES-256-GCM key via scrypt on-device so cloud storage never sees plaintext. All devices in the same group must share the same passphrase (min 8 chars).',
      passphraseHint: 'Configured (leave blank to keep)',
      passphraseMin: 'Min 8 characters (or paste an AGYRK-1-... Recovery Key to join an existing group)',
      rememberKey: 'Remember derived key',
      rememberKeyTip: 'Saves the derived key locally with current-user ACL so background auto-sync works across restarts without unlocking manually. Disable on shared machines.',
      unlockPlaceholder: 'Enter sync passphrase or Recovery Key (AGYRK-1-...)',
      unlockBtn: 'Unlock',
      unlockingBtn: 'Unlocking…',
      forgotPassLink: 'Forgot passphrase?',
      testConn: 'Test Connection',
      testing: 'Testing…',
      saveProfileOnly: 'Save Profile',
      savingProfile: 'Saving…',
      saveEnable: 'Save & Enable',
      saving: 'Enabling…',
      disableSync: 'Disable Sync',
      disabling: 'Disabling…',
      pairTab: 'Pairing File',
      sshTab: 'SSH One-Shot Pull',
      pairExportTitle: 'Generate Pairing Profile on Configured Device',
      pairExportTip: 'Seals your active remote config and sync key with a random 6-word code (expires in 15 min) for 10-second onboarding on another device.',
      pairGenBtn: 'Generate 15m Pairing Profile',
      pairGenBusy: 'Generating…',
      pairCodeLabel: '6-Word Pairing Code (send separately from file; delete after use)',
      pairDownloadBtn: 'Download .agylens-profile',
      pairCopyBtn: 'Copy Code',
      pairJoinTitle: 'Join Existing Sync Group',
      pairJoinTip: 'Select the .agylens-profile file from another device, paste the 6-word code, preview destination, then approve to join.',
      pairFileLabel: 'Pairing Profile (.agylens-profile)',
      pairCodeInput: '6-Word Pairing Code (paste full code into first box)',
      pairPreviewBtn: '1. Preview Destination',
      pairPreviewBusy: 'Previewing…',
      pairConfirmBtn: '2. Approve & Join',
      pairConfirmBusy: 'Joining…',
      pairDestType: 'Type',
      pairDestGroup: 'Group',
      pairDestTarget: 'Destination',
      sshIntroTip: 'Zero cloud required: runs a one-shot SSH pull from another host configured in ~/.ssh/config and merges its snapshot locally without copying credentials.',
      sshTargetLabel: 'SSH Target Host',
      sshTargetTip: 'SSH host alias from ~/.ssh/config (e.g. k8s-gpu, mac-local) or user@host. Strict host-key checking is enforced.',
      sshAcceptNew: 'Trust host key on first connect',
      sshAcceptNewTip: 'Passes StrictHostKeyChecking=accept-new. Trusts unknown hosts once while still blocking changed fingerprints.',
      sshPreviewBtn: 'Preview Diff',
      sshPreviewBusy: 'Previewing…',
      sshRunBtn: 'Confirm Pull',
      sshRunBusy: 'Pulling…',
      chooseFileBtn: 'Choose File',
      noFileChosen: 'No file selected',
      clearFileBtn: 'Clear',
      loadPathBtn: 'Load',
      loadingPathBtn: 'Loading…',
      pairPathPlaceholder: 'Or enter/paste local file path (e.g. C:\\...\\agy-lens.agylens-profile)',
      importPathPlaceholder: 'Or enter/paste local file path (e.g. C:\\...\\agy-lens-backup.agylens)',
      msgFilePathLoaded: 'Loaded from local path: {name}',
      exportTitle: 'Export Offline Bundle',
      exportTip: 'Package local accounts, quota anchors, and usage aggregates. Encrypted (.agylens) bundles use AES-256-GCM; plaintext JSON is human-readable.',
      exportPassLabel: 'Export Passphrase (.agylens)',
      exportPassTip: 'Applies ONLY to this single exported .agylens file (independent of your cloud sync passphrase). Min 8 chars; you can auto-generate and copy one. Not needed for plaintext JSON.',
      exportPassPlaceholder: 'Min 8 chars (single-export only; or auto-generate)',
      exportPassGenBtn: 'Generate',
      exportPassCopyBtn: 'Copy',
      exportPassCopiedBtn: 'Copied ✓',
      msgExportPassGen: 'Generated one-time export passphrase — copy it before exporting.',
      msgExportPassCopied: 'Export passphrase copied to clipboard.',
      exportEnc: 'Export Encrypted (.agylens)',
      exportEncBusy: 'Exporting…',
      exportPlain: 'Export Plaintext JSON',
      exportPlainBusy: 'Exporting…',
      importTitle: 'Import Offline Bundle',
      importTip: 'Select an exported .agylens or .json file, preview merge counts, then confirm import (creates an automatic pre-import SQLite backup).',
      importFileLabel: 'Backup File (.agylens / .json)',
      importPassLabel: 'Decryption Passphrase (if encrypted)',
      importPassPlaceholder: 'Enter passphrase for .agylens bundle',
      importDryRun: 'Preview Merge Diff',
      importDryBusy: 'Previewing…',
      importApply: 'Confirm Import',
      importApplyBusy: 'Importing…',
      previewSummary: '{name} · +{acc} accounts · +{anc} anchors · {rol} rollups',
      previewSelfSkipped: '"{name}" is this machine\'s own export · idempotently skipped (no changes)',
      previewUpToDate: '"{name}" snapshot is already up to date (seq={seq}) · idempotently skipped',
      previewRollbackSkipped: '"{name}" snapshot skipped: {reason}',
      msgImportSelfSkipped: 'This backup is from this machine ({name}); idempotently skipped with no changes.',
      msgImportUpToDate: 'Snapshot from "{name}" is already up to date; idempotently skipped.',
      peersSubTitle: 'Synced Peer Devices',
      rotateKeyTitle: 'Rotate Group Passphrase',
      rotateKeyTip: 'Upgrades keyEpoch on the remote store and re-encrypts future snapshots. Update the passphrase on other trusted devices afterward.',
      rotateNeedEnableHint: 'Enable and unlock cloud sync in Remote Storage first to rotate the group passphrase.',
      rotatePassPlaceholder: 'New passphrase (min 8 chars)',
      rotateKeyBtn: 'Rotate Key',
      rotateKeyBusy: 'Rotating…',
      rotateUnlockedHint: 'Unlocked on this device: even if you forgot your old passphrase, you can rotate directly to a new passphrase or export an Emergency Recovery Key.',
      recoveryKeyTitle: 'Emergency Recovery Key',
      recoveryKeyTip: 'Encapsulates the derived master key & integrity tag locally (never uploaded). Store it in a password manager; if you forget your passphrase, paste it into any unlock/passphrase box.',
      recoveryKeyRevealBtn: 'Reveal / Export Recovery Key',
      recoveryKeyRevealBusy: 'Generating…',
      recoveryKeyCopyBtn: 'Copy Recovery Key',
      recoveryKeyCopiedBtn: 'Copied ✓',
      recoveryKeySaveBtn: 'Save Recovery Card (.txt)',
      recoveryKeyDismissBtn: 'Hide',
      recoveryKeyBannerHint: 'Save this Emergency Recovery Key privately (key rotation supersedes older keys):',
      msgRecoverySaved: 'Recovery card saved: {path}',
      resetGroupTitle: 'Forgot Passphrase? Reset Cloud Sync Group (Keep Local History)',
      resetGroupTip: 'Ultimate fallback when all devices are locked with no recovery key: backs up local SQLite, clears old undecryptable remote blobs, initializes a new group with a fresh passphrase, and pushes full local history.',
      resetGroupToggleBtn: 'Open Cloud Reset',
      resetGroupHideBtn: 'Hide',
      resetGroupDesc: 'All local history is preserved and auto-backed up. Old undecryptable cloud blobs will be cleared and other devices must rejoin with the new passphrase.',
      resetGroupConfirmLabel: 'I understand: keep local history, clear old cloud group, and create a new one',
      resetGroupPassPlaceholder: 'New sync group passphrase (min 8 chars)',
      resetGroupBtn: 'Reset & Rebuild Cloud Group',
      resetGroupBusy: 'Resetting…',
      msgGroupReset: 'Cloud sync group rebuilt (cleaned {cleaned} old objects, pushed seq={seq}). Save your new Recovery Key below!',
      privacyTitle: 'Privacy Boundary & Trust Model',
      privacyYesLabel: 'Synced (E2EE)',
      privacyYesDesc: 'Account catalog, quota anchors/resets, per-model/minute/hour usage aggregates.',
      privacyNoLabel: 'Never uploaded',
      privacyNoDesc: 'Prompts, responses, titles, conversation IDs, workspace paths, local switch history, OAuth tokens.',
      privacyRevokeLabel: 'Revoking a lost device',
      privacyRevokeDesc: 'Deleting remote data alone cannot block writes; also revoke its storage credentials and rotate the passphrase (keyEpoch).',
      backupsLine: 'Local pre-import backups ({n}): {dir}',
      devicesModalTitle: 'Synced Devices',
      localBadge: 'Local',
      ignoredTag: 'Ignored',
      forkTag: 'FORK',
      filterThisDevice: 'Filter in Dashboard',
      compareAllLink: 'Compare All Devices…',
      singleDevicesHdr: 'Single Device',
      localOnlyTag: 'Local only',
      quotaGlobalTag: 'All devices',
      forkBanner: 'Fork detected on {n} peer(s) and quarantined. Use "Rebuild from remote" in Devices to recover.',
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
      loadingText: 'Loading…',
      turnsUnit: '{n} turns',
      msgMachineSaved: 'Machine name saved.',
      msgUnlocked: 'Sync key unlocked for this session.',
      msgTestOk: 'Connected · {ms}ms · {n} objects · group {meta}',
      msgMetaFound: 'found',
      msgMetaNew: 'new',
      msgStoreSaved: 'Sync configuration verified and enabled.',
      msgProfileSaved: 'Remote profile "{name}" saved (active remote unchanged).',
      msgProfileDeleted: 'Saved remote profile deleted.',
      msgProfileSwitched: 'Switched active remote to "{name}".',
      msgProfileMigrated: 'Migrated to "{name}" (pulled {pulled} peer(s) first, pushed seq={seq}). Switch or re-pair other devices to this remote.',
      msgSyncDisabled: 'Sync disabled.',
      msgSyncedOk: 'Synced: pushed seq={seq}, processed {peers} peer(s).',
      msgPeerOpOk: 'Peer action completed.',
      msgKeyRotated: 'Key rotated to keyEpoch={epoch}. Update passphrase on other devices.',
      msgPairGenerated: '15-minute pairing profile generated. Download the file and share the 6-word code separately.',
      msgPairCopied: 'Pairing code copied.',
      msgPairJoined: 'Joined sync group and pulled peers!',
      msgSshPulled: 'SSH pull completed from {name}.',
      msgExported: 'Offline bundle downloaded.',
      msgImported: 'Imported offline bundle from {name}.',
      msgInvalidJson: 'Invalid JSON / .agylens file selected.',
      msgAutoSyncSaved: 'Background auto-sync interval saved.',
      msgNeedEnableForPair: 'Enable cloud sync in Remote Storage first before generating a pairing file.',
      msgNeedPassForActivate: 'Enter your E2EE passphrase (min 8 chars) below if the target remote is new or requires verification.',
    },
  };

  function getPresetGuide(type, preset, lang) {
    const isEn = lang === 'en';
    const key = `${type}:${preset}`;
    const guides = {
      'fs:gdrive': {
        doc: 'docs/sync/local-folder.md',
        steps: isEn
          ? [
              'Install Google Drive for Desktop and mirror/stream a folder on each device.',
              'Create a dedicated subfolder (e.g. agy-lens) and paste its local absolute path above.',
              'Set the same E2EE passphrase on all devices and click Save & Enable.',
            ]
          : [
              '在各设备安装 Google Drive 桌面客户端并挂载本地目录。',
              '在云盘目录内新建专属子文件夹（如 agy-lens），把本机绝对路径填入上方。',
              '设置 8 位以上 E2EE 口令并点击「保存并启用」，其他设备填各自对应的本地挂载路径与相同口令即可。',
            ],
      },
      'fs:onedrive': {
        doc: 'docs/sync/local-folder.md',
        steps: isEn
          ? [
              'Ensure OneDrive desktop sync is running and choose "Always keep on this device" for the subfolder.',
              'Paste the absolute folder path (e.g. C:\\Users\\<you>\\OneDrive\\agy-lens) above.',
              'Set an E2EE passphrase (8+ chars) and click Save & Enable.',
            ]
          : [
              '确保 OneDrive 桌面客户端已同步，建议对同步目录勾选「始终保留在此设备上」。',
              '填入专属子文件夹绝对路径（如 C:\\Users\\你的用户名\\OneDrive\\agy-lens）。',
              '设置 8 位以上 E2EE 口令后点击「保存并启用」。',
            ],
      },
      'fs:icloud': {
        doc: 'docs/sync/local-folder.md',
        steps: isEn
          ? [
              'Create an agy-lens folder in iCloud Drive.',
              'On macOS use ~/Library/Mobile Documents/com~apple~CloudDocs/agy-lens; on Windows use iCloudDrive\\agy-lens.',
              'Set the same E2EE passphrase and click Save & Enable.',
            ]
          : [
              '在 iCloud 云盘内新建 agy-lens 文件夹。',
              'macOS 路径通常为 ~/Library/Mobile Documents/com~apple~CloudDocs/agy-lens；Windows 为 iCloudDrive\\agy-lens。',
              '设置相同 E2EE 口令并点击「保存并启用」。',
            ],
      },
      'fs:dropbox': {
        doc: 'docs/sync/local-folder.md',
        steps: isEn
          ? [
              'Create an agy-lens subfolder inside your local Dropbox directory.',
              'Paste its local path above, set an E2EE passphrase, and click Save & Enable.',
            ]
          : [
              '在本地 Dropbox 目录下新建 agy-lens 子文件夹。',
              '填入本地绝对路径并设置 E2EE 口令，点击「保存并启用」。',
            ],
      },
      'fs:custom': {
        doc: 'docs/sync/local-folder.md',
        steps: isEn
          ? [
              'Point to any folder synced by Syncthing, Resilio, NAS SMB/NFS, or another cloud client.',
              'Ensure the folder is writable by the current user, then test & enable.',
            ]
          : [
              '填入任意由 Syncthing、NAS（SMB/NFS）或其他网盘同步的本地目录绝对路径。',
              '确认当前用户有读写权限后，测试连接并启用即可。',
            ],
      },
      'webdav:jianguoyun': {
        doc: 'docs/sync/webdav.md',
        steps: isEn
          ? [
              'In Jianguoyun Web → Account Info → Security Options → Add Third-Party App to generate an App Password.',
              'Set WebDAV URL to https://dav.jianguoyun.com/dav/我的坚果云/ (or an existing top-level sync folder) and Prefix to agy-lens.',
              'Enter your email + App Password + E2EE passphrase, Test Connection, then Save & Enable.',
            ]
          : [
              '登录坚果云网页版 → 账户信息 → 安全选项 → 第三方应用管理 → 添加应用，生成「应用专用密码」。',
              'WebDAV 地址填 https://dav.jianguoyun.com/dav/我的坚果云/（必须是已有顶层同步目录），子目录前缀填 agy-lens。',
              '填写坚果云注册邮箱、应用密码和 E2EE 口令，先「测试连接」再「保存并启用」（国内三机直连最稳）。',
            ],
      },
      'webdav:infinicloud': {
        doc: 'docs/sync/webdav.md',
        steps: isEn
          ? [
              'Open InfiniCLOUD My Page → enable Apps Connection (WebDAV) to get your server URL & App Password.',
              'Paste the https://<node>.teracloud.jp/dav/ URL, Username, and App Password above.',
              'Set Prefix (e.g. agy-lens) and E2EE passphrase, then Test & Save.',
            ]
          : [
              '登录 InfiniCLOUD My Page → 开启「Apps Connection (WebDAV)」获取节点 URL 与应用密码。',
              '填入 https://<节点>.teracloud.jp/dav/、用户名和应用密码，前缀填 agy-lens。',
              '设置 E2EE 口令后点击「测试连接」→「保存并启用」。',
            ],
      },
      'webdav:nextcloud': {
        doc: 'docs/sync/webdav.md',
        steps: isEn
          ? [
              'In Nextcloud Settings → Security → Devices & sessions, create a dedicated App Password.',
              'Paste your WebDAV URL (https://<host>/remote.php/dav/files/<user>/), Username, and App Password.',
              'Set Prefix (e.g. agy-lens) and E2EE passphrase, then Test & Save.',
            ]
          : [
              '在 Nextcloud 设置 → 安全 → 设备与会话中创建专用应用密码。',
              '填入 WebDAV 地址（https://<域名>/remote.php/dav/files/<用户名>/）、用户名与应用密码。',
              '设置前缀与 E2EE 口令后测试连接并启用。',
            ],
      },
      'webdav:generic': {
        doc: 'docs/sync/webdav.md',
        steps: isEn
          ? [
              'Enter any RFC 4918 WebDAV server URL supporting PROPFIND/MKCOL/PUT/GET/DELETE.',
              'Provide Basic Auth username & password + Prefix + E2EE passphrase.',
            ]
          : [
              '填入任意支持 PROPFIND/MKCOL/PUT/GET/DELETE 的标准 WebDAV 地址（如 Alist、群晖 NAS 等）。',
              '填写用户名、密码、前缀与 E2EE 口令后测试并启用。',
            ],
      },
      's3:r2': {
        doc: 'docs/sync/cloudflare-r2.md',
        steps: isEn
          ? [
              'In Cloudflare Dashboard → R2 → create a Bucket (e.g. agy-lens; 10 GB free tier).',
              'Manage R2 API Tokens → Create API Token with Object Read & Write scoped to that bucket.',
              'Fill Endpoint (https://<AccountID>.r2.cloudflarestorage.com), Bucket, Region=auto, Access Key & Secret, and E2EE passphrase.',
            ]
          : [
              '登录 Cloudflare 控制台 → R2 对象存储 → 创建 Bucket（如 agy-lens，免费 10GB 额度）。',
              '点击「管理 R2 API 令牌」创建令牌，权限仅勾选该 Bucket 的「对象读和写」，拿到 Access Key ID 与 Secret。',
              'Endpoint 填 https://<AccountID>.r2.cloudflarestorage.com，Region 填 auto，填入密钥和 E2EE 口令即可测试启用。',
            ],
      },
      's3:aws': {
        doc: 'docs/sync/cloudflare-r2.md',
        steps: isEn
          ? [
              'Create a private S3 bucket and an IAM user/policy limited to s3:GetObject/PutObject/DeleteObject/ListBucket on that bucket.',
              'Fill Endpoint (https://s3.<region>.amazonaws.com), Bucket, Region, and Access/Secret keys.',
            ]
          : [
              '创建私有 AWS S3 Bucket 及仅限该桶读写的最小权限 IAM 密钥。',
              '填入 Endpoint（https://s3.<region>.amazonaws.com）、Bucket、Region 与密钥并启用。',
            ],
      },
      's3:b2': {
        doc: 'docs/sync/cloudflare-r2.md',
        steps: isEn
          ? [
              'Create a private Backblaze B2 bucket and note its S3-compatible Endpoint URL.',
              'Generate an Application Key scoped to that bucket, then fill Endpoint, Bucket, Region, and keys.',
            ]
          : [
              '在 Backblaze B2 创建私有 Bucket 并复制其 S3 Endpoint 地址。',
              '生成仅限该 Bucket 的 Application Key，填入上方字段并测试启用。',
            ],
      },
      's3:generic': {
        doc: 'docs/sync/cloudflare-r2.md',
        steps: isEn
          ? [
              'Works with MinIO, Garage, Ceph RGW, Alibaba OSS / Tencent COS (S3 compatible).',
              'Fill HTTPS Endpoint, Bucket, Region, and S3 Access/Secret keys.',
            ]
          : [
              '适用于 MinIO、Garage、OSS/COS（S3 兼容模式）等任意 S3 协议对象存储。',
              '填入 Endpoint、Bucket、Region 与 Access/Secret Key 即可测试启用。',
            ],
      },
      'github:github': {
        doc: 'docs/sync/github.md',
        steps: isEn
          ? [
              'Create an empty Private GitHub repo (e.g. agy-lens-sync).',
              'Create a Fine-grained PAT scoped ONLY to this repo with Contents: Read & Write.',
              'Fill Owner, Repo, Branch (default agy-lens-sync), PAT, and E2EE passphrase.',
            ]
          : [
              '在 GitHub 新建一个私有仓库（建议命名为 agy-lens-sync，勾选 Private）。',
              '在 GitHub Settings → Developer settings → Fine-grained tokens 中生成令牌，仅选择该仓库并授予 Contents: Read and write。',
              '填入 Owner、仓库名、分支（默认 agy-lens-sync）、PAT 和 E2EE 口令即可测试启用。',
            ],
      },
      'http:hub': {
        doc: 'docs/sync/self-hosted.md',
        steps: isEn
          ? [
              'Start the built-in zero-dep server on your VPS/LAN: SYNC_TOKEN=... agy-lens sync-hub --dir /var/lib/agy-sync --port 4329 --token-env SYNC_TOKEN.',
              'Put it behind HTTPS reverse proxy (Caddy/Nginx) for internet access, then fill URL & Bearer Token above.',
            ]
          : [
              '在你的 VPS 或局域网主机启动内置零依赖同步服务：SYNC_TOKEN=你的令牌 agy-lens sync-hub --dir ./sync-data --port 4329 --token-env SYNC_TOKEN。',
              '公网使用建议套一层 Caddy/Nginx HTTPS 反代，再将服务 URL 与 Bearer Token 填入上方。',
            ],
      },
      'http:worker': {
        doc: 'docs/sync/self-hosted.md',
        steps: isEn
          ? [
              'Deploy a Cloudflare Worker (or custom HTTP blob endpoint) matching the agy-lens HTTP store API.',
              'Enter the HTTPS URL, optional Prefix, Bearer Token, and E2EE passphrase.',
            ]
          : [
              '部署兼容 AGY Lens HTTP Blob API 的 Cloudflare Worker 或自建 HTTPS 端点。',
              '填入服务 URL、可选前缀、Bearer Token 与 E2EE 口令后测试并启用。',
            ],
      },
    };
    return guides[key] || guides[`${type}:${Object.keys(guides).find((k) => k.startsWith(`${type}:`))?.split(':')[1]}`] || {
      doc: 'docs/sync/README.md',
      steps: [],
    };
  }

  function createSyncUi(ctx) {
    const {
      state,
      getLang,
      getJson,
      postJson,
      isReadOnlyMode,
      renderCustomDropdown,
      copyTextWithFallback,
      renderSettings,
      refreshAll,
      onPersistCollapsed,
      fmt: { esc, helpTip, fmtRelTime, fmtTokens, fmtUsd, getAccountDisplayName },
    } = ctx;

    const st = {
      status: null,
      loading: false,
      busyAction: '', // exact action running for inline spinner
      sectionCollapsed: true, // collapsible top-level Sync section so settings stays compact
      sectionMsg: {}, // scoped feedback: { top, machine, store, pair, ssh, export, import, rotate, peers }
      openAccordion: '', // '' | 'store' | 'onboard' | 'transfer' | 'peers'
      guideOpen: false,
      guideCopied: false,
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
      editingProfileId: '',
      draftProfileName: '',
      draftType: 'github',
      draftPreset: 'github',
      draftFields: {},
      draftAutoFillNote: '',
      draftPassphrase: '',
      draftRememberKey: true,
      draftUnlockPass: '',
      draftMachineName: '',
      // Pairing / Transfer / SSH drafts
      pairingExport: null,
      pairingFileObj: null,
      pairingFileName: '',
      pairingPathInput: '',
      pairingWords: ['', '', '', '', '', ''],
      pairingPreview: null,
      sshTarget: '',
      sshAcceptNew: false,
      sshPreview: null,
      importBundleObj: null,
      importFileName: '',
      importPathInput: '',
      importPassphrase: '',
      importPreview: null,
      exportPassphrase: '',
      exportPassVisible: false,
      exportPassCopied: false,
      rotatePassphrase: '',
      recoveryCard: null, // { recoveryKey, syncGroupId, keyEpoch, fileName, cardText, origin }
      recoveryCopied: false,
      resetGroupOpen: false,
      resetGroupConfirm: false,
      resetGroupPassphrase: '',
      lastSavedFile: {}, // { export?: { fileName, filePath }, pair?: { fileName, filePath } }
      headlessSaveAs: {}, // { [scope]: { targetPath, currentPath } }
      devicesModalMsg: null, // { text, tone }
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

    function localizeSyncError(err) {
      const raw = String(err?.message || err || '').trim();
      const stripped = raw.replace(/^\/api\/sync\/[a-z0-9/_-]+:\s*/i, '').trim() || raw;
      if (getLang() === 'en') return stripped;

      // Exhaustive zh-CN error translation covering all sync_*.mjs & server_core.mjs errors
      const rules = [
        // GitHub
        [/Valid GitHub owner and repo are required/i, '请填写有效的 GitHub 仓库所有者 (Owner) 与仓库名。'],
        [/Invalid GitHub branch name/i, 'GitHub 同步分支名格式无效。'],
        [/GitHub Personal Access Token \(PAT\) is required/i, '请填写 GitHub 细粒度访问令牌 (PAT)。'],
        [/GitHub CLI \(gh\) is not installed/i, '本机未安装 GitHub CLI (gh)，请先安装或切换为 PAT 认证模式。'],
        [/GitHub CLI \(gh\) is not logged in/i, '本机 gh CLI 尚未登录，请先在终端执行 gh auth login，或切换为 PAT 认证模式。'],
        [/GitHub gh_cli mode uses machine-local gh auth/i, '当前为本机 gh CLI 免密模式，出于安全限制不能封入跨机配对包；请切换为单仓库 Fine-grained PAT 后再生成配对文件。'],
        [/Failed to create GitHub private repo/i, '通过 gh 创建 GitHub 私有仓库失败，请检查仓库名权限及 gh 登录状态。'],
        [/GitHub token lacks write/i, 'GitHub 令牌缺少写入权限，请确保已授予该私有仓库的 Contents: Read & Write。'],
        [/GitHub authentication failed/i, 'GitHub 认证失败，请检查 PAT 是否正确或已过期。'],
        [/GitHub permission denied/i, 'GitHub 权限不足，请检查令牌是否已授权目标仓库。'],
        [/GitHub resource not found/i, '未找到指定的 GitHub 仓库或分支，请核对 Owner、仓库名与分支名。'],
        [/GitHub rate limit/i, '已触发 GitHub API 速率限制，请稍后重试。'],
        [/GitHub conflict|Object already exists on GitHub/i, 'GitHub 远端写入冲突，请稍后重试。'],
        [/GitHub API error HTTP (\d+)/i, (_, s) => `GitHub 接口请求失败（HTTP ${s}），请检查仓库名、分支与网络。`],
        // S3 / R2
        [/Valid S3 bucket name is required/i, '请填写有效的 S3 / R2 存储桶名称 (Bucket)。'],
        [/S3 Access Key ID and Secret Access Key are required/i, '请填写 S3 / R2 的 Access Key ID 与 Secret Access Key。'],
        [/S3 authentication\/permission failed/i, 'S3 / R2 认证或权限校验失败，请检查密钥与存储桶权限。'],
        [/S3 object\/bucket not found/i, '未找到目标 S3 / R2 存储桶或对象，请检查 Bucket 与 Endpoint。'],
        [/S3 rate limited/i, 'S3 / R2 请求频率受限，请稍后重试。'],
        [/S3 precondition conflict|S3 conditional write failed/i, 'S3 / R2 远端写入冲突，请稍后重试。'],
        [/Malformed S3 ListObjectsV2/i, 'S3 / R2 返回了无效的 XML 响应，请检查 Endpoint 地址是否正确。'],
        [/S3 HTTP (\d+)/i, (_, s) => `S3 / R2 服务请求失败（HTTP ${s}）。`],
        // WebDAV
        [/WebDAV username \+ password/i, '请填写 WebDAV 用户名与应用专用密码。'],
        [/WebDAV authentication\/permission failed/i, 'WebDAV 认证失败，请检查账号与应用专用密码（坚果云需使用第三方应用密码）。'],
        [/WebDAV resource not found/i, 'WebDAV 目录不存在，请检查服务地址（坚果云需包含已有顶层同步目录）。'],
        [/WebDAV rate limited/i, 'WebDAV 请求过于频繁，请稍后重试。'],
        [/exists as a file, not a directory \(MKCOL 405\)/i, 'WebDAV 目标路径已被同名文件占用，无法创建目录，请更换子目录前缀。'],
        [/WebDAV conflict|WebDAV object already exists/i, 'WebDAV 远端写入冲突，请稍后重试。'],
        [/Malformed WebDAV 207/i, 'WebDAV 服务返回了无效响应，请确认地址为标准 WebDAV 端点。'],
        [/WebDAV HTTP (\d+)/i, (_, s) => `WebDAV 服务请求失败（HTTP ${s}）。`],
        // Local sync folder (fs)
        [/Local sync folder path \(rootPath\) is required/i, '请填写本地同步文件夹的绝对路径。'],
        [/Sync folder does not exist:\s*(.+)/i, (_, p) => `同步文件夹不存在，请先创建目录或核对路径：${p}`],
        [/Sync folder path is not a directory:\s*(.+)/i, (_, p) => `该路径不是文件夹：${p}`],
        [/Sync folder is not writable/i, '当前用户对该同步文件夹没有写入权限。'],
        [/Refusing to follow symlink\/junction/i, '安全限制：不支持指向符号链接或目录联接（symlink/junction）。'],
        [/Target path escapes configured sync folder root/i, '安全限制：目标路径超出同步文件夹根目录。'],
        [/Path segment is a file, not a directory/i, '同步目录中存在与子目录同名的文件，请更换子目录前缀。'],
        [/Failed (?:exclusive create|atomic write)/i, '写入同步文件夹失败，请检查磁盘空间与目录权限。'],
        // HTTP Hub
        [/HTTP sync store authentication failed/i, 'HTTP Hub 认证失败，请检查 Bearer Token 是否正确。'],
        [/HTTP sync object not found/i, 'HTTP Hub 未找到目标对象。'],
        [/HTTP sync rate limited/i, 'HTTP Hub 请求频率受限，请稍后重试。'],
        [/HTTP sync conflict|HTTP sync precondition failed|If-Match/i, 'HTTP Hub 远端写入冲突，请稍后重试。'],
        [/Malformed HTTP sync list response/i, 'HTTP Hub 返回了无效响应，请确认服务地址正确。'],
        [/HTTP sync error (\d+)/i, (_, s) => `HTTP Hub 服务请求失败（HTTP ${s}）。`],
        // URL / Network / Key / Size
        [/Invalid remote URL/i, '远端服务地址 URL 格式无效，请填写完整的 https:// 地址。'],
        [/Embedded credentials in URL are not allowed/i, '安全限制：不允许在 URL 中嵌入用户名或密码，请填在下方凭据输入框中。'],
        [/must use HTTPS|HTTPS is required|Plain HTTP is only allowed/i, '安全限制：远端地址必须使用 HTTPS（仅本机回环地址允许 HTTP）。'],
        [/Redirect.*blocked|Redirects are not allowed/i, '安全限制：远端地址发生跨站重定向已被拦截，请填写最终直连地址。'],
        [/Network request failed|fetch failed|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|timed out/i, '网络连接失败或超时，请检查网络、代理设置与远端地址。'],
        [/Invalid sync object key|Unsafe sync object key|Invalid prefix/i, '子目录前缀格式无效（仅支持英文字母、数字、点、下划线、连字符和斜杠）。'],
        [/exceeds .* byte|exceeds 5 MiB|exceeds 16 MiB|BLOB_TOO_LARGE/i, '同步数据体积超过单对象安全上限。'],
        [/Unsupported sync store type/i, '不支持的远端存储类型。'],
        // Crypto / Passphrase / Pairing / Offline Bundle
        [/encrypted \.agylens export/i, '导出加密包（.agylens）需要填写至少 8 位加密口令。'],
        [/Passphrase must be at least 8 characters|E2EE sync passphrase must be at least 8 characters|New passphrase must be at least 8 characters/i, '端到端加密口令至少需要 8 位字符。'],
        [/Passphrase is required to join existing sync group/i, '接入已有同步组必须填写对应的端到端加密口令。'],
        [/Passphrase is required to decrypt this \.agylens bundle/i, '该 .agylens 备份包已加密，请输入解密口令。'],
        [/Sync is not configured with a passphrase yet/i, '尚未配置同步加密口令，请先在「远端存储配置」中设置。'],
        [/passphrase is required/i, '请输入端到端加密口令（至少 8 位）。'],
        [/Incorrect sync passphrase|HMAC mismatch|Sync blob authentication failed/i, '同步口令不正确（或与远端 keyEpoch 不一致），请核对后重试；若已遗忘，可使用紧急恢复密钥或重置云端同步组。'],
        [/Please enter a regular passphrase \(not a recovery key\)/i, '新建同步组、轮换或重置时请填写常规口令（至少 8 位），不要粘贴恢复密钥。'],
        [/Recovery key belongs to a different sync group/i, '该恢复密钥属于其他同步组，与当前远端不匹配。'],
        [/Recovery key is for an older or different key epoch/i, '该恢复密钥对应旧代次密钥（keyEpoch），请使用轮换后的最新恢复密钥。'],
        [/Recovery key does not match this sync group salt/i, '该恢复密钥与当前同步组盐值不匹配。'],
        [/Recovery key checksum verification failed/i, '恢复密钥校验失败，请检查是否漏字或拼写错误。'],
        [/Invalid recovery key|Recovery key is truncated|Recovery key payload truncated|Invalid character in recovery key|Unsupported recovery key/i, '恢复密钥格式无效（应以 AGYRK-1- 开头），请检查后重试。'],
        [/Target remote sync group or HMAC verification failed/i, '目标远端的同步组或加密校验不匹配，已拒绝自动跟随迁移。'],
        [/No pending migration notice to follow/i, '当前没有待处理的远端迁移提示。'],
        [/Migration notice destination binding mismatch/i, '远端迁移通告的目标地址校验不一致，已拒绝切换。'],
        [/Imported remote URL host .* is not publicly routable|Imported remote URL must use https/i, '远端配置包含非 HTTPS 或内网/本机地址，出于 SSRF 安全策略已拦截。'],
        [/Confirmation is required to reset the remote sync group/i, '请先勾选确认选项，再执行云端同步组重置。'],
        [/Pairing profile has expired/i, '该配对文件已超过 15 分钟有效期，请重新生成。'],
        [/Pairing code is required|Pairing code must contain at least 4 words/i, '请填写完整的 6 词配对码。'],
        [/Failed to decrypt pairing profile/i, '配对文件解密失败（配对码不正确或文件已损坏）。'],
        [/Invalid pairing profile|Malformed pairing profile/i, '配对文件格式无效或已损坏。'],
        [/Pairing profile group\/epoch does not match|Failed to verify group key/i, '配对文件的同步组或密钥版本与远端不一致，请重新生成配对文件。'],
        [/Failed to decrypt offline bundle/i, '离线备份包解密失败（口令错误或文件损坏）。'],
        [/Invalid offline bundle|Unrecognized offline bundle|Malformed encrypted offline bundle/i, '无法识别的离线备份文件格式。'],
        [/Unsupported or corrupted remote meta\.json/i, '远端同步组元数据（meta.json）已损坏或版本不兼容。'],
        [/Remote store has not been initialized yet/i, '远端存储尚未初始化（缺少 meta.json）。'],
        // Engine / Profiles / Peers / SSH / Export save
        [/not configured or enabled/i, '多设备云端同步尚未配置或未启用，请先在「远端存储配置」中配置并开启。'],
        [/Sync key is locked/i, '同步密钥尚未解锁，请先在上方输入口令解锁。'],
        [/Storage backend configuration is required|Sync store is not configured/i, '请先填写完整的远端存储配置。'],
        [/Cannot delete the currently active remote/i, '当前正在启用的远端无法删除，请先关闭同步或切换到其他远端。'],
        [/Saved remote profile not found/i, '未找到对应的已保存远端配置。'],
        [/Configure and enable a sync backend before generating a pairing profile/i, '请先启用云端同步，再生成限时配对文件。'],
        [/Unlock sync passphrase first/i, '请先解锁同步口令，再执行此操作。'],
        [/Another AGY Lens process is currently publishing|Could not acquire sync writer lock/i, '另一个 AGY Lens 进程正在执行同步写入，请稍后重试。'],
        [/keyEpoch.*changed|epoch.*mismatch/i, '远端同步组口令已轮换（keyEpoch 变更），请使用最新口令重新解锁或配置。'],
        [/Invalid SSH target/i, 'SSH 目标主机格式无效（请填写 ~/.ssh/config 主机别名或 user@host）。'],
        [/SSH bootstrap timed out/i, 'SSH 拉取超时，请检查网络连通性及远端 SSH 服务。'],
        [/Failed to spawn ssh/i, '无法启动本机 ssh 命令，请确认系统已安装 OpenSSH 客户端。'],
        [/SSH bootstrap failed/i, 'SSH 拉取失败，请检查主机别名、SSH 密钥认证及远端是否已安装 agy-lens。'],
        [/SSH remote output/i, '远端未返回有效的 AGY Lens 同步快照，请确认远端已升级到最新版。'],
        [/Invalid export filename|Invalid export path|Export content must be/i, '导出文件名或内容无效。'],
        [/File path is required/i, '请输入本地文件路径。'],
        [/Pairing file must end with/i, '配对文件路径必须以 .agylens-profile 或 .json 结尾。'],
        [/Backup file must end with/i, '备份文件路径必须以 .agylens 或 .json 结尾。'],
        [/File not found:\s*(.+)/i, (_, p) => `未找到指定文件：${p}`],
        [/Path is not a regular file/i, '指定路径不是普通文件（可能是文件夹）。'],
        [/Selected file is not valid JSON|Selected file is not a valid AGY Lens sync file/i, '所选文件不是有效的 JSON / AGY Lens 同步文件。'],
        [/Cannot overwrite authoritative cloud manifest/i, '无法用同代次离线包覆盖已有云端同步记录（已安全跳过）。'],
        [/Rejected rollback generation|Rejected stale or invalid portable snapshot/i, '已拒绝旧版快照（防止数据回滚）。'],
        [/Invalid peer machineId|Unknown peer action/i, '对端设备 ID 或操作类型无效。'],
        [/read-only mode/i, '当前为只读模式，无法执行同步写入操作。'],
        [/Object already exists/i, '远端对象已存在（并发写入冲突），请重试。'],
        [/Not found/i, '未找到指定的远端同步对象。'],
      ];

      for (const [re, out] of rules) {
        const m = stripped.match(re);
        if (m) {
          return typeof out === 'function' ? out(...m) : out;
        }
      }
      return stripped;
    }

    function setSectionMsg(scope, text, tone = 'ok') {
      if (!text) {
        delete st.sectionMsg[scope];
      } else {
        st.sectionMsg[scope] = { text: String(text), tone };
      }
    }

    function renderSectionMsg(scope) {
      const m = st.sectionMsg[scope];
      const saved = st.lastSavedFile[scope];
      const hl = st.headlessSaveAs[scope];
      const msgHtml =
        m && m.text ? `<div class="sync-msg ${esc(m.tone || 'ok')}">${esc(m.text)}</div>` : '';
      const savedHtml =
        saved && saved.filePath
          ? `<div class="sync-saved-bar">
               <span class="mono truncate" title="${esc(saved.filePath)}">${esc(saved.filePath)}</span>
               <div class="sync-saved-ops">
                 <button type="button" class="btn-xs" data-sync-action="open-export-dir" data-file="${esc(saved.fileName || '')}" data-scope="${esc(scope)}">${esc(L('openFolderBtn'))}</button>
                 <button type="button" class="btn-xs" data-sync-action="copy-export-path" data-scope="${esc(scope)}">${esc(L('copyPathBtn'))}</button>
                 <button type="button" class="btn-xs" data-sync-action="save-export-as" data-scope="${esc(scope)}">${esc(L('saveAsBtn'))}</button>
               </div>
             </div>`
          : '';
      const headlessHtml = hl
        ? `<div class="sync-save-path-box">
             <div class="muted-note" style="font-size:10.5px;line-height:1.45">${esc(L('saveAsPathPrompt'))}</div>
             <div class="sync-save-path-row">
               <input type="text" class="mono" data-sync-save-path-input="${esc(scope)}" value="${esc(hl.targetPath || '')}" placeholder="${esc(L('saveAsPathPlaceholder'))}">
               <button type="button" class="btn-xs primary sync-btn-inline" data-sync-action="save-export-path-confirm" data-scope="${esc(scope)}">${esc(L('saveAsPathBtn'))}</button>
             </div>
             <div style="display:flex;gap:6px;flex-wrap:wrap">
               <button type="button" class="btn-xs" data-sync-action="save-export-copy-content" data-scope="${esc(scope)}">${esc(L('saveAsCopyContentBtn'))}</button>
               <button type="button" class="btn-xs" data-sync-action="save-export-browser" data-scope="${esc(scope)}">${esc(L('saveAsBrowserBtn'))}</button>
               <button type="button" class="btn-xs" data-sync-action="save-export-path-cancel" data-scope="${esc(scope)}">${esc(L('saveAsCancelBtn'))}</button>
             </div>
           </div>`
        : '';
      return `${msgHtml}${savedHtml}${headlessHtml}`;
    }

    function tipBadge(tipText, { inlineSpan = false } = {}) {
      if (!tipText) return '';
      if (inlineSpan) {
        return `<span class="help-tip" data-tip="${esc(tipText)}" data-sync-stop="1" role="note" aria-label="?">?</span>`;
      }
      return typeof helpTip === 'function'
        ? helpTip(tipText)
        : `<button type="button" class="help-tip" data-tip="${esc(tipText)}" data-stop-card aria-label="?">?</button>`;
    }

    function btnContent(actionKey, idleText, busyText) {
      if (st.busyAction === actionKey) {
        return `${SPINNER_HTML}<span>${esc(busyText || idleText)}</span>`;
      }
      return esc(idleText);
    }

    function isAnyBusy() {
      return Boolean(st.busyAction);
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
        const activeProf = (data.profiles || []).find((p) => p.isActive);
        if (activeProf) {
          st.editingProfileId = activeProf.id;
          st.draftProfileName = activeProf.name || '';
        }
      } else if (!store && Object.keys(st.draftFields).length === 0) {
        applyPreset('github', 'github');
      }
    }

    async function fetchSyncStatus({ silent = true } = {}) {
      if (st.loading) return st.status;
      st.loading = true;
      try {
        const data = await getJson('/api/sync/status');
        st.status = data;
        if (
          st.recoveryCard &&
          (String(data?.config?.syncGroupId || '') !== String(st.recoveryCard.syncGroupId || '') ||
            Number(data?.config?.keyEpoch || 0) !== Number(st.recoveryCard.keyEpoch || 0))
        ) {
          st.recoveryCard = null;
          st.recoveryCopied = false;
        }
        initDraftFromStatus(data);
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
        renderMainMigrationBanner();
        if (!silent && state.settingsOpen) renderSettings();
        return data;
      } catch {
        return null;
      } finally {
        st.loading = false;
      }
    }

    async function setAutoSyncMinutes(minutes) {
      if (isReadOnlyMode()) return;
      try {
        setSectionMsg('auto-sync', '');
        await postJson('/api/sync/config', {
          enabled: Boolean(st.status?.config?.enabled),
          autoSyncMinutes: Number(minutes || 0),
        });
        setSectionMsg('auto-sync', L('msgAutoSyncSaved'), 'ok');
        await fetchSyncStatus({ silent: false });
      } catch (err) {
        setSectionMsg('auto-sync', localizeSyncError(err), 'err');
        if (state.settingsOpen) renderSettings();
      }
    }

    function getActivePeers() {
      return (st.status?.peers || []).filter((p) => !p.ignored);
    }

    function getPriorityWarning() {
      const meta = st.status?.syncMeta || state.quotaData?.syncMeta || state.analytics?.syncMeta;
      const warnings = [];
      if (meta?.forkedPeers?.length > 0) {
        warnings.push({ tone: 'error', icon: '✕', text: L('forkBanner', { n: meta.forkedPeers.length }) });
      }
      if (st.status?.needsUnlock) {
        warnings.push({ tone: 'warn', icon: '▲', text: L('needsUnlock') });
      }
      if (meta?.stalePeers?.length > 0) {
        warnings.push({ tone: 'warn', icon: '▲', text: L('staleBanner', { n: meta.stalePeers.length }) });
      }
      return { primary: warnings[0] || null, extraCount: Math.max(0, warnings.length - 1) };
    }

    function getPeerUploadTs(peer) {
      return Number(peer?.lastGeneratedAt || 0) || Number(peer?.lastContactAt || 0);
    }

    function fmtSyncRel(ts) {
      const n = Number(ts || 0);
      return n > 0 ? fmtRelTime(n) : L('never');
    }

    function freshnessGlyph(peer) {
      if (peer.forkDetected || peer.lastError) {
        return { ch: '✕', cls: 'err', label: peer.forkDetected ? L('forkTag') : 'Error' };
      }
      if (peer.stale) {
        return { ch: '▲', cls: 'warn', label: 'Stale (>2h)' };
      }
      return { ch: '●', cls: 'ok', label: 'Fresh' };
    }

    function renderMainMigrationBanner() {
      const el = document.getElementById('sync-migration-banner');
      if (!el) return;
      const notice = st.status?.pendingMigrationNotice;
      if (!notice) {
        el.classList.add('hidden');
        el.innerHTML = '';
        return;
      }
      const ro = isReadOnlyMode();
      el.classList.remove('hidden');
      el.innerHTML = `
        <div class="sync-migration-banner-main">
          <strong>▲ ${esc(L('migBannerTitle', { name: notice.toName || notice.toBinding }))}</strong>
          <span class="muted-note mono truncate" style="font-size:10px" title="${esc(notice.toBinding)}">${esc(notice.toBinding)}</span>
        </div>
        <div class="sync-migration-banner-ops">
          <button type="button" class="btn-xs primary sync-btn-inline" data-sync-action="follow-migration" data-notice-id="${esc(notice.noticeId || '')}" ${ro || isAnyBusy() ? 'disabled' : ''}>${btnContent('follow-migration', L('migBannerFollowBtn'), L('migBannerFollowingBtn'))}</button>
          <button type="button" class="btn-xs" data-sync-action="dismiss-migration" ${ro || isAnyBusy() ? 'disabled' : ''}>${esc(L('migBannerDismissBtn'))}</button>
        </div>
      `;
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
      const accBar = document.getElementById('account-bar');
      if (accBar) accBar.classList.remove('hidden');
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
      const canCloudSync = Boolean(st.status?.config?.enabled) && !st.status?.needsUnlock;
      const syncDisabledTitle = ro ? L('readOnlyHint') : !canCloudSync ? L('needEnableHint') : '';
      const localName = st.status?.identity?.displayName || L('scopeLocal');
      const cfgSync = st.status?.config || {};
      const localPushTs = Number(cfgSync.lastPushAt || 0);
      const localPullTs = Number(cfgSync.lastPullAt || 0);
      const localSub = localPullTs
        ? `${L('lastPullShort')} ${fmtRelTime(localPullTs)}`
        : localPushTs
          ? `${L('lastPushShort')} ${fmtRelTime(localPushTs)}`
          : '';
      const localTip = L('localPushPullTip', { push: fmtSyncRel(localPushTs), pull: fmtSyncRel(localPullTs) });
      const rows = [
        `<button type="button" class="ds-menu-item ${scope === 'local_only' ? 'active' : ''}" data-sync-scope="local_only" title="${esc(localTip)}">
           <span class="ds-menu-main"><span class="ds-dot ok" aria-hidden="true">●</span><span class="truncate">${esc(L('scopeLocal'))} · ${esc(localName)}</span></span>
           ${localSub ? `<span class="ds-menu-sub">${esc(localSub)}</span>` : ''}
         </button>`,
        `<button type="button" class="ds-menu-item ${scope === 'all_devices' ? 'active' : ''}" data-sync-scope="all_devices">
           <span class="ds-menu-main"><span class="ds-dot accent" aria-hidden="true">◉</span><span class="truncate">${esc(L('scopeAll'))} (${peers.length + 1})</span></span>
         </button>`,
        `<div class="ds-menu-sep">${esc(L('singleDevicesHdr'))}</div>`,
        ...peers.map((p) => {
          const g = freshnessGlyph(p);
          const upTs = getPeerUploadTs(p);
          const age = upTs ? `${L('lastPushShort')} ${fmtRelTime(upTs)}` : L('never');
          const tip = L('peerUploadPullTip', { push: fmtSyncRel(upTs), pull: fmtSyncRel(p.lastContactAt) });
          const pScope = `peer:${p.machineId}`;
          return `<button type="button" class="ds-menu-item ${scope === pScope ? 'active' : ''}" data-sync-scope="${esc(pScope)}" title="${esc(tip)}">
            <span class="ds-menu-main">
              <span class="ds-dot ${g.cls}" aria-label="${esc(g.label)}">${g.ch}</span>
              <span class="truncate">${esc(p.displayName)}</span>
            </span>
            <span class="ds-menu-sub">${esc(p.platform || '?')} · ${esc(age)}</span>
          </button>`;
        }),
        `<div class="ds-menu-divider"></div>`,
        ...(st.status?.pendingMigrationNotice
          ? [
              `<button type="button" class="ds-menu-item" data-sync-action="follow-migration" data-notice-id="${esc(st.status.pendingMigrationNotice.noticeId || '')}" ${ro || isAnyBusy() ? 'disabled' : ''}>
                 <span class="ds-menu-main"><span class="ds-dot warn" aria-hidden="true">▲</span><span class="truncate">${esc(L('migBannerFollowBtn'))} → ${esc(st.status.pendingMigrationNotice.toName || '')}</span></span>
               </button>`,
            ]
          : []),
        `<button type="button" class="ds-menu-item" data-sync-action="open-devices-modal">
           <span class="ds-menu-main"><span class="ds-dot muted" aria-hidden="true">◫</span><span class="truncate">${esc(L('compareAllLink'))}</span></span>
         </button>`,
        `<button type="button" class="ds-menu-item" data-sync-action="quick-sync-now" ${ro || isAnyBusy() || !canCloudSync ? 'disabled' : ''} title="${esc(syncDisabledTitle)}">
           <span class="ds-menu-main">${btnContent('quick-sync-now', `↻ ${L('syncNow')}`, L('syncing'))}</span>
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
      const maxDeviceUsd = Math.max(
        0.0001,
        ...devices.map((x) => Number(x.kpi?.costUsd || 0))
      );
      const cardsHtml = st.devicesLoading
        ? `<div class="muted-note" style="padding:16px;text-align:center">${esc(L('loadingText'))}</div>`
        : devices.length === 0
          ? `<div class="muted-note" style="padding:16px;text-align:center">${esc(L('noPeersYet'))}</div>`
          : devices
              .map((d) => {
                const g = d.isLocal ? { ch: '●', cls: 'ok', label: L('localBadge') } : freshnessGlyph(d);
                const peerUpTs = getPeerUploadTs(d);
                const localPushTs = Number(d.lastPushAt ?? st.devicesData?.lastPushAt ?? st.status?.config?.lastPushAt ?? 0);
                const localPullTs = Number(d.lastPullAt ?? st.devicesData?.lastPullAt ?? st.status?.config?.lastPullAt ?? 0);
                const age = d.isLocal
                  ? localPushTs || localPullTs
                    ? `${L('lastPushShort')} ${fmtSyncRel(localPushTs)} · ${L('lastPullShort')} ${fmtSyncRel(localPullTs)}`
                    : L('localBadge')
                  : peerUpTs
                    ? `${L('lastPushShort')} ${fmtRelTime(peerUpTs)}`
                    : L('never');
                const ageTip = d.isLocal
                  ? L('localPushPullTip', { push: fmtSyncRel(localPushTs), pull: fmtSyncRel(localPullTs) })
                  : L('peerUploadPullTip', { push: fmtSyncRel(peerUpTs), pull: fmtSyncRel(d.lastContactAt) });
                const ageStyle =
                  !d.isLocal && d.stale && !d.ignored ? 'font-size:10.5px;color:var(--amber, #d97706)' : 'font-size:10.5px';
                const k = d.kpi || {};
                const totUsd = Number(k.costUsd || 0);
                const relSharePct = totUsd > 0 ? Math.max(4, Math.round((totUsd / maxDeviceUsd) * 100)) : 0;
                const gemPct = totUsd > 0 ? Math.round((Number(k.geminiUsd || 0) / totUsd) * 100) : 0;
                const tpPct = totUsd > 0 ? Math.max(0, 100 - gemPct) : 0;
                const gemBarPct = Number(((relSharePct * gemPct) / 100).toFixed(1));
                const tpBarPct = Number(((relSharePct * tpPct) / 100).toFixed(1));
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
                      <span class="muted-note num" style="${ageStyle}" title="${esc(ageTip)}">${esc(age)}</span>
                    </div>
                    <div class="sync-dev-kpis num">
                      <span>${esc(L('turnsUnit', { n: Number(k.turns || 0) }))}</span>
                      <span>·</span>
                      <span>${esc(fmtTokens(k.totalTokens || 0))}</span>
                      <span>·</span>
                      <strong>${esc(fmtUsd(totUsd))}</strong>
                      ${totUsd > 0 ? `<span class="muted-note" style="margin-left:auto;font-size:10px">Gemini ${gemPct}% · 3P ${tpPct}%</span>` : ''}
                    </div>
                    <div class="sync-pool-bar" title="Gemini ${gemPct}% / 3P ${tpPct}%">
                      <span class="sync-pool-gem" style="width:${gemBarPct}%"></span>
                      <span class="sync-pool-3p" style="width:${tpBarPct}%"></span>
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

      const canCloudSync = Boolean(st.status?.config?.enabled) && !st.status?.needsUnlock;
      const syncDisabledTitle = ro ? L('readOnlyHint') : !canCloudSync ? L('needEnableHint') : '';
      dlg.innerHTML = `
        <div class="sync-modal-head">
          <div class="sync-modal-title-row">
            <h3 id="devices-modal-title">${esc(L('devicesModalTitle'))} (${devices.length})</h3>
            <div style="display:flex;gap:6px;align-items:center">
              <button type="button" class="btn-xs sync-btn-inline" data-sync-action="quick-sync-now" data-origin="modal" ${ro || isAnyBusy() || !canCloudSync ? 'disabled' : ''} title="${esc(syncDisabledTitle)}">${btnContent('quick-sync-now', `↻ ${L('syncNow')}`, L('syncing'))}</button>
              <button type="button" class="icon-btn" data-sync-action="close-devices-modal" aria-label="Close">×</button>
            </div>
          </div>
          ${st.devicesModalMsg ? `<div class="sync-msg ${esc(st.devicesModalMsg.tone || 'ok')}">${esc(st.devicesModalMsg.text)}</div>` : ''}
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
        <div class="sync-modal-foot muted-note">${esc(L('privacyNoLabel'))}：${esc(L('privacyNoDesc'))}</div>
      `;
    }

    function presetDefaultLabel(type, preset) {
      const map = {
        gdrive: L('presetGdrive'),
        onedrive: L('presetOnedrive'),
        icloud: L('presetIcloud'),
        dropbox: L('presetDropbox'),
        custom: L('presetCustom'),
        github: L('presetGithub'),
        r2: L('presetR2'),
        aws: L('presetAws'),
        b2: L('presetB2'),
        generic: type === 's3' ? L('presetGenericS3') : L('presetGenericDav'),
        jianguoyun: L('presetJianguoyun'),
        infinicloud: L('presetInfinicloud'),
        nextcloud: L('presetNextcloud'),
        hub: L('presetHub'),
        worker: L('presetWorker'),
      };
      return map[preset] || type.toUpperCase();
    }

    function applyPreset(type, preset) {
      st.draftType = type;
      st.draftPreset = preset;
      st.guideCopied = false;
      const cur = { ...(st.draftFields || {}), type, preset };
      const ld = st.status?.localDefaults || {};
      st.draftAutoFillNote = '';
      if (!st.editingProfileId) {
        st.draftProfileName = presetDefaultLabel(type, preset);
      }
      if (type === 'fs') {
        const autoPath = ld.fs?.[preset] || '';
        if (autoPath && (!cur.rootPath || cur._autoRootPath)) {
          cur.rootPath = autoPath;
          cur._autoRootPath = true;
          st.draftAutoFillNote = L('autoDetectedHint', { detail: presetDefaultLabel(type, preset) });
        }
      } else if (type === 'webdav') {
        if (preset === 'jianguoyun') {
          cur.url = 'https://dav.jianguoyun.com/dav/我的坚果云/';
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
        cur.branch = cur.branch || ld.github?.branch || 'agy-lens-sync';
        cur.repo = cur.repo || ld.github?.repo || 'agy-lens-sync';
        if (!cur.owner && ld.github?.owner) {
          cur.owner = ld.github.owner;
          st.draftAutoFillNote = L('autoDetectedHint', {
            detail: `${ld.github.source || 'git'}: ${ld.github.owner}`,
          });
        }
      } else if (type === 'http') {
        cur.url = cur.url || 'http://127.0.0.1:4329';
      }
      st.draftFields = cur;
    }

    function renderField(labelKey, tipKey, inputHtml) {
      return `
        <div class="sync-field">
          <label class="sync-label-row">
            <span>${esc(L(labelKey))}</span>
            ${tipKey ? tipBadge(L(tipKey)) : ''}
          </label>
          ${inputHtml}
        </div>
      `;
    }

    function renderFilePicker({ kind, fileName, pathInput, accept, placeholder, ro }) {
      const id = `sync-file-${kind}`;
      const pathInpKey = kind === 'pairing' ? 'pairingPathInput' : 'importPathInput';
      const hasAny = Boolean(fileName || (pathInput && pathInput.trim()));
      return `
        <div class="sync-file-dual ${ro ? 'is-disabled' : ''}">
          <div class="sync-file-picker">
            <input id="${id}" type="file" class="sync-file-native" accept="${esc(accept)}" data-sync-file="${esc(kind)}" ${ro ? 'disabled' : ''}>
            <label for="${id}" class="btn-xs sync-file-btn">${SVG_UPLOAD}<span>${esc(L('chooseFileBtn'))}</span></label>
            <span class="sync-file-name truncate ${fileName ? 'has-file' : ''}" title="${esc(fileName || L('noFileChosen'))}">${esc(fileName || L('noFileChosen'))}</span>
            ${hasAny && !ro ? `<button type="button" class="btn-link sync-file-clear" data-sync-action="clear-file" data-kind="${esc(kind)}">${esc(L('clearFileBtn'))}</button>` : ''}
          </div>
          <div class="sync-inline-row sync-file-path-row">
            <input type="text" class="mono" data-sync-input="${pathInpKey}" data-sync-path-kind="${esc(kind)}" value="${esc(pathInput || '')}" placeholder="${esc(placeholder || '')}" ${ro ? 'disabled' : ''}>
            <button type="button" class="btn-xs sync-btn-inline" data-sync-action="load-file-path" data-kind="${esc(kind)}" ${ro || isAnyBusy() || !(pathInput || '').trim() ? 'disabled' : ''}>${btnContent(`load-file-path:${kind}`, L('loadPathBtn'), L('loadingPathBtn'))}</button>
          </div>
        </div>
      `;
    }

    function formatImportSummary(res) {
      if (!res) return '';
      const name = res.displayName || res.machineId || '?';
      if (res.skipped && res.reason === 'self') {
        return L('previewSelfSkipped', { name });
      }
      if (res.skipped && res.upToDate) {
        return L('previewUpToDate', { name, seq: res.seq ?? '-' });
      }
      if (res.skipped && res.rollbackRejected) {
        return L('previewRollbackSkipped', { name, reason: localizeSyncError(res.reason || '') });
      }
      return L('previewSummary', {
        name,
        acc: res.accountsAdded || 0,
        anc: res.anchorsAdded || 0,
        rol: res.rollupsWritten || 0,
      });
    }

    function renderStoreForm(ro) {
      const type = st.draftType || 'webdav';
      const f = st.draftFields || {};
      const profiles = st.status?.profiles || [];
      const editingProf = st.editingProfileId ? profiles.find((p) => p.id === st.editingProfileId) : null;
      const hasCreds = editingProf ? Boolean(editingProf.hasCredentials) : Boolean(st.status?.hasCredentials);
      const hasPass = Boolean(st.status?.hasPassphrase);
      const activeProfId = st.status?.config?.activeProfileId || '';
      const syncEnabled = Boolean(st.status?.config?.enabled);

      const presetMap = {
        fs: [
          ['gdrive', L('presetGdrive')],
          ['onedrive', L('presetOnedrive')],
          ['icloud', L('presetIcloud')],
          ['dropbox', L('presetDropbox')],
          ['custom', L('presetCustom')],
        ],
        github: [['github', L('presetGithub')]],
        s3: [
          ['r2', L('presetR2')],
          ['aws', L('presetAws')],
          ['b2', L('presetB2')],
          ['generic', L('presetGenericS3')],
        ],
        webdav: [
          ['jianguoyun', L('presetJianguoyun')],
          ['infinicloud', L('presetInfinicloud')],
          ['nextcloud', L('presetNextcloud')],
          ['generic', L('presetGenericDav')],
        ],
        http: [
          ['hub', L('presetHub')],
          ['worker', L('presetWorker')],
        ],
      };

      let fieldsHtml = '';
      if (type === 'fs') {
        fieldsHtml = [
          renderField(
            'fldRootPath',
            'fldRootPathTip',
            `<input type="text" data-sync-field="rootPath" value="${esc(f.rootPath || '')}" placeholder="D:\\Files\\GoogleDrive\\agy-lens" ${ro ? 'disabled' : ''}>`
          ),
          renderField(
            'fldPrefix',
            'fldPrefixTip',
            `<input type="text" data-sync-field="prefix" value="${esc(f.prefix || '')}" placeholder="agy-lens" ${ro ? 'disabled' : ''}>`
          ),
        ].join('');
      } else if (type === 'github') {
        const ghAuthMode = f.authMode === 'gh_cli' ? 'gh_cli' : 'pat';
        const ghInfo = st.status?.localDefaults?.github || {};
        fieldsHtml = [
          `<div class="sync-field">
             <label class="sync-label-row">
               <span>${esc(L('ghAuthModeLabel'))}</span>
               ${tipBadge(L('ghAuthModeTip'))}
             </label>
             <div class="seg sync-seg-full">
               <button type="button" class="seg-btn ${ghAuthMode === 'pat' ? 'active' : ''}" data-sync-action="set-gh-auth-mode" data-mode="pat" ${ro ? 'disabled' : ''}>${esc(L('ghAuthPat'))}</button>
               <button type="button" class="seg-btn ${ghAuthMode === 'gh_cli' ? 'active' : ''}" data-sync-action="set-gh-auth-mode" data-mode="gh_cli" ${ro ? 'disabled' : ''}>${esc(L('ghAuthCli'))}</button>
             </div>
           </div>`,
          renderField(
            'fldOwner',
            'fldOwnerTip',
            `<input type="text" data-sync-field="owner" value="${esc(f.owner || '')}" placeholder="username" ${ro ? 'disabled' : ''}>`
          ),
          renderField(
            'fldRepo',
            'fldRepoTip',
            `<div class="sync-inline-row">
               <input type="text" data-sync-field="repo" value="${esc(f.repo || '')}" placeholder="agy-lens-sync" ${ro ? 'disabled' : ''}>
               ${
                 ghInfo.ghLoggedIn
                   ? `<button type="button" class="btn-xs sync-btn-inline" data-sync-action="gh-create-repo" ${ro || isAnyBusy() ? 'disabled' : ''}>${btnContent('gh-create-repo', L('ghCreateRepoBtn'), L('ghCreatingRepoBtn'))}</button>`
                   : ''
               }
             </div>`
          ),
          renderField(
            'fldBranch',
            'fldBranchTip',
            `<input type="text" data-sync-field="branch" value="${esc(f.branch || 'agy-lens-sync')}" placeholder="agy-lens-sync" ${ro ? 'disabled' : ''}>`
          ),
          renderField(
            'fldPrefix',
            'fldPrefixTip',
            `<input type="text" data-sync-field="prefix" value="${esc(f.prefix || '')}" placeholder="sync" ${ro ? 'disabled' : ''}>`
          ),
          ghAuthMode === 'gh_cli'
            ? `<div class="muted-note" style="font-size:10.5px;line-height:1.45">${esc(
                ghInfo.ghLoggedIn
                  ? L('ghCliReadyNote', { owner: ghInfo.owner || f.owner || 'gh' })
                  : L('ghCliNotReadyNote')
              )}</div>`
            : renderField(
                'fldPat',
                'fldPatTip',
                `<input type="password" data-sync-auth="token" placeholder="${esc(hasCreds ? L('credsSavedPlaceholder') : 'github_pat_...')}" ${ro ? 'disabled' : ''}>`
              ),
        ].join('');
      } else if (type === 's3') {
        fieldsHtml = [
          renderField(
            'fldEndpoint',
            'fldEndpointTip',
            `<input type="text" data-sync-field="endpoint" value="${esc(f.endpoint || '')}" placeholder="https://<account-id>.r2.cloudflarestorage.com" ${ro ? 'disabled' : ''}>`
          ),
          renderField(
            'fldBucket',
            'fldBucketTip',
            `<input type="text" data-sync-field="bucket" value="${esc(f.bucket || '')}" placeholder="agy-lens" ${ro ? 'disabled' : ''}>`
          ),
          renderField(
            'fldRegion',
            'fldRegionTip',
            `<input type="text" data-sync-field="region" value="${esc(f.region || 'auto')}" placeholder="auto" ${ro ? 'disabled' : ''}>`
          ),
          renderField(
            'fldPrefix',
            'fldPrefixTip',
            `<input type="text" data-sync-field="prefix" value="${esc(f.prefix || '')}" placeholder="sync" ${ro ? 'disabled' : ''}>`
          ),
          renderField(
            'fldAccessKey',
            'fldAccessKeyTip',
            `<input type="password" data-sync-auth="accessKeyId" placeholder="${esc(hasCreds ? L('credsSavedPlaceholder') : '')}" ${ro ? 'disabled' : ''}>`
          ),
          renderField(
            'fldSecretKey',
            'fldSecretKeyTip',
            `<input type="password" data-sync-auth="secretAccessKey" placeholder="${esc(hasCreds ? L('credsSavedPlaceholder') : '')}" ${ro ? 'disabled' : ''}>`
          ),
        ].join('');
      } else if (type === 'webdav') {
        fieldsHtml = [
          renderField(
            'fldDavUrl',
            'fldDavUrlTip',
            `<input type="text" data-sync-field="url" value="${esc(f.url || '')}" placeholder="https://dav.jianguoyun.com/dav/我的坚果云/" ${ro ? 'disabled' : ''}>`
          ),
          renderField(
            'fldPrefix',
            'fldPrefixTip',
            `<input type="text" data-sync-field="prefix" value="${esc(f.prefix || 'agy-lens')}" placeholder="agy-lens" ${ro ? 'disabled' : ''}>`
          ),
          renderField(
            'fldDavUser',
            'fldDavUserTip',
            `<input type="text" data-sync-auth="username" placeholder="${esc(hasCreds ? L('credsSavedPlaceholder') : 'user@example.com')}" ${ro ? 'disabled' : ''}>`
          ),
          renderField(
            'fldDavPass',
            'fldDavPassTip',
            `<input type="password" data-sync-auth="password" placeholder="${esc(hasCreds ? L('credsSavedPlaceholder') : '')}" ${ro ? 'disabled' : ''}>`
          ),
        ].join('');
      } else if (type === 'http') {
        fieldsHtml = [
          renderField(
            'fldHttpUrl',
            'fldHttpUrlTip',
            `<input type="text" data-sync-field="url" value="${esc(f.url || '')}" placeholder="https://sync.example.com" ${ro ? 'disabled' : ''}>`
          ),
          renderField(
            'fldPrefix',
            'fldPrefixTip',
            `<input type="text" data-sync-field="prefix" value="${esc(f.prefix || '')}" placeholder="agy-lens" ${ro ? 'disabled' : ''}>`
          ),
          renderField(
            'fldBearer',
            'fldBearerTip',
            `<input type="password" data-sync-auth="token" placeholder="${esc(hasCreds ? L('credsSavedPlaceholder') : '')}" ${ro ? 'disabled' : ''}>`
          ),
        ].join('');
      }

      const presets = presetMap[type] || [];
      const guide = getPresetGuide(type, st.draftPreset, getLang());

      const profilesHtml =
        profiles.length > 0
          ? `
            <div class="sync-profiles-wrap">
              <div class="sync-profiles-head">
                <span class="sync-label-row">
                  <span>${esc(L('savedRemotesTitle'))} (${profiles.length})</span>
                  ${tipBadge(L('savedRemotesTip'))}
                </span>
                <button type="button" class="btn-xs" data-sync-action="new-profile" ${ro || isAnyBusy() ? 'disabled' : ''}>${esc(L('addRemoteBtn'))}</button>
              </div>
              <div class="sync-profiles-list">
                ${profiles
                  .map((p) => {
                    const isAct = syncEnabled && p.id === activeProfId;
                    const isEdit = p.id === st.editingProfileId;
                    const switchActKey = `profile-activate:${p.id}`;
                    const migrateActKey = `profile-migrate:${p.id}`;
                    const shareMode =
                      p.shareMode ||
                      (p.store?.type === 'fs'
                        ? 'local_path'
                        : p.store?.type === 'github' && p.store?.authMode === 'gh_cli'
                          ? 'shared_local_auth'
                          : 'shared');
                    const shareTagText =
                      shareMode === 'local_path'
                        ? L('profileLocalTag')
                        : shareMode === 'shared_local_auth'
                          ? L('profileSharedLocalAuthTag')
                          : L('profileSharedTag');
                    const shareTagTip =
                      shareMode === 'local_path'
                        ? L('profileLocalTagTip')
                        : shareMode === 'shared_local_auth'
                          ? L('profileSharedLocalAuthTagTip')
                          : L('profileSharedTagTip');
                    return `
                      <div class="sync-profile-item ${isAct ? 'is-active' : ''} ${isEdit ? 'is-editing' : ''}">
                        <div class="sync-profile-main">
                          <span class="ds-dot ${isAct ? 'ok' : 'muted'}" aria-hidden="true">●</span>
                          <strong class="truncate">${esc(p.name)}</strong>
                          <span class="pill xs outline">${esc((p.store?.type || '').toUpperCase())}</span>
                          <span class="pill xs outline" data-tip="${esc(shareTagTip)}">${esc(shareTagText)}</span>
                          ${isAct ? `<span class="pill xs accent">${esc(L('activeTag'))}</span>` : ''}
                          ${p.pendingRemoteDelete ? `<span class="pill xs outline" style="color:var(--amber, #d97706)">${esc(L('profilePendingDelTag'))}</span>` : ''}
                        </div>
                        <div class="sync-profile-ops">
                          <button type="button" class="btn-xs" data-sync-action="edit-profile" data-id="${esc(p.id)}" ${ro || isAnyBusy() ? 'disabled' : ''}>${esc(L('editBtn'))}</button>
                          ${
                            !isAct && syncEnabled
                              ? `<button type="button" class="btn-xs primary sync-btn-inline" data-sync-action="migrate-profile" data-id="${esc(p.id)}" data-tip="${esc(L('migrateBtnTip'))}" ${ro || isAnyBusy() ? 'disabled' : ''}>${btnContent(migrateActKey, L('migrateBtn'), L('migratingBtn'))}</button>`
                              : ''
                          }
                          ${
                            !isAct
                              ? `<button type="button" class="btn-xs ${syncEnabled ? '' : 'primary '}sync-btn-inline" data-sync-action="activate-profile" data-id="${esc(p.id)}" data-tip="${esc(syncEnabled ? L('switchStandaloneBtnTip') : L('switchBtnTip'))}" ${ro || isAnyBusy() ? 'disabled' : ''}>${btnContent(switchActKey, syncEnabled ? L('switchStandaloneBtn') : L('switchBtn'), L('switchingBtn'))}</button>`
                              : ''
                          }
                          ${
                            !isAct
                              ? `<button type="button" class="btn-xs danger" data-sync-action="delete-profile" data-id="${esc(p.id)}" ${ro || isAnyBusy() ? 'disabled' : ''}>${esc(L('deleteBtn'))}</button>`
                              : ''
                          }
                        </div>
                      </div>
                    `;
                  })
                  .join('')}
              </div>
            </div>
          `
          : '';

      const guideHtml =
        guide.steps.length > 0
          ? `
            <div class="sync-guide-box">
              <div class="sync-guide-head">
                <button type="button" class="sync-guide-toggle ${st.guideOpen ? 'open' : ''}" data-sync-action="toggle-guide" aria-expanded="${st.guideOpen}">
                  <svg class="icon chevron" width="11" height="11" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
                  <span>${esc(L('guideToggle'))}</span>
                </button>
                <button type="button" class="btn-xs sync-btn-inline ${st.guideCopied ? 'ok' : ''}" data-sync-action="copy-guide" title="${esc(L('guideCopyBtn'))}">
                  ${st.guideCopied ? SVG_CHECK : SVG_COPY}
                  <span>${esc(st.guideCopied ? L('guideCopiedBtn') : L('guideCopyBtn'))}</span>
                </button>
              </div>
              ${
                st.guideOpen
                  ? `<div class="sync-guide-body">
                       <ol class="sync-guide-steps">${guide.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ol>
                       <div class="muted-note mono sync-guide-doc">${esc(L('guideRepoHint', { doc: guide.doc }))}</div>
                     </div>`
                  : ''
              }
            </div>
          `
          : '';

      return `
        <div class="sync-fold-body">
          ${profilesHtml}

          ${renderField(
            'profileNameLabel',
            'profileNameTip',
            `<input type="text" data-sync-input="profileName" value="${esc(st.draftProfileName || '')}" placeholder="${esc(L('profileNamePlaceholder'))}" maxlength="40" ${ro ? 'disabled' : ''}>`
          )}

          <div class="sync-field">
            <label class="sync-label-row">
              <span>${esc(L('backendType'))}</span>
              ${tipBadge(L('backendTypeTip'))}
            </label>
            <div class="sync-type-pills">
              ${[
                ['webdav', L('typeWebdav')],
                ['s3', L('typeS3')],
                ['fs', L('typeFs')],
                ['github', L('typeGithub')],
                ['http', L('typeHttp')],
              ]
                .map(
                  ([k, lbl]) =>
                    `<button type="button" class="btn-xs ${type === k ? 'primary' : ''}" data-sync-action="select-type" data-type="${k}" ${ro ? 'disabled' : ''}>${esc(lbl)}</button>`
                )
                .join('')}
            </div>
          </div>

          ${
            presets.length > 1
              ? `<div class="sync-field">
                   <label class="sync-label-row">
                     <span>${esc(L('preset'))}</span>
                     ${tipBadge(L('presetTip'))}
                   </label>
                   <div class="sync-type-pills">
                     ${presets
                       .map(
                         ([pk, pl]) =>
                           `<button type="button" class="btn-xs ${st.draftPreset === pk ? 'primary' : ''}" data-sync-action="select-preset" data-preset="${pk}" ${ro ? 'disabled' : ''}>${esc(pl)}</button>`
                       )
                       .join('')}
                   </div>
                 </div>`
              : ''
          }

          ${guideHtml}
          ${st.draftAutoFillNote ? `<div class="sync-autodetect-note">${esc(st.draftAutoFillNote)}</div>` : ''}
          ${fieldsHtml}
          <div class="muted-note" style="font-size:10.5px;line-height:1.4">${esc(L('destBoundNote'))}</div>

          <hr class="sync-divider">

          ${renderField(
            'passphrase',
            'passphraseTip',
            `<input type="password" data-sync-input="passphrase" value="${esc(st.draftPassphrase)}" placeholder="${esc(hasPass ? L('passphraseHint') : L('passphraseMin'))}" ${ro ? 'disabled' : ''}>`
          )}

          <div class="set-mod-row sync-toggle-row">
            <span class="sync-label-row">
              <span>${esc(L('rememberKey'))}</span>
              ${tipBadge(L('rememberKeyTip'))}
            </span>
            <label class="switch">
              <input type="checkbox" data-sync-input="rememberKey" ${st.draftRememberKey ? 'checked' : ''} ${ro ? 'disabled' : ''}>
              <span class="switch-track"></span>
            </label>
          </div>

          ${renderSectionMsg('store')}
          ${st.recoveryCard && st.recoveryCard.origin === 'store' ? renderRecoveryCardBox(ro) : ''}

          <div class="sync-sticky-actions">
            <button type="button" class="btn-sm sync-btn-inline" data-sync-action="test-store" ${ro || isAnyBusy() ? 'disabled' : ''}>${btnContent('test-store', L('testConn'), L('testing'))}</button>
            <button type="button" class="btn-sm sync-btn-inline" data-sync-action="save-profile" ${ro || isAnyBusy() ? 'disabled' : ''}>${btnContent('save-profile', L('saveProfileOnly'), L('savingProfile'))}</button>
            <button type="button" class="btn-sm primary sync-btn-inline" data-sync-action="save-store" ${ro || isAnyBusy() ? 'disabled' : ''}>${btnContent('save-store', L('saveEnable'), L('saving'))}</button>
            ${
              syncEnabled
                ? `<button type="button" class="btn-sm danger sync-btn-inline" data-sync-action="disable-sync" ${ro || isAnyBusy() ? 'disabled' : ''}>${btnContent('disable-sync', L('disableSync'), L('disabling'))}</button>`
                : ''
            }
          </div>
        </div>
      `;
    }

    function renderOnboardBody(ro) {
      const syncEnabled = Boolean(st.status?.config?.enabled);
      const pairHtml = `
        <div class="sync-sub-block is-first">
          <div class="sync-label-row">
            <strong style="font-size:11.5px">${esc(L('pairExportTitle'))}</strong>
            ${tipBadge(L('pairExportTip'))}
          </div>
          ${!syncEnabled ? `<div class="muted-note" style="font-size:10.5px">${esc(L('msgNeedEnableForPair'))}</div>` : ''}
          <div>
            <button type="button" class="btn-sm sync-btn-inline" data-sync-action="pairing-export" ${ro || isAnyBusy() || !syncEnabled ? 'disabled' : ''}>${btnContent('pairing-export', L('pairGenBtn'), L('pairGenBusy'))}</button>
          </div>
          ${
            st.pairingExport
              ? `<div class="sync-pair-box">
                   <div class="muted-note" style="font-size:10.5px">${esc(L('pairCodeLabel'))}</div>
                   <div class="sync-code-display is-pair mono">${esc(st.pairingExport.pairingCode)}</div>
                   <div style="display:flex;gap:6px;flex-wrap:wrap">
                     <button type="button" class="btn-xs" data-sync-action="download-pairing">${esc(L('pairDownloadBtn'))}</button>
                     <button type="button" class="btn-xs sync-btn-inline" data-sync-action="copy-pairing-code">${SVG_COPY}<span>${esc(L('pairCopyBtn'))}</span></button>
                   </div>
                 </div>`
              : ''
          }
          ${renderSectionMsg('pair-export')}
        </div>
        <div class="sync-sub-block">
          <div class="sync-label-row">
            <strong style="font-size:11.5px">${esc(L('pairJoinTitle'))}</strong>
            ${tipBadge(L('pairJoinTip'))}
          </div>
          <div class="sync-field">
            <label>${esc(L('pairFileLabel'))}</label>
            ${renderFilePicker({
              kind: 'pairing',
              fileName: st.pairingFileName,
              pathInput: st.pairingPathInput,
              accept: '.agylens-profile,.json',
              placeholder: L('pairPathPlaceholder'),
              ro,
            })}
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
            <button type="button" class="btn-sm sync-btn-inline" data-sync-action="pairing-preview" ${ro || isAnyBusy() || (!st.pairingFileObj && !st.pairingPathInput.trim()) ? 'disabled' : ''}>${btnContent('pairing-preview', L('pairPreviewBtn'), L('pairPreviewBusy'))}</button>
            ${
              st.pairingPreview
                ? `<button type="button" class="btn-sm primary sync-btn-inline" data-sync-action="pairing-join" ${ro || isAnyBusy() ? 'disabled' : ''}>${btnContent('pairing-join', L('pairConfirmBtn'), L('pairConfirmBusy'))}</button>`
                : ''
            }
          </div>
          ${
            st.pairingPreview
              ? `<div class="sync-preview-box mono">
                   <div>${esc(L('pairDestType'))}: ${esc(st.pairingPreview.storeType)} · ${esc(L('pairDestGroup'))}: ${esc(st.pairingPreview.syncGroupId)}</div>
                   <div class="truncate">${esc(L('pairDestTarget'))}: ${esc(st.pairingPreview.destination)}</div>
                 </div>`
              : ''
          }
          ${renderSectionMsg('pair-join')}
        </div>
      `;

      const sshHtml = `
        <div class="sync-sub-block is-first">
          <div class="sync-label-row">
            <strong style="font-size:11.5px">${esc(L('sshTab'))}</strong>
            ${tipBadge(L('sshIntroTip'))}
          </div>
          ${renderField(
            'sshTargetLabel',
            'sshTargetTip',
            `<input type="text" data-sync-input="sshTarget" value="${esc(st.sshTarget)}" placeholder="k8s-gpu / mac-local" ${ro ? 'disabled' : ''}>`
          )}
          <div class="set-mod-row sync-toggle-row">
            <span class="sync-label-row">
              <span>${esc(L('sshAcceptNew'))}</span>
              ${tipBadge(L('sshAcceptNewTip'))}
            </span>
            <label class="switch">
              <input type="checkbox" data-sync-input="sshAcceptNew" ${st.sshAcceptNew ? 'checked' : ''} ${ro ? 'disabled' : ''}>
              <span class="switch-track"></span>
            </label>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="btn-sm sync-btn-inline" data-sync-action="ssh-preview" ${ro || isAnyBusy() || !st.sshTarget ? 'disabled' : ''}>${btnContent('ssh-preview', L('sshPreviewBtn'), L('sshPreviewBusy'))}</button>
            <button type="button" class="btn-sm primary sync-btn-inline" data-sync-action="ssh-run" ${ro || isAnyBusy() || !st.sshTarget ? 'disabled' : ''}>${btnContent('ssh-run', L('sshRunBtn'), L('sshRunBusy'))}</button>
          </div>
          ${
            st.sshPreview
              ? `<div class="sync-preview-box mono">${esc(formatImportSummary(st.sshPreview))}</div>`
              : ''
          }
          ${renderSectionMsg('ssh')}
        </div>
      `;

      return `
        <div class="sync-fold-body">
          <div class="seg sync-seg-full">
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
          <div class="sync-sub-block is-first">
            <div class="sync-label-row">
              <strong style="font-size:11.5px">${esc(L('exportTitle'))}</strong>
              ${tipBadge(L('exportTip'))}
            </div>
            ${renderField(
              'exportPassLabel',
              'exportPassTip',
              `<div class="sync-inline-row">
                 <input type="${st.exportPassVisible ? 'text' : 'password'}" class="${st.exportPassVisible ? 'mono' : ''}" data-sync-input="exportPassphrase" value="${esc(st.exportPassphrase)}" placeholder="${esc(L('exportPassPlaceholder'))}" ${ro ? 'disabled' : ''}>
                 <button type="button" class="btn-xs" data-sync-action="gen-export-pass" ${ro ? 'disabled' : ''}>${esc(L('exportPassGenBtn'))}</button>
                 <button type="button" class="btn-xs ${st.exportPassCopied ? 'ok' : ''}" data-sync-action="copy-export-pass" ${ro || !st.exportPassphrase ? 'disabled' : ''}>${esc(st.exportPassCopied ? L('exportPassCopiedBtn') : L('exportPassCopyBtn'))}</button>
               </div>`
            )}
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button type="button" class="btn-sm primary sync-btn-inline" data-sync-action="export-enc" ${ro || isAnyBusy() ? 'disabled' : ''}>${btnContent('export-enc', L('exportEnc'), L('exportEncBusy'))}</button>
              <button type="button" class="btn-sm sync-btn-inline" data-sync-action="export-plain" ${ro || isAnyBusy() ? 'disabled' : ''}>${btnContent('export-plain', L('exportPlain'), L('exportPlainBusy'))}</button>
            </div>
            ${renderSectionMsg('export')}
          </div>

          <div class="sync-sub-block">
            <div class="sync-label-row">
              <strong style="font-size:11.5px">${esc(L('importTitle'))}</strong>
              ${tipBadge(L('importTip'))}
            </div>
            <div class="sync-field">
              <label>${esc(L('importFileLabel'))}</label>
              ${renderFilePicker({
                kind: 'import',
                fileName: st.importFileName,
                pathInput: st.importPathInput,
                accept: '.agylens,.json',
                placeholder: L('importPathPlaceholder'),
                ro,
              })}
            </div>
            <div class="sync-field">
              <label>${esc(L('importPassLabel'))}</label>
              <input type="password" data-sync-input="importPassphrase" value="${esc(st.importPassphrase)}" placeholder="${esc(L('importPassPlaceholder'))}" ${ro ? 'disabled' : ''}>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap">
              <button type="button" class="btn-sm sync-btn-inline" data-sync-action="import-dry" ${ro || isAnyBusy() || (!st.importBundleObj && !st.importPathInput.trim()) ? 'disabled' : ''}>${btnContent('import-dry', L('importDryRun'), L('importDryBusy'))}</button>
              <button type="button" class="btn-sm primary sync-btn-inline" data-sync-action="import-apply" ${ro || isAnyBusy() || (!st.importBundleObj && !st.importPathInput.trim()) ? 'disabled' : ''}>${btnContent('import-apply', L('importApply'), L('importApplyBusy'))}</button>
            </div>
            ${
              st.importPreview
                ? `<div class="sync-preview-box mono">${esc(formatImportSummary(st.importPreview))}</div>`
                : ''
            }
            ${renderSectionMsg('import')}
          </div>
        </div>
      `;
    }

    function renderRecoveryCardBox(ro) {
      const rc = st.recoveryCard;
      if (!rc || !rc.recoveryKey) return '';
      return `
        <div class="sync-recovery-box">
          <div class="sync-label-row" style="justify-content:space-between">
            <strong style="font-size:11px">${esc(L('recoveryKeyTitle'))}</strong>
            <span class="muted-note mono" style="font-size:10px">${esc(rc.syncGroupId)} · e${esc(rc.keyEpoch)}</span>
          </div>
          <div class="muted-note" style="font-size:10.5px;line-height:1.4">${esc(L('recoveryKeyBannerHint'))}</div>
          <div class="sync-code-display mono" style="font-size:10.5px;word-break:break-all;user-select:all">${esc(rc.recoveryKey)}</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="btn-xs sync-btn-inline ${st.recoveryCopied ? 'ok' : ''}" data-sync-action="copy-recovery-key">${SVG_COPY}<span>${esc(st.recoveryCopied ? L('recoveryKeyCopiedBtn') : L('recoveryKeyCopyBtn'))}</span></button>
            <button type="button" class="btn-xs" data-sync-action="save-recovery-card" ${ro || isAnyBusy() ? 'disabled' : ''}>${esc(L('recoveryKeySaveBtn'))}</button>
            <button type="button" class="btn-xs" data-sync-action="dismiss-recovery-card">${esc(L('recoveryKeyDismissBtn'))}</button>
          </div>
          ${renderSectionMsg('recovery')}
        </div>
      `;
    }

    function renderPeersBody(ro) {
      const peers = st.status?.peers || [];
      const syncEnabled = Boolean(st.status?.config?.enabled);
      const canRotate = syncEnabled && Boolean(st.status?.unlocked);

      const listHtml =
        peers.length === 0
          ? `<div class="muted-note" style="font-size:11px">${esc(L('noPeersYet'))}</div>`
          : peers
              .map((p) => {
                const g = freshnessGlyph(p);
                const upTs = getPeerUploadTs(p);
                const age = upTs ? `${L('lastPushShort')} ${fmtRelTime(upTs)}` : L('never');
                const ageTip = L('peerUploadPullTip', { push: fmtSyncRel(upTs), pull: fmtSyncRel(p.lastContactAt) });
                const menuOpen = st.peerMenuOpenId === p.machineId;
                const confirmingDel = st.confirmRemoteDeleteId === p.machineId;
                return `
                  <div class="sync-peer-row">
                    <div class="sync-peer-info">
                      <div class="sync-peer-top">
                        <span class="ds-dot ${g.cls}" aria-label="${esc(g.label)}">${g.ch}</span>
                        <strong class="truncate">${esc(p.displayName)}</strong>
                        ${p.ignored ? `<span class="pill xs outline">${esc(L('ignoredTag'))}</span>` : ''}
                        ${p.forkDetected ? `<span class="pill xs err">${esc(L('forkTag'))}</span>` : ''}
                      </div>
                      <div class="muted-note num" style="font-size:10px" title="${esc(ageTip)}">${esc(p.platform || '?')} · seq ${p.lastSeq} · ${esc(age)}</div>
                    </div>
                    <div class="sync-peer-ops">
                      ${
                        p.forkDetected
                          ? `<button type="button" class="btn-xs primary sync-btn-inline" data-sync-action="peer-op" data-id="${esc(p.machineId)}" data-op="reset_from_remote" ${ro || isAnyBusy() ? 'disabled' : ''}>${btnContent(`peer-op:${p.machineId}`, L('resetFork'), L('syncing'))}</button>`
                          : ''
                      }
                      <button type="button" class="icon-btn" data-sync-action="toggle-peer-menu" data-id="${esc(p.machineId)}" aria-label="Peer actions">⋯</button>
                    </div>
                    ${
                      menuOpen
                        ? `<div class="sync-peer-menu">
                             <button type="button" class="btn-xs" data-sync-action="peer-op" data-id="${esc(p.machineId)}" data-op="${p.ignored ? 'unignore' : 'ignore'}" ${ro || isAnyBusy() ? 'disabled' : ''}>${esc(p.ignored ? L('unignore') : L('ignore'))}</button>
                             <button type="button" class="btn-xs" data-sync-action="peer-op" data-id="${esc(p.machineId)}" data-op="reset_from_remote" ${ro || isAnyBusy() ? 'disabled' : ''}>${esc(L('resetFork'))}</button>
                             <button type="button" class="btn-xs" data-sync-action="peer-op" data-id="${esc(p.machineId)}" data-op="remove_local" ${ro || isAnyBusy() ? 'disabled' : ''}>${esc(L('removeLocal'))}</button>
                             ${
                               confirmingDel
                                 ? `<button type="button" class="btn-xs danger" data-sync-action="peer-op" data-id="${esc(p.machineId)}" data-op="remove_remote" ${ro || isAnyBusy() ? 'disabled' : ''}>${esc(L('confirmRemoteDel'))}</button>`
                                 : `<button type="button" class="btn-xs danger" data-sync-action="ask-remote-del" data-id="${esc(p.machineId)}" ${ro || isAnyBusy() ? 'disabled' : ''}>${esc(L('removeRemote'))}</button>`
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
          <div class="sync-sub-block is-first">
            <strong style="font-size:11.5px">${esc(L('peersSubTitle'))}</strong>
            ${listHtml}
            ${renderSectionMsg('peers')}
          </div>

          <div class="sync-sub-block">
            <div class="sync-label-row" style="justify-content:space-between">
              <span class="sync-label-row">
                <strong style="font-size:11.5px">${esc(L('rotateKeyTitle'))}</strong>
                ${tipBadge(L('rotateKeyTip'))}
              </span>
              <button type="button" class="btn-xs sync-btn-inline" data-sync-action="reveal-recovery-key" ${ro || isAnyBusy() || !canRotate ? 'disabled' : ''}>${btnContent('reveal-recovery-key', L('recoveryKeyRevealBtn'), L('recoveryKeyRevealBusy'))}</button>
            </div>
            ${
              canRotate
                ? `<div class="muted-note" style="font-size:10.5px;line-height:1.4;color:var(--green, #16a34a)">${esc(L('rotateUnlockedHint'))}</div>`
                : `<div class="muted-note" style="font-size:10.5px;line-height:1.4">${esc(L('rotateNeedEnableHint'))}</div>`
            }
            <div class="sync-inline-row">
              <input type="password" data-sync-input="rotatePassphrase" value="${esc(st.rotatePassphrase)}" placeholder="${esc(L('rotatePassPlaceholder'))}" ${ro || !canRotate ? 'disabled' : ''}>
              <button type="button" class="btn-xs sync-btn-inline" data-sync-action="rotate-key" ${ro || isAnyBusy() || !canRotate ? 'disabled' : ''}>${btnContent('rotate-key', L('rotateKeyBtn'), L('rotateKeyBusy'))}</button>
            </div>
            ${renderSectionMsg('rotate')}
            ${st.recoveryCard && st.recoveryCard.origin !== 'store' ? renderRecoveryCardBox(ro) : ''}
          </div>

          <div class="sync-sub-block">
            <div class="sync-label-row" style="justify-content:space-between">
              <span class="sync-label-row">
                <strong style="font-size:11.5px">${esc(L('resetGroupTitle'))}</strong>
                ${tipBadge(L('resetGroupTip'))}
              </span>
              <button type="button" class="btn-xs" data-sync-action="toggle-reset-group" ${ro ? 'disabled' : ''}>${esc(st.resetGroupOpen ? L('resetGroupHideBtn') : L('resetGroupToggleBtn'))}</button>
            </div>
            ${
              st.resetGroupOpen
                ? `<div class="sync-reset-box">
                     <div class="muted-note" style="font-size:10.5px;line-height:1.45">${esc(L('resetGroupDesc'))}</div>
                     <label class="sync-check-row" style="font-size:11px;display:flex;gap:6px;align-items:flex-start;cursor:pointer">
                       <input type="checkbox" data-sync-input="resetGroupConfirm" ${st.resetGroupConfirm ? 'checked' : ''} ${ro ? 'disabled' : ''} style="margin-top:2px">
                       <span>${esc(L('resetGroupConfirmLabel'))}</span>
                     </label>
                     <div class="sync-inline-row">
                       <input type="password" data-sync-input="resetGroupPassphrase" value="${esc(st.resetGroupPassphrase)}" placeholder="${esc(L('resetGroupPassPlaceholder'))}" ${ro ? 'disabled' : ''}>
                       <button type="button" class="btn-xs danger sync-btn-inline" data-sync-action="reset-group" ${ro || isAnyBusy() || !st.resetGroupConfirm ? 'disabled' : ''}>${btnContent('reset-group', L('resetGroupBtn'), L('resetGroupBusy'))}</button>
                     </div>
                   </div>`
                : ''
            }
            ${renderSectionMsg('reset-group')}
          </div>

          <div class="sync-sub-block">
            <strong style="font-size:11.5px">${esc(L('privacyTitle'))}</strong>
            <div class="sync-privacy-list">
              <div class="sync-privacy-row">
                ${SVG_SYNC_OK}
                <div class="sync-privacy-text"><strong>${esc(L('privacyYesLabel'))}：</strong>${esc(L('privacyYesDesc'))}</div>
              </div>
              <div class="sync-privacy-row">
                ${SVG_SYNC_LOCK}
                <div class="sync-privacy-text"><strong>${esc(L('privacyNoLabel'))}：</strong>${esc(L('privacyNoDesc'))}</div>
              </div>
              <div class="sync-privacy-row">
                ${SVG_SYNC_SHIELD}
                <div class="sync-privacy-text muted-note"><strong>${esc(L('privacyRevokeLabel'))}：</strong>${esc(L('privacyRevokeDesc'))}</div>
              </div>
            </div>
            ${st.status?.backupsDir ? `<div class="muted-note mono" style="font-size:10px;word-break:break-all">${esc(L('backupsLine', { n: st.status.backupCount, dir: st.status.backupsDir }))}</div>` : ''}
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
      const activeProf = (s?.profiles || []).find((p) => p.isActive);
      const hasRemoteProfile = Boolean(cfg.store || cfg.activeProfileId || (s?.profiles || []).length > 0);
      const masterToggleDisabled = ro || isAnyBusy() || (!cfg.enabled && !hasRemoteProfile);
      const statusLabel = !cfg.enabled
        ? L('disabled')
        : s?.needsUnlock
          ? L('needsUnlock')
          : `${L('connected')} · ${activeProf?.name || presetDefaultLabel(cfg.store?.type, cfg.store?.preset)}`;
      const lastPushTs = Number(cfg.lastPushAt || 0);
      const lastPullTs = Number(cfg.lastPullAt || 0);
      const lastSyncText =
        lastPushTs || lastPullTs
          ? `${L('lastPushShort')} ${fmtSyncRel(lastPushTs)} · ${L('lastPullShort')} ${fmtSyncRel(lastPullTs)}`
          : `${L('lastSync')}: ${L('never')}`;
      const { primary: warnPrimary, extraCount } = getPriorityWarning();

      const autoItems = [0, 5, 15, 30, 60].map((m) => ({
        value: String(m),
        label: m === 0 ? L('off') : L('everyMin', { n: m }),
      }));
      const curAutoVal = String(Number(cfg.autoSyncMinutes || 0));
      const curAutoItem = autoItems.find((it) => it.value === curAutoVal) || autoItems[0];
      const autoSyncControlHtml =
        typeof renderCustomDropdown === 'function'
          ? `<div style="min-width:116px">${renderCustomDropdown({
              id: 'set-sync-auto-interval',
              label: curAutoItem.label,
              items: autoItems,
              activeVal: curAutoItem.value,
              pickAction: 'pick-sync-auto-interval',
              alignRight: true,
              small: true,
              fullWidth: true,
              disabled: ro,
            })}</div>`
          : `<select class="sync-select" data-sync-select="auto-sync" ${ro ? 'disabled' : ''}>${autoItems
              .map((it) => `<option value="${it.value}" ${it.value === curAutoVal ? 'selected' : ''}>${esc(it.label)}</option>`)
              .join('')}</select>`;

      const accItem = (key, title, tipText, summary, bodyHtml) => {
        const open = st.openAccordion === key;
        return `
          <div class="set-fold-block">
            <button type="button" class="set-fold-toggle is-full ${open ? 'open' : ''}" data-sync-action="toggle-acc" data-acc="${key}" aria-expanded="${open}">
              <span class="set-fold-toggle-left">
                <svg class="icon chevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
                <span class="truncate">${esc(title)}</span>
                ${tipBadge(tipText, { inlineSpan: true })}
              </span>
              ${summary ? `<span class="set-fold-summary num truncate">${esc(summary)}</span>` : ''}
            </button>
            ${open ? bodyHtml : ''}
          </div>
        `;
      };

      const persistedSyncCollapsed = state.uiState?.collapsedSections?.['settings:sync'];
      if (typeof persistedSyncCollapsed === 'boolean') {
        st.sectionCollapsed = persistedSyncCollapsed;
      }
      const expanded = !st.sectionCollapsed;
      const collapsedStatusPill = !expanded
        ? `<span class="pill xs ${statusDot === 'ok' ? 'ok' : statusDot === 'warn' ? 'warn' : statusDot === 'err' ? 'bad' : 'outline'}">${esc(statusLabel)}</span>`
        : '';
      return `
        <section class="set-section" id="set-section-sync">
          <div class="set-title-row">
            <span class="set-title-left">
              <button type="button" class="sync-section-toggle ${expanded ? 'open' : ''}" data-sync-action="toggle-section" aria-expanded="${expanded}">
                <svg class="icon chevron" width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>
                <h3 class="set-title"><span>${esc(L('sectionTitle'))}</span></h3>
              </button>
              ${tipBadge(L('sectionTip'))}
            </span>
            <span style="display:inline-flex;align-items:center;gap:4px">
              ${collapsedStatusPill}
              <span class="pill outline num">${esc(L('devicesCount', { n: activeCount + 1 }))}</span>
            </span>
          </div>
          ${
            expanded
              ? `<div class="set-card">
            <div class="sync-status-head">
              <div class="sync-status-meta">
                <div class="sync-status-line">
                  <span class="ds-dot ${statusDot}" aria-hidden="true">●</span>
                  <strong class="truncate">${esc(statusLabel)}</strong>
                </div>
                <div class="muted-note num" style="font-size:10.5px">
                  ${esc(lastSyncText)}
                </div>
              </div>
              <div class="sync-status-btns">
                <button type="button" class="btn-xs primary sync-btn-inline" data-sync-action="quick-sync-now" ${ro || isAnyBusy() || !cfg.enabled || s?.needsUnlock ? 'disabled' : ''} title="${ro ? esc(L('readOnlyHint')) : !cfg.enabled || s?.needsUnlock ? esc(L('needEnableHint')) : ''}">${btnContent('quick-sync-now', L('syncNow'), L('syncing'))}</button>
                <button type="button" class="btn-xs" data-sync-action="open-devices-modal">${esc(L('viewDevices'))}</button>
                <label class="switch sync-master-switch" data-tip="${esc(!cfg.enabled && !hasRemoteProfile ? L('masterToggleNeedRemoteTip') : L('masterToggleTip'))}">
                  <input type="checkbox" data-sync-input="masterEnabled" ${cfg.enabled ? 'checked' : ''} ${masterToggleDisabled ? 'disabled' : ''}>
                  <span class="switch-track"></span>
                </label>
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
                     <button type="button" class="btn-xs primary sync-btn-inline" data-sync-action="unlock-key" ${ro || isAnyBusy() ? 'disabled' : ''}>${btnContent('unlock-key', L('unlockBtn'), L('unlockingBtn'))}</button>
                     <button type="button" class="btn-xs" data-sync-action="jump-reset-group" ${ro ? 'disabled' : ''}>${esc(L('forgotPassLink'))}</button>
                   </div>`
                : ''
            }
            ${
              s?.pendingMigrationNotice
                ? `<div class="sync-recovery-box" style="border-color:color-mix(in srgb, var(--amber, #d97706) 45%, var(--line));background:color-mix(in srgb, var(--amber, #d97706) 6%, var(--field))">
                     <strong style="font-size:11px">${esc(L('migBannerTitle', { name: s.pendingMigrationNotice.toName || s.pendingMigrationNotice.toBinding }))}</strong>
                     <div class="muted-note mono" style="font-size:10px;word-break:break-all">${esc(s.pendingMigrationNotice.toBinding)}</div>
                     <div style="display:flex;gap:6px;flex-wrap:wrap">
                       <button type="button" class="btn-xs primary sync-btn-inline" data-sync-action="follow-migration" data-notice-id="${esc(s.pendingMigrationNotice.noticeId || '')}" ${ro || isAnyBusy() ? 'disabled' : ''}>${btnContent('follow-migration', L('migBannerFollowBtn'), L('migBannerFollowingBtn'))}</button>
                       <button type="button" class="btn-xs" data-sync-action="dismiss-migration" ${ro || isAnyBusy() ? 'disabled' : ''}>${esc(L('migBannerDismissBtn'))}</button>
                     </div>
                   </div>`
                : ''
            }
            ${renderSectionMsg('top')}
            ${cfg.lastError && !st.sectionMsg.top ? `<div class="sync-msg err">${esc(localizeSyncError(cfg.lastError))}</div>` : ''}

            <hr class="sync-divider">

                  <div class="sync-field">
                    <label class="sync-label-row">
                      <span>${esc(L('machineName'))}</span>
                      ${tipBadge(L('machineNameTip'))}
                      <span class="muted-note mono" style="font-size:10px;margin-left:auto">${esc(id.machineId || '')}</span>
                    </label>
                    <div class="sync-inline-row">
                      <input type="text" data-sync-input="machineName" value="${esc(st.draftMachineName || id.displayName || '')}" maxlength="48" ${ro ? 'disabled' : ''}>
                      <button type="button" class="btn-xs sync-btn-inline" data-sync-action="save-machine-name" ${ro || isAnyBusy() ? 'disabled' : ''}>${btnContent('save-machine-name', L('saveName'), L('savingShort'))}</button>
                    </div>
                    ${renderSectionMsg('machine')}
                  </div>

                  <div class="set-mod-row">
                    <span class="sync-label-row">
                      <span>${esc(L('defaultScope'))}</span>
                      ${tipBadge(L('defaultScopeTip'))}
                    </span>
                    <div class="seg">
                      <button type="button" class="seg-btn ${(cfg.defaultAnalyticsDeviceScope || 'local_only') === 'local_only' ? 'active' : ''}" data-sync-action="set-def-scope" data-scope="local_only" ${ro ? 'disabled' : ''}>${esc(L('scopeLocal'))}</button>
                      <button type="button" class="seg-btn ${cfg.defaultAnalyticsDeviceScope === 'all_devices' ? 'active' : ''}" data-sync-action="set-def-scope" data-scope="all_devices" ${ro ? 'disabled' : ''}>${esc(L('scopeAll'))}</button>
                    </div>
                  </div>

                  <div class="set-mod-row">
                    <span class="sync-label-row">
                      <span>${esc(L('autoSync'))}</span>
                      ${tipBadge(L('autoSyncTip'))}
                    </span>
                    ${autoSyncControlHtml}
                  </div>
                  ${Number(cfg.autoSyncMinutes || 0) > 0 && !cfg.enabled ? `<div class="muted-note" style="font-size:10.5px;margin-top:-4px;line-height:1.4">${esc(L('autoSyncPausedNote'))}</div>` : ''}
                  ${renderSectionMsg('auto-sync')}

                  <div class="set-mod-row">
                    <span class="sync-label-row">
                      <span>${esc(L('shareProfilesLabel'))}</span>
                      ${tipBadge(L('shareProfilesTip'))}
                    </span>
                    <label class="switch">
                      <input type="checkbox" data-sync-input="shareRemoteProfiles" ${cfg.shareRemoteProfiles !== false ? 'checked' : ''} ${ro || isAnyBusy() ? 'disabled' : ''}>
                      <span class="switch-track"></span>
                    </label>
                  </div>
                  <div class="set-mod-row">
                    <span class="sync-label-row">
                      <span>${esc(L('shareCredsLabel'))}</span>
                      ${tipBadge(L('shareCredsTip'))}
                    </span>
                    <label class="switch">
                      <input type="checkbox" data-sync-input="shareRemoteCredentials" ${cfg.shareRemoteCredentials ? 'checked' : ''} ${ro || isAnyBusy() || cfg.shareRemoteProfiles === false ? 'disabled' : ''}>
                      <span class="switch-track"></span>
                    </label>
                  </div>
                  ${
                    !cfg.shareRemoteCredentials
                      ? `<div class="aq-provider-hint">
                           <div class="aq-provider-hint-text">
                             <strong style="color:var(--text);display:block;margin-bottom:3px">${esc(L('shareCredsExplainTitle'))}</strong>
                             ${String(L('shareCredsExplainBody') || '')
                               .split('\n')
                               .filter(Boolean)
                               .map((line) => `<div style="margin-top:2px">${esc(line)}</div>`)
                               .join('')}
                           </div>
                         </div>`
                      : ''
                  }
                  <div class="set-mod-row">
                    <span class="sync-label-row">
                      <span>${esc(L('autoFollowLabel'))}</span>
                      ${tipBadge(L('autoFollowTip'))}
                    </span>
                    <label class="switch">
                      <input type="checkbox" data-sync-input="autoFollowMigration" ${cfg.autoFollowMigration ? 'checked' : ''} ${ro || isAnyBusy() || cfg.shareRemoteProfiles === false ? 'disabled' : ''}>
                      <span class="switch-track"></span>
                    </label>
                  </div>
                  ${
                    !cfg.autoFollowMigration
                      ? `<div class="aq-provider-hint">
                           <div class="aq-provider-hint-text">
                             <strong style="color:var(--text);display:block;margin-bottom:3px">${esc(L('autoFollowExplainTitle'))}</strong>
                             ${String(L('autoFollowExplainBody') || '')
                               .split('\n')
                               .filter(Boolean)
                               .map((line) => `<div style="margin-top:2px">${esc(line)}</div>`)
                               .join('')}
                           </div>
                         </div>`
                      : ''
                  }
                  <div class="set-mod-row">
                    <span class="sync-label-row">
                      <span>${esc(L('syncPrefsLabel'))}</span>
                      ${tipBadge(L('syncPrefsTip'))}
                    </span>
                    <label class="switch">
                      <input type="checkbox" data-sync-input="syncPreferences" ${cfg.syncPreferences ? 'checked' : ''} ${ro || isAnyBusy() ? 'disabled' : ''}>
                      <span class="switch-track"></span>
                    </label>
                  </div>
                  ${
                    !cfg.syncPreferences
                      ? `<div class="aq-provider-hint">
                           <div class="aq-provider-hint-text">
                             <strong style="color:var(--text);display:block;margin-bottom:3px">${esc(L('syncPrefsExplainTitle'))}</strong>
                             ${String(L('syncPrefsExplainBody') || '')
                               .split('\n')
                               .filter(Boolean)
                               .map((line) => `<div style="margin-top:2px">${esc(line)}</div>`)
                               .join('')}
                           </div>
                         </div>`
                      : ''
                  }
                  ${renderSectionMsg('share-prefs')}

                  ${accItem('store', L('accStore'), L('accStoreTip'), activeProf?.name || (cfg.store?.type ? presetDefaultLabel(cfg.store.type, cfg.store.preset) : ''), renderStoreForm(ro))}
                  ${accItem('onboard', L('accOnboard'), L('accOnboardTip'), '', renderOnboardBody(ro))}
                  ${accItem('transfer', L('accTransfer'), L('accTransferTip'), '', renderTransferBody(ro))}
                  ${accItem('peers', L('accPeers'), L('accPeersTip'), String(peers.length), renderPeersBody(ro))}
                </div>`
                : ''
            }
        </section>
      `;
    }

    function buildCleanStoreDraft() {
      const copy = { ...(st.draftFields || {}), type: st.draftType, preset: st.draftPreset };
      delete copy._autoRootPath;
      return copy;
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

    async function saveExportFile(obj, filename, scope) {
      // P1-6: Always save deterministically to <dataDir>/exports/ first so WebView environments
      // (where showSaveFilePicker may auto-cancel or silently swallow <a download>) ALWAYS produce
      // an exact file path + Open Folder / Copy Path / Save As buttons right below the trigger.
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const stampedName = filename.replace(/(\.[a-z0-9-]+)$/i, `-${stamp}$1`);
      try {
        const res = await postJson('/api/sync/exports/save', {
          filename: stampedName,
          content: obj,
        });
        st.lastSavedFile[scope] = {
          fileName: res.fileName,
          filePath: res.filePath,
          dirPath: res.dirPath,
          obj,
        };
        return { mode: 'local', fileName: res.fileName, filePath: res.filePath, dirPath: res.dirPath };
      } catch {
        return saveExportViaBrowser(obj, stampedName);
      }
    }

    async function saveExportViaBrowser(obj, filename) {
      const isText = typeof obj === 'string';
      const payloadText = isText ? obj : JSON.stringify(obj, null, 2);
      const mimeType = isText ? 'text/plain;charset=utf-8' : 'application/json';
      const extMatch = filename.match(/(\.[a-z0-9-]+)$/i);
      const ext = extMatch ? extMatch[1].toLowerCase() : isText ? '.txt' : '.json';
      if (typeof window.showSaveFilePicker === 'function') {
        try {
          const handle = await window.showSaveFilePicker({
            suggestedName: filename,
            types: [{ description: isText ? 'AGY Lens Recovery Card' : 'AGY Lens Sync File', accept: { [isText ? 'text/plain' : 'application/json']: [ext] } }],
          });
          const writable = await handle.createWritable();
          await writable.write(payloadText);
          await writable.close();
          return { mode: 'picker', fileName: handle.name || filename };
        } catch (err) {
          if (err && err.name === 'AbortError') return { cancelled: true };
        }
      }
      const blob = new Blob([payloadText], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return { mode: 'blob', fileName: filename };
    }

    async function copyText(text) {
      if (typeof copyTextWithFallback === 'function') {
        return copyTextWithFallback(text);
      }
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
      return false;
    }

    function scopeForAction(action) {
      if (action === 'save-machine-name') return 'machine';
      if (
        [
          'test-store',
          'save-store',
          'save-profile',
          'disable-sync',
          'activate-profile',
          'migrate-profile',
          'delete-profile',
          'gh-create-repo',
        ].includes(action)
      ) {
        return 'store';
      }
      if (['pairing-export', 'download-pairing', 'copy-pairing-code'].includes(action)) return 'pair-export';
      if (['pairing-preview', 'pairing-join'].includes(action)) return 'pair-join';
      if (['ssh-preview', 'ssh-run'].includes(action)) return 'ssh';
      if (['export-enc', 'export-plain'].includes(action)) return 'export';
      if (['import-dry', 'import-apply'].includes(action)) return 'import';
      if (['rotate-key', 'reveal-recovery-key', 'save-recovery-card'].includes(action)) return 'rotate';
      if (action === 'reset-group') return 'reset-group';
      if (action === 'peer-op') return 'peers';
      return 'top';
    }

    function bindEvents() {
      document.addEventListener('click', async (ev) => {
        if (ev.target.closest?.('[data-sync-stop="1"], .help-tip')) {
          return;
        }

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
        const msgScope = actEl.getAttribute('data-scope') || scopeForAction(action);

        let handled = false;
        try {
          if (action === 'toggle-section') {
            handled = true;
            st.sectionCollapsed = !st.sectionCollapsed;
            if (typeof onPersistCollapsed === 'function') {
              onPersistCollapsed('settings:sync', st.sectionCollapsed);
            }
            if (!st.sectionCollapsed && !st.openAccordion && !st.status?.config?.enabled) {
              st.openAccordion = 'store';
            }
            return;
          }
          if (action === 'toggle-acc') {
            handled = true;
            const acc = actEl.getAttribute('data-acc');
            st.openAccordion = st.openAccordion === acc ? '' : acc;
            return;
          }
          if (action === 'toggle-guide') {
            handled = true;
            st.guideOpen = !st.guideOpen;
            return;
          }
          if (action === 'copy-guide') {
            handled = true;
            const guide = getPresetGuide(st.draftType, st.draftPreset, getLang());
            const presetName = presetDefaultLabel(st.draftType, st.draftPreset);
            const payload = [
              `# AGY Lens Sync Setup (${presetName})`,
              ...guide.steps.map((s, idx) => `${idx + 1}. ${s}`),
              '',
              `Full guide in repo: ${guide.doc}`,
            ].join('\n');
            await copyText(payload).catch(() => {});
            st.guideCopied = true;
            setTimeout(() => {
              st.guideCopied = false;
              if (state.settingsOpen) renderSettings();
            }, 2000);
            return;
          }
          if (action === 'clear-file') {
            handled = true;
            const kind = actEl.getAttribute('data-kind');
            if (kind === 'pairing') {
              st.pairingFileObj = null;
              st.pairingFileName = '';
              st.pairingPathInput = '';
              st.pairingPreview = null;
              setSectionMsg('pair-join', '');
            } else if (kind === 'import') {
              st.importBundleObj = null;
              st.importFileName = '';
              st.importPathInput = '';
              st.importPreview = null;
              setSectionMsg('import', '');
            }
            return;
          }
          if (action === 'load-file-path') {
            handled = true;
            const kind = actEl.getAttribute('data-kind') === 'import' ? 'import' : 'pairing';
            const sc = kind === 'import' ? 'import' : 'pair-join';
            const rawPath = (kind === 'import' ? st.importPathInput : st.pairingPathInput).trim();
            st.busyAction = `load-file-path:${kind}`;
            setSectionMsg(sc, '');
            renderSettings();
            try {
              const res = await postJson('/api/sync/files/read-local', { filePath: rawPath, kind });
              if (kind === 'pairing') {
                st.pairingFileObj = res.data;
                st.pairingFileName = res.fileName || rawPath;
                st.pairingPathInput = res.filePath || rawPath;
                st.pairingPreview = null;
              } else {
                st.importBundleObj = res.data;
                st.importFileName = res.fileName || rawPath;
                st.importPathInput = res.filePath || rawPath;
                st.importPreview = null;
              }
              setSectionMsg(sc, L('msgFilePathLoaded', { name: res.fileName || rawPath }), 'ok');
            } catch (loadErr) {
              setSectionMsg(sc, localizeSyncError(loadErr), 'err');
            }
            return;
          }
          if (action === 'open-devices-modal') {
            handled = true;
            await openDevicesModal();
            return;
          }
          if (action === 'close-devices-modal') {
            handled = true;
            closeDevicesModal();
            return;
          }
          if (action === 'set-devices-range') {
            handled = true;
            st.devicesRange = actEl.getAttribute('data-range') || '7d';
            await loadDevicesData();
            return;
          }
          if (action === 'toggle-dev-acc') {
            handled = true;
            const id = actEl.getAttribute('data-id');
            if (st.expandedDeviceAccounts.has(id)) st.expandedDeviceAccounts.delete(id);
            else st.expandedDeviceAccounts.add(id);
            renderDevicesModal();
            return;
          }
          if (action === 'new-profile') {
            handled = true;
            st.editingProfileId = '';
            st.draftFields = {};
            applyPreset('github', 'github');
            setSectionMsg('store', '');
            return;
          }
          if (action === 'edit-profile') {
            handled = true;
            const pid = actEl.getAttribute('data-id');
            const prof = (st.status?.profiles || []).find((p) => p.id === pid);
            if (prof) {
              st.editingProfileId = prof.id;
              st.draftProfileName = prof.name || '';
              st.draftType = prof.store?.type || 'webdav';
              st.draftPreset = prof.store?.preset || st.draftType;
              st.draftFields = { ...(prof.store || {}) };
              setSectionMsg('store', '');
            }
            return;
          }
          if (action === 'select-type') {
            handled = true;
            const nextType = actEl.getAttribute('data-type');
            const defaultPreset =
              nextType === 's3' ? 'r2' : nextType === 'webdav' ? 'jianguoyun' : nextType === 'fs' ? 'gdrive' : nextType === 'http' ? 'hub' : nextType;
            st.draftFields = {};
            applyPreset(nextType, defaultPreset);
            setSectionMsg('store', '');
            return;
          }
          if (action === 'select-preset') {
            handled = true;
            applyPreset(st.draftType, actEl.getAttribute('data-preset'));
            setSectionMsg('store', '');
            return;
          }
          if (action === 'set-gh-auth-mode') {
            handled = true;
            st.draftFields = {
              ...(st.draftFields || {}),
              authMode: actEl.getAttribute('data-mode') === 'gh_cli' ? 'gh_cli' : 'pat',
            };
            setSectionMsg('store', '');
            return;
          }
          if (action === 'gh-create-repo') {
            handled = true;
            st.busyAction = 'gh-create-repo';
            setSectionMsg('store', '');
            renderSettings();
            const res = await postJson('/api/sync/github/create-repo', {
              owner: st.draftFields?.owner || '',
              repo: st.draftFields?.repo || '',
            });
            setSectionMsg(
              'store',
              res.alreadyExists
                ? L('msgGhRepoExists', { repo: res.fullName })
                : L('msgGhRepoCreated', { repo: res.fullName }),
              'ok'
            );
            return;
          }
          if (action === 'onboard-tab') {
            handled = true;
            st.onboardTab = actEl.getAttribute('data-tab') || 'pair';
            return;
          }
          if (action === 'toggle-peer-menu') {
            handled = true;
            const pid = actEl.getAttribute('data-id');
            st.peerMenuOpenId = st.peerMenuOpenId === pid ? '' : pid;
            st.confirmRemoteDeleteId = '';
            return;
          }
          if (action === 'ask-remote-del') {
            handled = true;
            st.confirmRemoteDeleteId = actEl.getAttribute('data-id') || '';
            return;
          }
          if (action === 'save-machine-name') {
            handled = true;
            st.busyAction = 'save-machine-name';
            setSectionMsg('machine', '');
            renderSettings();
            await postJson('/api/sync/machine', { displayName: st.draftMachineName });
            setSectionMsg('machine', L('msgMachineSaved'), 'ok');
            await fetchSyncStatus({ silent: true });
            return;
          }
          if (action === 'set-def-scope') {
            handled = true;
            await postJson('/api/sync/config', {
              enabled: Boolean(st.status?.config?.enabled),
              defaultAnalyticsDeviceScope: actEl.getAttribute('data-scope'),
            });
            await fetchSyncStatus({ silent: true });
            return;
          }
          if (action === 'unlock-key') {
            handled = true;
            st.busyAction = 'unlock-key';
            setSectionMsg('top', '');
            renderSettings();
            await postJson('/api/sync/unlock', { passphrase: st.draftUnlockPass });
            st.draftUnlockPass = '';
            setSectionMsg('top', L('msgUnlocked'), 'ok');
            await fetchSyncStatus({ silent: true });
            return;
          }
          if (action === 'test-store') {
            handled = true;
            st.busyAction = 'test-store';
            setSectionMsg('store', '');
            renderSettings();
            const store = buildCleanStoreDraft();
            const storeAuth = readStoreAuthInputs(section);
            const res = await postJson('/api/sync/test', {
              store,
              storeAuth,
              useSavedAuth: true,
              profileId: st.editingProfileId || '',
            });
            setSectionMsg(
              'store',
              L('msgTestOk', {
                ms: res.latencyMs,
                n: res.objectCount,
                meta: res.hasMeta ? L('msgMetaFound') : L('msgMetaNew'),
              }),
              'ok'
            );
            return;
          }
          if (action === 'save-profile') {
            handled = true;
            st.busyAction = 'save-profile';
            setSectionMsg('store', '');
            renderSettings();
            const store = buildCleanStoreDraft();
            const storeAuth = readStoreAuthInputs(section);
            const profName = st.draftProfileName || presetDefaultLabel(st.draftType, st.draftPreset);
            const res = await postJson('/api/sync/profiles/save', {
              id: st.editingProfileId || '',
              name: profName,
              store,
              storeAuth: Object.keys(storeAuth).length > 0 ? storeAuth : null,
            });
            st.editingProfileId = res.profileId || st.editingProfileId;
            setSectionMsg('store', L('msgProfileSaved', { name: profName }), 'ok');
            await fetchSyncStatus({ silent: true });
            return;
          }
          if (action === 'save-store') {
            handled = true;
            st.busyAction = 'save-store';
            setSectionMsg('store', '');
            renderSettings();
            const store = buildCleanStoreDraft();
            const storeAuth = readStoreAuthInputs(section);
            const profName = st.draftProfileName || presetDefaultLabel(st.draftType, st.draftPreset);
            const cfgRes = await postJson('/api/sync/config', {
              enabled: true,
              store,
              storeAuth: Object.keys(storeAuth).length > 0 ? storeAuth : null,
              passphrase: st.draftPassphrase,
              rememberMasterKey: st.draftRememberKey,
              profileId: st.editingProfileId || '',
              profileName: profName,
            });
            st.draftPassphrase = '';
            if (cfgRes?.recoveryKey) {
              st.recoveryCard = {
                recoveryKey: cfgRes.recoveryKey,
                syncGroupId: cfgRes.config?.syncGroupId || '',
                keyEpoch: cfgRes.config?.keyEpoch || 1,
                fileName: cfgRes.recoveryFileName || 'agy-lens-recovery.txt',
                cardText: cfgRes.recoveryCardText || cfgRes.recoveryKey,
                origin: 'store',
              };
              st.recoveryCopied = false;
              delete st.lastSavedFile.recovery;
            }
            setSectionMsg('store', L('msgStoreSaved'), 'ok');
            await fetchSyncStatus({ silent: true });
            return;
          }
          if (action === 'activate-profile' || action === 'migrate-profile') {
            handled = true;
            const pid = actEl.getAttribute('data-id');
            const migrate = action === 'migrate-profile';
            const prof = (st.status?.profiles || []).find((p) => p.id === pid);
            st.busyAction = `${migrate ? 'profile-migrate' : 'profile-activate'}:${pid}`;
            setSectionMsg('store', '');
            renderSettings();
            const res = await postJson('/api/sync/profiles/activate', {
              id: pid,
              passphrase: st.draftPassphrase,
              rememberMasterKey: st.draftRememberKey,
              migrateFromCurrent: migrate,
            });
            st.editingProfileId = pid;
            st.draftPassphrase = '';
            if (prof) {
              st.draftProfileName = prof.name || '';
              st.draftType = prof.store?.type || st.draftType;
              st.draftPreset = prof.store?.preset || st.draftType;
              st.draftFields = { ...(prof.store || {}) };
            }
            setSectionMsg(
              'store',
              migrate
                ? L('msgProfileMigrated', {
                    name: prof?.name || pid,
                    pulled: res.pulledPeersBeforeMigrate ?? 0,
                    seq: res.pushedSeq ?? '-',
                  })
                : L('msgProfileSwitched', { name: prof?.name || pid }),
              'ok'
            );
            await fetchSyncStatus({ silent: true });
            await refreshAll();
            return;
          }
          if (action === 'delete-profile') {
            handled = true;
            const pid = actEl.getAttribute('data-id');
            st.busyAction = 'delete-profile';
            setSectionMsg('store', '');
            renderSettings();
            await postJson('/api/sync/profiles/delete', { id: pid });
            if (st.editingProfileId === pid) st.editingProfileId = '';
            setSectionMsg('store', L('msgProfileDeleted'), 'ok');
            await fetchSyncStatus({ silent: true });
            return;
          }
          if (action === 'disable-sync') {
            handled = true;
            st.busyAction = 'disable-sync';
            setSectionMsg('store', '');
            renderSettings();
            await postJson('/api/sync/config', { enabled: false });
            setSectionMsg('store', L('msgSyncDisabled'), 'ok');
            await fetchSyncStatus({ silent: true });
            return;
          }
          if (action === 'open-export-dir') {
            handled = true;
            const fname = actEl.getAttribute('data-file') || '';
            const sc = actEl.getAttribute('data-scope') || 'export';
            const res = await postJson('/api/sync/exports/open', { fileName: fname });
            if (res?.headless) {
              setSectionMsg(sc, L('msgFolderHeadless', { path: res.filePath || res.dirPath || '' }), 'warn');
            } else {
              setSectionMsg(sc, L('msgFolderOpened'), 'ok');
            }
            return;
          }
          if (action === 'copy-export-path') {
            handled = true;
            const sc = actEl.getAttribute('data-scope') || 'export';
            const saved = st.lastSavedFile[sc];
            if (saved?.filePath) {
              await copyText(saved.filePath).catch(() => {});
              setSectionMsg(sc, L('msgPathCopied'), 'ok');
            }
            return;
          }
          if (action === 'save-export-as') {
            handled = true;
            const sc = actEl.getAttribute('data-scope') || 'export';
            const saved = st.lastSavedFile[sc];
            if (saved?.obj || saved?.fileName) {
              // Prefer native OS Save File Dialog via local sidecar (reliable inside Antigravity WebView iframes).
              // On headless hosts (e.g. Linux GPU server without GUI), reveal inline target-path input + authenticated browser download.
              let nativeDone = false;
              try {
                const res = await postJson('/api/sync/exports/save-as', {
                  sourceFileName: saved.fileName || '',
                  suggestedName: saved.fileName || 'agy-lens-backup.json',
                  content: saved.obj,
                });
                if (res?.headless) {
                  nativeDone = true;
                  st.headlessSaveAs[sc] = {
                    targetPath: res.suggestedPath || '',
                    currentPath: res.currentPath || saved.filePath || '',
                  };
                  setSectionMsg(sc, '');
                } else if (res && !res.unsupported) {
                  nativeDone = true;
                  delete st.headlessSaveAs[sc];
                  if (!res.cancelled && res.filePath) {
                    setSectionMsg(sc, L('msgSavedAsPath', { path: res.filePath }), 'ok');
                  }
                }
              } catch {
                // fall back to authenticated browser save dialog
              }
              if (!nativeDone) {
                if (saved.obj) {
                  const out = await saveExportViaBrowser(saved.obj, saved.fileName || 'agy-lens-backup.json');
                  if (!out?.cancelled) {
                    setSectionMsg(
                      sc,
                      out.mode === 'picker'
                        ? L('msgSavedPicker', { name: out.fileName })
                        : L('msgBrowserDownloadHint', { path: saved.filePath || saved.fileName || '' }),
                      'ok'
                    );
                  }
                }
              }
            }
            return;
          }
          if (action === 'save-export-path-confirm') {
            handled = true;
            const sc = actEl.getAttribute('data-scope') || 'export';
            const saved = st.lastSavedFile[sc];
            const hl = st.headlessSaveAs[sc];
            const targetPath = String(hl?.targetPath || '').trim();
            if (!targetPath) {
              setSectionMsg(sc, L('errFilePathRequired'), 'err');
              return;
            }
            const res = await postJson('/api/sync/exports/save-as', {
              sourceFileName: saved?.fileName || '',
              suggestedName: saved?.fileName || 'agy-lens-backup.json',
              content: saved?.obj,
              targetPath,
            });
            if (res?.filePath) {
              delete st.headlessSaveAs[sc];
              setSectionMsg(sc, L('msgSavedAsPath', { path: res.filePath }), 'ok');
            }
            return;
          }
          if (action === 'save-export-copy-content') {
            handled = true;
            const sc = actEl.getAttribute('data-scope') || 'export';
            const saved = st.lastSavedFile[sc];
            if (saved?.obj != null) {
              const text = typeof saved.obj === 'string' ? saved.obj : JSON.stringify(saved.obj, null, 2);
              await copyText(text).catch(() => {});
              setSectionMsg(sc, L('msgContentCopied'), 'ok');
            }
            return;
          }
          if (action === 'save-export-browser') {
            handled = true;
            const sc = actEl.getAttribute('data-scope') || 'export';
            const saved = st.lastSavedFile[sc];
            const hl = st.headlessSaveAs[sc];
            if (saved?.obj) {
              const inIframe = (() => {
                try {
                  return window.self !== window.top;
                } catch {
                  return true;
                }
              })();
              const out = await saveExportViaBrowser(saved.obj, saved.fileName || 'agy-lens-backup.json');
              if (!out?.cancelled) {
                const hostPath = hl?.currentPath || saved.filePath || saved.fileName || '';
                if (out.mode === 'picker') {
                  delete st.headlessSaveAs[sc];
                  setSectionMsg(sc, L('msgSavedPicker', { name: out.fileName }), 'ok');
                } else if (inIframe) {
                  setSectionMsg(sc, L('msgWebviewDownloadHint', { path: hostPath }), 'warn');
                } else {
                  delete st.headlessSaveAs[sc];
                  setSectionMsg(sc, L('msgBrowserDownloadHint', { path: hostPath }), 'ok');
                }
              }
            }
            return;
          }
          if (action === 'save-export-path-cancel') {
            handled = true;
            const sc = actEl.getAttribute('data-scope') || 'export';
            delete st.headlessSaveAs[sc];
            return;
          }
          if (action === 'gen-export-pass') {
            handled = true;
            const alphabet = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
            const bytes = new Uint8Array(16);
            if (window.crypto?.getRandomValues) {
              window.crypto.getRandomValues(bytes);
            } else {
              for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
            }
            let raw = '';
            for (let i = 0; i < bytes.length; i++) raw += alphabet[bytes[i] % alphabet.length];
            st.exportPassphrase = `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
            st.exportPassVisible = true;
            st.exportPassCopied = false;
            setSectionMsg('export', L('msgExportPassGen'), 'ok');
            return;
          }
          if (action === 'copy-export-pass') {
            handled = true;
            if (st.exportPassphrase) {
              await copyText(st.exportPassphrase).catch(() => {});
              st.exportPassCopied = true;
              setSectionMsg('export', L('msgExportPassCopied'), 'ok');
              setTimeout(() => {
                st.exportPassCopied = false;
                if (state.settingsOpen) renderSettings();
              }, 2000);
            }
            return;
          }
          if (action === 'follow-migration') {
            handled = true;
            const noticeId = actEl.getAttribute('data-notice-id') || st.status?.pendingMigrationNotice?.noticeId || '';
            st.busyAction = 'follow-migration';
            setSectionMsg('top', '');
            renderMainMigrationBanner();
            if (state.settingsOpen) renderSettings();
            const res = await postJson('/api/sync/migration/follow', {
              noticeId,
              passphrase: st.draftPassphrase || '',
            });
            setSectionMsg('top', L('msgMigrationFollowed', { name: res.followedTo || '' }), 'ok');
            const freshStatus = await fetchSyncStatus({ silent: true });
            const newActiveProf = (freshStatus?.profiles || []).find((p) => p.isActive);
            if (newActiveProf) {
              st.editingProfileId = newActiveProf.id;
              st.draftProfileName = newActiveProf.name || '';
              st.draftType = newActiveProf.store?.type || st.draftType;
              st.draftPreset = newActiveProf.store?.preset || st.draftType;
              st.draftFields = { ...(newActiveProf.store || {}) };
            }
            await refreshAll();
            return;
          }
          if (action === 'dismiss-migration') {
            handled = true;
            await postJson('/api/sync/migration/dismiss', {});
            setSectionMsg('top', L('msgMigrationDismissed'), 'ok');
            await fetchSyncStatus({ silent: true });
            return;
          }
          if (action === 'quick-sync-now') {
            handled = true;
            const fromModal = actEl.getAttribute('data-origin') === 'modal';
            st.busyAction = 'quick-sync-now';
            if (fromModal) st.devicesModalMsg = null;
            else setSectionMsg('top', '');
            renderDeviceScopePill();
            if (state.settingsOpen) renderSettings();
            if (st.devicesModalOpen) renderDevicesModal();
            try {
              const res = await postJson('/api/sync/now', {});
              const issueCount = (res.pull?.results || []).filter((r) => r && (r.forkDetected || r.error)).length;
              let okText;
              let tone = 'ok';
              if (res.pull?.autoFollowedMigration) {
                okText = L('msgAutoFollowed', {
                  name: res.pull.autoFollowedMigration.toName || res.pull.autoFollowedMigration.toBinding || '',
                  seq: res.push?.seq || res.pull.autoFollowedMigration.push?.seq || '-',
                });
              } else if (res.pull?.autoFollowError) {
                okText = L('msgAutoFollowFallback', {
                  name: st.status?.pendingMigrationNotice?.toName || '',
                  err: localizeSyncError(res.pull.autoFollowError),
                });
                tone = 'warn';
              } else if (issueCount > 0) {
                okText = L('msgSyncedWarn', { seq: res.push?.seq || '-', issues: issueCount });
                tone = 'err';
              } else {
                okText = L('msgSyncedOk', { seq: res.push?.seq || '-', peers: res.pull?.peersProcessed ?? 0 });
              }
              if (fromModal) st.devicesModalMsg = { text: okText, tone };
              else setSectionMsg('top', okText, tone);
              const freshAfterSync = await fetchSyncStatus({ silent: true });
              if (res.pull?.autoFollowedMigration) {
                const newAct = (freshAfterSync?.profiles || []).find((p) => p.isActive);
                if (newAct) {
                  st.editingProfileId = newAct.id;
                  st.draftProfileName = newAct.name || '';
                  st.draftType = newAct.store?.type || st.draftType;
                  st.draftPreset = newAct.store?.preset || st.draftType;
                  st.draftFields = { ...(newAct.store || {}) };
                }
              }
              if (st.devicesModalOpen) await loadDevicesData();
              await refreshAll();
            } catch (syncErr) {
              const locMsg = localizeSyncError(syncErr);
              if (fromModal) st.devicesModalMsg = { text: locMsg, tone: 'err' };
              else setSectionMsg('top', locMsg, 'err');
            }
            return;
          }
          if (action === 'peer-op') {
            handled = true;
            const machineId = actEl.getAttribute('data-id');
            const op = actEl.getAttribute('data-op');
            st.busyAction = `peer-op:${machineId}`;
            st.peerMenuOpenId = '';
            st.confirmRemoteDeleteId = '';
            setSectionMsg('peers', '');
            renderSettings();
            await postJson('/api/sync/peer', { machineId, action: op });
            setSectionMsg('peers', L('msgPeerOpOk'), 'ok');
            await fetchSyncStatus({ silent: true });
            await refreshAll();
            return;
          }
          if (action === 'rotate-key') {
            handled = true;
            st.busyAction = 'rotate-key';
            setSectionMsg('rotate', '');
            renderSettings();
            const res = await postJson('/api/sync/rotate-key', { newPassphrase: st.rotatePassphrase });
            st.rotatePassphrase = '';
            if (res?.recoveryKey) {
              st.recoveryCard = {
                recoveryKey: res.recoveryKey,
                syncGroupId: res.syncGroupId || '',
                keyEpoch: res.keyEpoch || 1,
                fileName: res.fileName || 'agy-lens-recovery.txt',
                cardText: res.cardText || res.recoveryKey,
                origin: 'rotate',
              };
              st.recoveryCopied = false;
              delete st.lastSavedFile.recovery;
            }
            setSectionMsg('rotate', L('msgKeyRotated', { epoch: res.keyEpoch }), 'ok');
            await fetchSyncStatus({ silent: true });
            return;
          }
          if (action === 'reveal-recovery-key') {
            handled = true;
            st.busyAction = 'reveal-recovery-key';
            setSectionMsg('rotate', '');
            renderSettings();
            const res = await postJson('/api/sync/recovery-key', {});
            st.recoveryCard = {
              recoveryKey: res.recoveryKey,
              syncGroupId: res.syncGroupId || '',
              keyEpoch: res.keyEpoch || 1,
              fileName: res.fileName || 'agy-lens-recovery.txt',
              cardText: res.cardText || res.recoveryKey,
              origin: 'rotate',
            };
            st.recoveryCopied = false;
            delete st.lastSavedFile.recovery;
            renderSettings();
            return;
          }
          if (action === 'copy-recovery-key' && st.recoveryCard?.recoveryKey) {
            handled = true;
            try {
              await navigator.clipboard.writeText(st.recoveryCard.recoveryKey);
              st.recoveryCopied = true;
              renderSettings();
              setTimeout(() => {
                st.recoveryCopied = false;
                renderSettings();
              }, 2000);
            } catch {
              // ignore clipboard restriction
            }
            return;
          }
          if (action === 'save-recovery-card' && st.recoveryCard?.cardText) {
            handled = true;
            const saved = await saveExportFile(
              st.recoveryCard.cardText,
              st.recoveryCard.fileName || 'agy-lens-recovery.txt',
              'recovery'
            );
            if (!saved?.cancelled) {
              setSectionMsg('recovery', L('msgRecoverySaved', { path: saved?.filePath || saved?.fileName || '' }), 'ok');
            }
            renderSettings();
            return;
          }
          if (action === 'dismiss-recovery-card') {
            handled = true;
            st.recoveryCard = null;
            st.recoveryCopied = false;
            delete st.lastSavedFile.recovery;
            renderSettings();
            return;
          }
          if (action === 'toggle-reset-group') {
            handled = true;
            st.resetGroupOpen = !st.resetGroupOpen;
            if (!st.resetGroupOpen) {
              st.resetGroupConfirm = false;
              st.resetGroupPassphrase = '';
            }
            renderSettings();
            return;
          }
          if (action === 'jump-reset-group') {
            handled = true;
            st.sectionCollapsed = false;
            st.openAccordion = 'peers';
            st.resetGroupOpen = true;
            renderSettings();
            return;
          }
          if (action === 'reset-group') {
            handled = true;
            st.busyAction = 'reset-group';
            setSectionMsg('reset-group', '');
            renderSettings();
            const res = await postJson('/api/sync/reset-group', {
              newPassphrase: st.resetGroupPassphrase,
              rememberMasterKey: st.draftRememberKey !== false,
              cleanRemote: true,
              confirm: Boolean(st.resetGroupConfirm),
            });
            st.resetGroupPassphrase = '';
            st.resetGroupConfirm = false;
            st.resetGroupOpen = false;
            if (res?.recoveryKey) {
              st.recoveryCard = {
                recoveryKey: res.recoveryKey,
                syncGroupId: res.status?.config?.syncGroupId || '',
                keyEpoch: res.status?.config?.keyEpoch || 1,
                fileName: res.fileName || 'agy-lens-recovery.txt',
                cardText: res.cardText || res.recoveryKey,
                origin: 'rotate',
              };
              st.recoveryCopied = false;
              delete st.lastSavedFile.recovery;
            }
            setSectionMsg(
              'reset-group',
              L('msgGroupReset', { cleaned: res.cleanedObjects ?? 0, seq: res.push?.seq ?? 1 }),
              'ok'
            );
            await fetchSyncStatus({ silent: true });
            await refreshAll();
            return;
          }
          if (action === 'pairing-export') {
            handled = true;
            st.busyAction = 'pairing-export';
            setSectionMsg('pair-export', '');
            delete st.lastSavedFile['pair-export'];
            renderSettings();
            st.pairingExport = await postJson('/api/sync/pairing/export', { ttlMinutes: 15 });
            setSectionMsg('pair-export', L('msgPairGenerated'), 'ok');
            return;
          }
          if (action === 'download-pairing' && st.pairingExport?.profile) {
            handled = true;
            const saved = await saveExportFile(st.pairingExport.profile, 'agy-lens.agylens-profile', 'pair-export');
            if (!saved?.cancelled) {
              setSectionMsg(
                'pair-export',
                saved.mode === 'picker'
                  ? L('msgSavedPicker', { name: saved.fileName })
                  : saved.mode === 'local'
                    ? L('msgSavedToPath', { path: saved.filePath })
                    : L('msgExported'),
                'ok'
              );
            }
            return;
          }
          if (action === 'copy-pairing-code' && st.pairingExport?.pairingCode) {
            handled = true;
            await copyText(st.pairingExport.pairingCode).catch(() => {});
            setSectionMsg('pair-export', L('msgPairCopied'), 'ok');
            return;
          }
          if (action === 'pairing-preview') {
            handled = true;
            st.busyAction = 'pairing-preview';
            setSectionMsg('pair-join', '');
            renderSettings();
            if (!st.pairingFileObj && st.pairingPathInput.trim()) {
              const loaded = await postJson('/api/sync/files/read-local', {
                filePath: st.pairingPathInput.trim(),
                kind: 'pairing',
              });
              st.pairingFileObj = loaded.data;
              st.pairingFileName = loaded.fileName || st.pairingPathInput.trim();
              st.pairingPathInput = loaded.filePath || st.pairingPathInput.trim();
            }
            const code = st.pairingWords.map((w) => w.trim()).filter(Boolean).join('-');
            st.pairingPreview = await postJson('/api/sync/pairing/preview', {
              profile: st.pairingFileObj,
              pairingCode: code,
            });
            return;
          }
          if (action === 'pairing-join') {
            handled = true;
            st.busyAction = 'pairing-join';
            setSectionMsg('pair-join', '');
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
            st.pairingFileName = '';
            st.pairingPathInput = '';
            st.pairingWords = ['', '', '', '', '', ''];
            setSectionMsg('pair-join', L('msgPairJoined'), 'ok');
            await fetchSyncStatus({ silent: true });
            await refreshAll();
            return;
          }
          if (action === 'ssh-preview' || action === 'ssh-run') {
            handled = true;
            st.busyAction = action;
            setSectionMsg('ssh', '');
            renderSettings();
            const res = await postJson('/api/sync/bootstrap/ssh', {
              target: st.sshTarget,
              dryRun: action === 'ssh-preview',
              acceptNewHostKey: st.sshAcceptNew,
            });
            st.sshPreview = res;
            if (action === 'ssh-run') {
              const nm = res.displayName || res.machineId;
              if (res.skipped && res.reason === 'self') {
                setSectionMsg('ssh', L('msgImportSelfSkipped', { name: nm }), 'ok');
              } else if (res.skipped && res.upToDate) {
                setSectionMsg('ssh', L('msgImportUpToDate', { name: nm }), 'ok');
              } else if (res.skipped) {
                setSectionMsg('ssh', localizeSyncError(res.reason || 'Skipped'), 'warn');
              } else {
                setSectionMsg('ssh', L('msgSshPulled', { name: nm }), 'ok');
              }
              await fetchSyncStatus({ silent: true });
              await refreshAll();
            }
            return;
          }
          if (action === 'export-enc' || action === 'export-plain') {
            handled = true;
            st.busyAction = action;
            setSectionMsg('export', '');
            delete st.lastSavedFile.export;
            renderSettings();
            const plain = action === 'export-plain';
            const res = await postJson('/api/sync/export', {
              plaintext: plain,
              passphrase: st.exportPassphrase,
            });
            const saved = await saveExportFile(
              res.bundle,
              plain ? 'agy-lens-backup.json' : 'agy-lens-backup.agylens',
              'export'
            );
            if (!saved?.cancelled) {
              setSectionMsg(
                'export',
                saved.mode === 'picker'
                  ? L('msgSavedPicker', { name: saved.fileName })
                  : saved.mode === 'local'
                    ? L('msgSavedToPath', { path: saved.filePath })
                    : L('msgExported'),
                'ok'
              );
            }
            return;
          }
          if (action === 'import-dry' || action === 'import-apply') {
            handled = true;
            st.busyAction = action;
            setSectionMsg('import', '');
            renderSettings();
            if (!st.importBundleObj && st.importPathInput.trim()) {
              const loaded = await postJson('/api/sync/files/read-local', {
                filePath: st.importPathInput.trim(),
                kind: 'import',
              });
              st.importBundleObj = loaded.data;
              st.importFileName = loaded.fileName || st.importPathInput.trim();
              st.importPathInput = loaded.filePath || st.importPathInput.trim();
            }
            const res = await postJson('/api/sync/import', {
              bundle: st.importBundleObj,
              passphrase: st.importPassphrase,
              dryRun: action === 'import-dry',
            });
            st.importPreview = res;
            if (action === 'import-apply') {
              const nm = res.displayName || res.machineId;
              if (res.skipped && res.reason === 'self') {
                setSectionMsg('import', L('msgImportSelfSkipped', { name: nm }), 'ok');
              } else if (res.skipped && res.upToDate) {
                setSectionMsg('import', L('msgImportUpToDate', { name: nm }), 'ok');
              } else if (res.skipped) {
                setSectionMsg('import', localizeSyncError(res.reason || 'Skipped'), 'warn');
              } else {
                setSectionMsg('import', L('msgImported', { name: nm }), 'ok');
              }
              await fetchSyncStatus({ silent: true });
              await refreshAll();
            }
            return;
          }
        } catch (err) {
          handled = true;
          const locMsg = localizeSyncError(err);
          const extraHint =
            (action === 'activate-profile' || action === 'migrate-profile') && /passphrase|口令/i.test(locMsg)
              ? ` ${L('msgNeedPassForActivate')}`
              : '';
          setSectionMsg(msgScope, `${locMsg}${extraHint}`, 'err');
        } finally {
          if (handled) {
            st.busyAction = '';
            renderDeviceScopePill();
            renderMainMigrationBanner();
            if (state.settingsOpen) renderSettings();
            if (st.devicesModalOpen) renderDevicesModal();
          }
        }
      });

      document.addEventListener('input', (ev) => {
        const el = ev.target;
        const savePathScope = el.getAttribute?.('data-sync-save-path-input');
        if (savePathScope) {
          if (!st.headlessSaveAs[savePathScope]) st.headlessSaveAs[savePathScope] = { targetPath: '', currentPath: '' };
          st.headlessSaveAs[savePathScope].targetPath = el.value;
          return;
        }
        const field = el.getAttribute?.('data-sync-field');
        if (field) {
          st.draftFields[field] = el.value;
          if (field === 'rootPath') delete st.draftFields._autoRootPath;
          return;
        }
        const inp = el.getAttribute?.('data-sync-input');
        if (inp) {
          if (inp === 'profileName') st.draftProfileName = el.value;
          else if (inp === 'passphrase') st.draftPassphrase = el.value;
          else if (inp === 'unlockPass') st.draftUnlockPass = el.value;
          else if (inp === 'machineName') st.draftMachineName = el.value;
          else if (inp === 'sshTarget') {
            st.sshTarget = el.value;
            const dis = isReadOnlyMode() || isAnyBusy() || !st.sshTarget.trim();
            document.querySelectorAll('[data-sync-action="ssh-preview"], [data-sync-action="ssh-run"]').forEach((b) => {
              b.disabled = dis;
            });
          }
          else if (inp === 'exportPassphrase') {
            st.exportPassphrase = el.value;
            st.exportPassCopied = false;
            const copyBtn = el.closest('.sync-inline-row')?.querySelector('[data-sync-action="copy-export-pass"]');
            if (copyBtn) copyBtn.disabled = isReadOnlyMode() || !st.exportPassphrase;
          }
          else if (inp === 'importPassphrase') st.importPassphrase = el.value;
          else if (inp === 'pairingPathInput') {
            st.pairingPathInput = el.value;
            st.pairingFileObj = null;
            st.pairingPreview = null;
            const hasPath = Boolean(st.pairingPathInput.trim());
            const roNow = isReadOnlyMode() || isAnyBusy();
            const loadBtn = el.closest('.sync-file-path-row')?.querySelector('[data-sync-action="load-file-path"]');
            if (loadBtn) loadBtn.disabled = roNow || !hasPath;
            const prevBtn = document.querySelector('[data-sync-action="pairing-preview"]');
            if (prevBtn) prevBtn.disabled = roNow || (!st.pairingFileObj && !hasPath);
          }
          else if (inp === 'importPathInput') {
            st.importPathInput = el.value;
            st.importBundleObj = null;
            st.importPreview = null;
            const hasPath = Boolean(st.importPathInput.trim());
            const roNow = isReadOnlyMode() || isAnyBusy();
            const loadBtn = el.closest('.sync-file-path-row')?.querySelector('[data-sync-action="load-file-path"]');
            if (loadBtn) loadBtn.disabled = roNow || !hasPath;
            document.querySelectorAll('[data-sync-action="import-dry"], [data-sync-action="import-apply"]').forEach((b) => {
              b.disabled = roNow || (!st.importBundleObj && !hasPath);
            });
          }
          else if (inp === 'rotatePassphrase') st.rotatePassphrase = el.value;
          else if (inp === 'resetGroupPassphrase') st.resetGroupPassphrase = el.value;
          return;
        }
        const wIdx = el.getAttribute?.('data-sync-word');
        if (wIdx != null) {
          const idx = Number(wIdx);
          const parts = String(el.value || '').trim().split(/[\s,-]+/).filter(Boolean);
          if (parts.length > 1) {
            for (let i = 0; i < 6; i++) {
              st.pairingWords[i] = parts[i] || '';
            }
            // Update all 6 word boxes in-place without tearing down Settings DOM (zero scroll jump!)
            const grid = el.closest('.sync-word-grid');
            if (grid) {
              grid.querySelectorAll('[data-sync-word]').forEach((box) => {
                const bi = Number(box.getAttribute('data-sync-word'));
                if (Number.isInteger(bi) && bi >= 0 && bi < 6) {
                  box.value = st.pairingWords[bi] || '';
                }
              });
              const lastIdx = Math.min(5, parts.length - 1);
              const lastBox = grid.querySelector(`[data-sync-word="${lastIdx}"]`);
              if (lastBox) lastBox.focus({ preventScroll: true });
            }
          } else {
            st.pairingWords[idx] = el.value;
          }
        }
      });

      document.addEventListener('change', async (ev) => {
        const el = ev.target;
        const inp = el.getAttribute?.('data-sync-input');
        if (
          inp === 'shareRemoteProfiles' ||
          inp === 'shareRemoteCredentials' ||
          inp === 'autoFollowMigration' ||
          inp === 'syncPreferences'
        ) {
          if (isReadOnlyMode()) return;
          const payload =
            inp === 'shareRemoteProfiles'
              ? { shareRemoteProfiles: Boolean(el.checked) }
              : inp === 'shareRemoteCredentials'
                ? { shareRemoteCredentials: Boolean(el.checked) }
                : inp === 'autoFollowMigration'
                  ? { autoFollowMigration: Boolean(el.checked) }
                  : { syncPreferences: Boolean(el.checked) };
          setSectionMsg('share-prefs', '');
          try {
            await postJson('/api/sync/config', payload);
            setSectionMsg('share-prefs', L('msgSharePrefsSaved'), 'ok');
            await fetchSyncStatus({ silent: true });
          } catch (err) {
            setSectionMsg('share-prefs', localizeSyncError(err), 'err');
            await fetchSyncStatus({ silent: true });
          }
          if (state.settingsOpen) renderSettings();
          return;
        }
        if (inp === 'resetGroupConfirm') {
          st.resetGroupConfirm = Boolean(el.checked);
          renderSettings();
          return;
        }
        if (inp === 'masterEnabled') {
          if (isReadOnlyMode()) {
            el.checked = Boolean(st.status?.config?.enabled);
            return;
          }
          const wantOn = Boolean(el.checked);
          st.busyAction = 'master-toggle';
          setSectionMsg('top', '');
          if (state.settingsOpen) renderSettings();
          try {
            if (!wantOn) {
              await postJson('/api/sync/config', { enabled: false });
              setSectionMsg('top', L('msgMasterDisabled'), 'ok');
            } else {
              const cfg = st.status?.config || {};
              const profiles = st.status?.profiles || [];
              const targetProf =
                profiles.find((p) => p.id === cfg.activeProfileId) ||
                profiles.find((p) => p.id === st.editingProfileId) ||
                profiles[0] ||
                null;
              if (!targetProf && !cfg.store) {
                st.sectionCollapsed = false;
                st.openAccordion = 'store';
                setSectionMsg('store', L('msgNeedRemoteFirst'), 'err');
              } else if (targetProf) {
                await postJson('/api/sync/profiles/activate', {
                  id: targetProf.id,
                  passphrase: st.draftPassphrase,
                  rememberMasterKey: st.draftRememberKey,
                  migrateFromCurrent: false,
                });
                setSectionMsg('top', L('msgMasterEnabled'), 'ok');
              } else {
                await postJson('/api/sync/config', {
                  enabled: true,
                  store: cfg.store,
                  passphrase: st.draftPassphrase,
                  rememberMasterKey: st.draftRememberKey,
                });
                setSectionMsg('top', L('msgMasterEnabled'), 'ok');
              }
            }
            await fetchSyncStatus({ silent: true });
          } catch (err) {
            st.sectionCollapsed = false;
            st.openAccordion = 'store';
            setSectionMsg('store', localizeSyncError(err), 'err');
          } finally {
            st.busyAction = '';
            renderDeviceScopePill();
            if (state.settingsOpen) renderSettings();
          }
          return;
        }
        if (inp === 'rememberKey') {
          st.draftRememberKey = Boolean(el.checked);
          return;
        }
        if (inp === 'sshAcceptNew') {
          st.sshAcceptNew = Boolean(el.checked);
          return;
        }
        if (el.getAttribute?.('data-sync-select') === 'auto-sync') {
          await setAutoSyncMinutes(Number(el.value || 0));
          return;
        }
        const fileKind = el.getAttribute?.('data-sync-file');
        if (fileKind && el.files && el.files[0]) {
          const file = el.files[0];
          try {
            const text = await file.text();
            const parsed = JSON.parse(text);
            if (fileKind === 'pairing') {
              st.pairingFileObj = parsed;
              st.pairingFileName = file.name;
              st.pairingPathInput = '';
              st.pairingPreview = null;
              setSectionMsg('pair-join', '');
            } else if (fileKind === 'import') {
              st.importBundleObj = parsed;
              st.importFileName = file.name;
              st.importPathInput = '';
              st.importPreview = null;
              setSectionMsg('import', '');
            }
            renderSettings();
          } catch {
            setSectionMsg(fileKind === 'pairing' ? 'pair-join' : 'import', L('msgInvalidJson'), 'err');
            renderSettings();
          }
        }
      });

      document.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Enter') return;
        const savePathScope = ev.target?.getAttribute?.('data-sync-save-path-input');
        if (savePathScope) {
          ev.preventDefault();
          const btn = ev.target.closest?.('.sync-save-path-row')?.querySelector('[data-sync-action="save-export-path-confirm"]');
          if (btn && !btn.disabled) btn.click();
          return;
        }
        const kind = ev.target?.getAttribute?.('data-sync-path-kind');
        if (!kind) return;
        ev.preventDefault();
        const btn = ev.target.closest?.('.sync-file-path-row')?.querySelector('[data-sync-action="load-file-path"]');
        if (btn && !btn.disabled) btn.click();
      });
    }

    bindEvents();

    return {
      fetchSyncStatus,
      renderSettingsSyncSection,
      renderDeviceScopePill,
      openDevicesModal,
      setAutoSyncMinutes,
      getActivePeers,
      getPriorityWarning,
      L,
      getStatus: () => st.status,
    };
  }

  M.createSyncUi = createSyncUi;
})();
