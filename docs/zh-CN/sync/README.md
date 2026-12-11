# AGY Lens 多设备同步 — 架构总览、各云端实测对比与选型指南

[English Docs](../../sync/README.md) · 分后端独立教程：[Cloudflare R2 / S3](../../sync/cloudflare-r2.md) · [WebDAV（坚果云 / InfiniCLOUD / Nextcloud）](../../sync/webdav.md) · [本地同步盘目录](../../sync/local-folder.md) · [GitHub 私有仓库](../../sync/github.md) · [自建 HTTP / sync-hub](../../sync/self-hosted.md)

AGY Lens 多设备同步采用 **本地优先、零外部依赖、端到端加密（E2EE）** 设计（`scrypt` + 分片级 `HKDF-SHA256` + 带 AAD 域绑定的 `AES-256-GCM`）。每台机器仅向自己专属的 `machines/<machine_id>/` 前缀写入不可变内容寻址分片（`<= 512 KiB`），读取时原子合并多端数据。

<p align="center">
  <img src="../../../assets/screenshots/zh-CN/sync-architecture.png" alt="多设备零知识同步全景架构与隐私边界" width="100%" />
</p>

<p align="center">
  <img src="../../../assets/screenshots/zh-CN/sync-providers.png" alt="自带存储（BYOS）全栈云端、本地网盘与自建同步后端生态" width="100%" />
</p>

---

## 1. 存储分类与常用服务商横向对比

### 分类总览

| 类别 | 常用服务商 | 协议能力与特性 | 配置难度 | 最适合场景 |
|---|---|---|---|---|
| **对象存储 (`s3`)** | **Cloudflare R2**、AWS S3、Backblaze B2、MinIO | 完整分页列表、原生 `If-Match`/`If-None-Match` 条件锁、6 路并发、零脏 commit | 中（建桶 + 生成 API 令牌） | **综合最佳的三端主力云端（Win + Linux + macOS）** |
| **WebDAV (`webdav`)** | **坚果云**、**InfiniCLOUD**、Nextcloud、Alist | Basic/Bearer 认证、2–3 路保守并发、目录缓存防限流、无原生 `If-Match` 锁 | 低（仅应用密码，无需装客户端） | **国内免代理直连主力/备用（坚果云）** 或个人 NAS |
| **本地同步盘 (`fs`)** | **Google Drive**、**OneDrive**、**iCloud**、Dropbox | 不可变 `gens/gen-<seq>-<hash>.enc` 防网盘冲突副本、零云端密钥 | 最低（自动探测本机路径） | **纯桌面端多机用户**（无头 Linux 服务器通常未装桌面云盘） |
| **Git 托管 (`github`)** | **GitHub 私有仓库**（`gh` CLI 或细粒度 PAT） | Git Data API 单 commit 原子批量提交 (`putBatch`)、分支 ref 条件更新 | 低（`gh` CLI 可一键建私仓） | 偏好 Git 历史审计的开发者；**不推荐高频同步主力**（会不断产生 commit 且延迟较高） |
| **自建 HTTP (`http`)** | 内置 `agy-lens sync-hub`、Cloudflare Worker + R2 | 完整条件写锁 + 6 路并发 | 中（需自备 VPS / NAS / Worker） | 完全数据主权、内网 / Tailscale 私有同步 |
| **离线 / 一次性引导** | SSH 一次性拉取 (`--from-ssh`)、`.agylens` 加密备份 | 无需任何云端存储、自带防回滚校验 | 最低 | 隔离环境迁移、从远端 GPU/开发机首次冷启动拉取 |

---

### 三端真实环境实测数据对比

> **测试口径与方法**：于 **2026-12-08 ~ 09** 在三台真实物理机上并发实测：
> - **Windows**：主力台式/笔记本（`XKP-Y9000P`，中国大陆网络 + 本地代理）
> - **Linux**：无头 GPU 服务器（`k8s-gpu`，中国大陆机房）
> - **macOS**：笔记本（`MacBook`，中国大陆网络）
> - **测试负载**：先执行 `testConnection()` 测建连，再按各适配器真实并发参数（`s3`: 6 路、`webdav`: 2 写 3 读、`github`: `putBatch` 原子提交）执行 **5 个 6 KiB 并发写入 + 5 个 6 KiB 并发读取**（等同一次完整的首次快照同步），测完立即清理临时对象。

| 服务商 | 免费额度 | Windows（建连 / 5写+5读） | Linux `k8s-gpu`（建连 / 5写+5读） | macOS（建连 / 5写+5读） | 实测结论与避坑要点 |
|---|---|---|---|---|---|
| **Cloudflare R2 (`s3`)** | **10 GB 存储**，每月 100 万次写 / 1000 万次读，**免流量费** | **0.79s** / **2.77s**（写 2.01s + 读 0.76s） | **1.26s** / **1.67s**（写 0.85s + 读 0.82s） | **1.64s** / **4.57s**（写 3.11s + 读 1.46s） | **三端综合第一（强烈推荐主力）**。协议能力最强（原生条件写锁 + 完整列表 + 6 路并发），无 commit 污染；内置 SigV4 重签名重试后三端稳定秒连。 |
| **坚果云 (`webdav`)** | 免费版（月上传 1 GB，约 600 次/30 分钟限流） | **1.03s** / **3.07s**（写 1.57s + 读 1.50s） | **0.14s** / **0.19s**（写 0.13s + 读 0.06s） | **1.76s** / **5.02s**（写 2.50s + 读 2.51s） | **国内免代理最快方案**（大陆服务器实测 0.19s！），非常适合做主力或 R2 的热备用。**避坑**：URL 请务必填 `https://dav.jianguoyun.com/dav/我的坚果云/` + 前缀 `agy-lens-sync`，不要直接建在 `/dav/` 根下（坚果云禁止 WebDAV API 删除顶层同步文件夹）。 |
| **InfiniCLOUD (`webdav`)** | **20 GB+ 免费**（日本节点） | 7.00s / **2.69s**（写 1.68s + 读 1.00s） | 5.86s / **3.12s**（写 1.59s + 读 1.53s） | 12.53s / **7.49s**（写 4.53s + 读 2.96s） | 空间大、建连后读写较稳，但首次 `PROPFIND` 握手偏慢（6–12s），适合作为第三备用远端。注意重新生成应用密码会令旧设备失效。 |
| **GitHub 私有仓库 (`github`)** | 无限私有仓库 | 1.53s / 约 **10.7s**（含索引+拉+原子推） | 约 1.5s / 约 **10s** | 需 PAT 或重登 `gh` | 升级 Git Data API `putBatch` 后已从旧版 ~28s（18 次串行请求）提速至 ~10s（单次原子 commit），但长期高频同步会不断产生 commit，**已取消默认推荐标志**，更适合做低频归档。 |
| **Google Drive / OneDrive / iCloud (`fs`)** | 随云盘套餐 | 本机写 **0.13s**（GDrive）/ **0.01s**（OneDrive） | 无桌面客户端 | 本机写（自动识别 `iCloud`） | 本机写入毫秒级，实际跨机延迟取决于系统云盘客户端同步速度。建议对同步目录开启「始终保留在此设备上」避免云端占位符阻塞。 |
| **自建 `sync-hub` (`http`)** | 免费（自备机器） | 局域网 <50ms | 局域网 <50ms | 局域网 <50ms | 完整条件锁 + 6 路并发；公网暴露请前置 Caddy/Nginx HTTPS 反代。 |

### 一句话选型建议
- **Windows + Linux + macOS 三端日常主力**：首选 **Cloudflare R2**，并顺手把 **坚果云** 存为备用远端，随时可一键切换或迁移。
- **完全不想碰代理（纯国内直连）**：首选 **坚果云 WebDAV**。
- **只有 Windows + macOS 桌面端、不想管任何密钥**：直接用 **Google Drive / OneDrive / iCloud 本地同步目录**。

---

## 2. 隐私边界与同步组共享配置

### 会同步什么 vs 永不上传什么
- **会同步（端到端加密）**：
  - 共享账号目录（名称、颜色、备注、邮箱、等级）与账号合并墓碑
  - 配额锚点（5h / 每周额度校准）与全局重置点
  - 匿名化用量汇总（近期 1 分钟 / 历史 1 小时按模型与额度池聚合的 token 计数，并附带自定义非 200k 长上下文阈值拆分以保证跨端等价费用一致）
  - *（可选：结构默认开启，**凭据默认关闭**）* 云端远端配置清单（`s3`、`webdav`、`http`、`github` 模板）与删除墓碑，让多台设备自动保持一致的备用云端列表。
  - *（可选，**默认关闭**）* 跨设备用户偏好与自定义模型定价（`user_prefs` 分片，可在设置页或 `agy-lens sync set --sync-prefs on|off` 开启）：同步界面语言、模块开关与排序、展示与观测台指标、额度校准与估算策略、自动对齐冷却/消费门槛、自动切号开关及单模型自定义单价覆写（含永久删除墓碑）。采用三态防覆盖合并，确保本机手动修改不会被其他设备的旧默认值盖掉，同时把 OS/本机环境相关项（如桌面端联动策略、CLI 路径、监听/探测开关、数据源、伴随小窗与面板折叠态）严格留在本机。
- **永不上传**：
  - 对话提示词/回复正文、对话标题、会话 ID、工作区路径、文件名、原始 `turns` 明细、本机 `account_switches` 切号时间线、以及 Antigravity OAuth 凭据。
  - 本地同步盘目录路径（`type: 'fs'`）与本机 `gh_cli` 登录态。
  - 离线 `.agylens` / `.json` 备份包与 SSH 引导输出**结构上永远不会包含**云端远端配置或云端凭据。

### 信任模型与安全须知
- **防云端服务商**：端到端加密保证 Cloudflare / 坚果云 / GitHub 永远只能看到密文。
- **同组设备信任边界**：端到端加密**无法防范同组内已被攻破的设备**（因为已解锁设备都持有同步组主密钥）。因此：
  - **「同时加密同步云端凭据」默认关闭**，仅建议在全部为本人信任的自有设备时手动开启。
  - 从对端导入的任何云端配置都会经过**纯静态防 SSRF 校验**（拒绝 `fs`、非 HTTPS、URL 内嵌账密、loopback、内网私网段及 `169.254.169.254` 云元数据 IP），且永不自动发起连接。
  - 主力远端迁移通告（`migratedTo`）**默认绝不静默切换**：面板会在**主页面顶部**、**顶部设备下拉菜单**及**设置 → 多设备同步**同步显示迁移横幅，展示完整目标地址并经你点击「一键跟随切换」、校验目标 `meta.json` 同步组与 HMAC 后才会切换并自动完成 `pull + push`。若全部设备均为本人信任的自有主机或无头服务器，可在设置中按需开启 **「发现同组迁移时自动跟随」（默认关闭）**，开启后仍强制执行全套公网 HTTPS 防 SSRF 与 HMAC 校验，若缺凭据或校验失败会自动安全回退为手动确认横幅。
  - 若有设备丢失或疑似泄露：请**同时吊销各云端存储的 API 密钥/应用密码 + 在可信设备上轮换同步口令**。

---

## 3. 密钥丢失 3 层容错机制

即使采用零知识端到端加密，忘记口令也有完整的 3 层防呆与恢复兜底：

1. **第 1 层：紧急恢复密钥（`AGYRK-1-...`）**
   - 采用 Crockford Base32 编码（不区分大小写、容忍连字符与换行、附带 4 字节 HMAC 防篡改校验）。
   - 首次建组、轮换口令或云端重置后自动生成，也可随时在 **设置 → 多设备同步 → 设备管理与安全 → 查看 / 导出恢复密钥**（或 `agy-lens sync recovery-key --out recovery.txt`）保存到本地加密盘或密码管理器。
   - 忘记口令时，把 `AGYRK-1-...` 直接粘贴到任意 **解锁** 或 **口令** 输入框即可解锁，随后立刻轮换新口令。
2. **第 2 层：任意一台已解锁设备免旧口令轮换**
   - 只要还有 1 台勾选了「本机记住派生密钥」的已解锁设备，直接输入新口令点击 **轮换口令**（`agy-lens sync rotate-key`）即可无缝升级 `keyEpoch`，无需回忆旧口令。
3. **第 3 层：终极兜底——一键重置云端同步组（保留本机历史）**
   - 哪怕所有设备全锁且未保存恢复密钥，也可点击 **忘记口令？重置云端同步组**（或 `agy-lens sync reset-group --new-passphrase-env NEW_PASS --confirm`）。
   - 自动备份本机 SQLite 数据库与旧配置 → 清理云端不可解密的旧密文 → 以新口令重建全新同步组并立即把 100% 本机历史推送上去（**绝不丢失本机数据**）。

---

## 4. 四种接入、迁移与流转工作流

<p align="center">
  <img src="../../../assets/screenshots/zh-CN/sync-workflows.png" alt="四种跨设备同步、迁移与冷启动方式对比" width="100%" />
</p>

### 4.1 多远端切换：「迁移至此」vs「独立启用」
- **迁移至此（默认主操作）**：适合将整个同步组从旧云端搬迁到新云端。会先从旧远端尽力 `pull()` 兜底、保留原 `syncGroupId` 与主密钥推送到新远端，并在旧远端写入签名加密的 `migration_notice.enc`，让其他机器下次同步时一键校验跟随（或按需开启自动跟随）。
- **独立启用（次操作）**：仅切换本机到目标远端，不通知旧远端设备。若目标为空会初始化独立 `syncGroupId` 并立刻推送本机数据；若多台机器都用同口令独立启用同一目标，则自动组成该新组，未切换的设备仍留在旧远端。
- **共享模式徽章**：`路径仅本机`（FS 本地同步盘，各机独立填挂载目录，仍通过网盘客户端跨机同步加密文件）、`云端共享 · 本机认证`（GitHub `gh_cli`，仓库配置跨机共享，认证复用本机 `gh` 登录态）、`云端共享`（S3/R2、WebDAV、HTTP、GitHub PAT）。

### 4.2 新设备快速接入（10 秒配对）

1. 在已配置好的 **设备 A** 打开 **设置 → 多设备同步 → 新设备快速接入**（或运行 `agy-lens sync pairing-export --out pair.agylens-profile`）。
2. 把 `.agylens-profile` 文件发给 **设备 B**，并分渠道告知 **6 词配对码**（15 分钟自动过期）。
3. 在 **设备 B** 支持**点击选择文件**或**直接粘贴本机路径回车读取**，输入 6 词码先预览核对目标云端地址再点击确认加入（CLI：`agy-lens sync join pair.agylens-profile --code <6词> --approve --remember-key`），用后删除配对文件即可。

### 4.3 无云端 SSH 直拉、离线备份与 Agent CLI

- **SSH 一次性拉取**：在面板「SSH 拉取」填写 `~/.ssh/config` 主机别名即可预览并流式拉取（CLI：`agy-lens sync bootstrap --from-ssh <host> --dry-run`）。
- **离线加密备份导出与导入**：导出支持一键生成 16 位单次加密口令；Windows/macOS 走原生保存弹窗与「打开所在目录」，无头 Linux 自动展开**内联路径另存为**与**一键复制文件内容**；导入同样支持文件选择或直贴路径，且对本机自导幂等跳过。
- **Agent CLI（完整 `--json` 接口）**：
  ```bash
  agy-lens sync status --json
  agy-lens sync now --json
  agy-lens sync set --sync-prefs on --json
  agy-lens sync profile list --json
  agy-lens sync profile activate <name-or-id> --migrate --json
  agy-lens sync pairing-export --out pair.agylens-profile --json
  agy-lens sync recovery-key --out recovery.txt
  ```
