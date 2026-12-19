# 额度监控方案对比、社区风控证据与 AGY Lens 安全边界说明

[English](../quota-safety-and-architecture.md) | **简体中文** · [← 额度对齐与周期校准说明](quota-alignment.md) · [← 返回 README](../../README.zh-CN.md)

社区里经常有用户问：AGY Lens 为什么不直接读本地 OAuth 凭证去直连查额度（从而免装 CLI）、为什么不做输入框 CDP 注入、也不把多账号凭证库和一键切号直接塞进插件本体？

本文客观整理了截至 2026 年 12 月的 Antigravity 生态技术路线、代表开源项目源码实现、Google 官方条款更新及社区公开风控案例，说明 **AGY Lens 为什么划定当前这套「只读、零凭证接触、仅调用官方运行时」的设计边界**。

---

## 1. 五种主流监控与切号技术路线对比

| 技术路线 | 实现原理 | 能获取的数据 | 兼容性与维护成本 | 风险判断 |
|---|---|---|---|---|
| **1. 官方界面 + 官方 `agy` CLI（`usage --json` / `statusLine`）** | 调用未修改的官方 `agy` CLI 或读取用户配置的 `statusLine` JSON | 精确 `5h` / `7d` 分组剩余比例与重置时间；`statusLine` 额外含 `email` 与 `plan_tier` | 官方公开契约，跨 Linux / macOS / Windows 最稳定 | **低（官方合规基线）** |
| **2. 本机回环 LS / Hub 私有 RPC（`GetUserStatus` / `RetrieveUserQuotaSummary`）** | 发现运行中的 IDE `language_server` 或 App 2.0 `daemon/hub_*.json` 回环端口与随机 CSRF token | 直接读 GUI 当前 `email`、`userTier`、AI Credits 与模型/分组配额 | 未公开内部协议；随 App 2.0 / IDE / SSH 版本变化频繁；官方不保证纯内存缓存（可能触发宿主出站请求） | **服务风控未定；维护成本高** |
| **3. CDP 挂载前端 / `app.asar` 补丁** | 连接 Electron 远程调试端口或修改客户端打包文件 | 读取前端 React store、在输入框旁挂载自定义浮层 | 本机安全权限极大（CDP 等价于完整 renderer 执行权限）；补丁随官方更新失效 | **本机安全风险高；修改运行时明确违反 ToS** |
| **4. 抽取 OAuth Token 直连 Google 私有后端 API** | 提取或重新授权 OAuth `refresh_token`，直连 `loadCodeAssist`、`fetchAvailableModels`、`retrieveUserQuotaSummary` | 免 CLI 批量查多账号额度、邮箱与档位 | 需长期托管高敏感刷新令牌，随接口与客户端校验变化 | **高（已被 Google 明确点名标记）** |
| **5. 纯原生多实例目录隔离** | 为不同账号隔离独立数据与凭证环境，全部走官方浏览器原生登录 | 仅解决账号隔离与切换（查额仍需合规数据源） | 跨平台系统凭证库（macOS Keychain / Windows 凭据管理器 / 单实例锁）隔离复杂度高 | **低（前提是彻底隔离且手动操作）** |

---

## 2. 代表性社区开源项目实现盘点

以下均基于公开仓库源码核查（客观陈述机制，不作价值评判）：

- **官方 CLI / 本地 LS 监控与增强类**：
  - [`jlcodes99/cockpit-tools`](https://github.com/jlcodes99/cockpit-tools)（2026-12 `v1.5.10`）：已将已保存账号的额度刷新改为**优先调用官方 `agy usage --json`**（私有后端 API 退为兜底）；同时包含 CDP 输入区胶囊、跨平台多存储切号（`state.vscdb`、Keychain、凭据管理器、Secret Service）以及 Windows 独立目录隔离实例。
  - [`jlcodes99/vscode-antigravity-cockpit`](https://github.com/jlcodes99/vscode-antigravity-cockpit)：IDE 本地模式连回环 LS `GetUserStatus`；授权模式直连 Cloud Code 私有接口。
  - [`infinitex233/AGY-Monitor`](https://github.com/infinitex233/AGY-Monitor) 与 [`AGI-is-going-to-arrive/Antigravity-Context-Window-Monitor`](https://github.com/AGI-is-going-to-arrive/Antigravity-Context-Window-Monitor)：通过扫描本地/SSH 的 LS 与 `daemon/hub_*.json` 读取状态，并提供可选 CDP 覆盖层。源码同时反映出部分 App `≥ 2.33` SSH 路径无法直接免桥接连回环 LS，需借助前端 session cookie。
  - [`WhiteBr1ck/agy-powertools`](https://github.com/WhiteBr1ck/agy-powertools)：通过 CDP 附着 App renderer 读取 React store 与宿主内部服务，并包含本地凭证库与重启切号模块。
- **OAuth 托管切号与反代号池类**：
  - [`lbjlaq/Antigravity-Manager`](https://github.com/lbjlaq/Antigravity-Manager) 与 [`Draculabo/AntigravityManager`](https://github.com/Draculabo/AntigravityManager)：托管 OAuth token 定时（5–10 分钟）直连 Google 私有后端刷额度，并提供兼容 OpenAI/Anthropic 的本地反代号池。
  - [`moon16u/antigravity-account-switcher`](https://github.com/moon16u/antigravity-account-switcher)：不做远端私有查额，采用官方登录后加密存档与冷切重启。
  - [`MultiGravity`（Windows）](https://github.com/rodolford1112/MultiGravity-Multi-Profile-Manager-for-Antigravity)：通过隔离数据目录与环境启动多个独立官方实例，登录全程由官方客户端完成。

---

## 3. 公开政策与风控实证

1. **Google Antigravity 服务条款第 6 条（2026-12-01 更新）**（[现行条款原文](https://antigravity.google/terms/) · [团队公开说明](https://x.com/_mohansolo/status/2127598572006744189)）：
   - **明确允许**：通过受支持的接口（CLI headless、ACP、官方插件、hook 以及从其他 harness 调用官方运行时）使用**未修改的官方运行时**。
   - **明确禁止**：在官方运行时之外直接使用服务凭证或权益、修改或绕过运行时、将个人订阅代理成原始模型 API、跨用户共享/池化/转售。
   - **停权范围明确**：条款写明违反本条的停权**仅限 Antigravity 服务访问**（并提供申诉通道），不连坐整个 Google 账号。
2. **「只查额度不反代」直连私有后端同样存在明确风险信号（`T3 Code #43026`，2026-11-25）**：
   - `pingdotgg/t3code` 维护者在 [PR #43026](https://github.com/pingdotgg/t3code/pull/43026) 中明确记录：**Google 告知直接调用私有查额 API 会导致账号被风控标记**，项目随即删除了两处私有查额调用及相关凭证读取（同期 [PR #43087](https://github.com/pingdotgg/t3code/pull/43087) 停止旧版客户端身份冒用）。
3. **反代与号池是执法证据最强的红线**：
   - 公开记录中最集中触发 `403 PERMISSION_DENIED` / `TOS_VIOLATION` 停权的是抽取 OAuth 凭证做第三方推理反代与号池轮询（见 [Gemini CLI 官方讨论 #20632](https://github.com/google-gemini/gemini-cli/discussions/20632)、[OpenClaw #14203](https://github.com/openclaw/openclaw/issues/14203)、[OpenCode #445](https://github.com/NoeFabris/opencode-antigravity-auth/discussions/445)、[Antigravity-Manager #3919](https://github.com/lbjlaq/Antigravity-Manager/issues/3919)）。
4. **原地替换凭证与重试循环的副作用**：
   - 在未彻底重置前端页面内存态的情况下切号，或在额度耗尽后持续重试，社区已出现旧会话串号报错与整机陷入 `403 VALIDATION_REQUIRED` 验证循环的案例（[Google 开发者论坛 #209104](https://discuss.ai.google.dev/t/teamwork-kept-retrying-after-quota-ran-out-now-every-account-on-this-machine-is-stuck-in-a-verification-loop-windows-app-2-37-0/209104)）。
5. **桌面端统一认证层**：
   - 官方认证文档（[antigravity.google/docs/install](https://antigravity.google/docs/install/)）明确说明：本地桌面会话下 Antigravity App、CLI 与 IDE 共享统一认证层；而无头 Linux SSH 服务器上的 CLI 则独立认证。

---

## 4. AGY Lens 的核心设计边界

<p align="center">
  <img src="../../assets/screenshots/zh-CN/quota-watcher-safety.png" alt="纯元数据切号监听、官方 CLI 采集与零凭证安全边界全景图" width="100%" />
</p>

> **图解说明**：上图按数据流向展示了 AGY Lens `v1.17.0` 的完整安全闭环——**左列**仅凭文件元数据（`stat` 时间戳 / 作用域变化）或只读外部快照触发防抖事件，绝不打开凭据；**中列**严格限定在官方未修改的 `agy` CLI 边界内采集与登录（后台探针关闭自动更新以消除 Windows 闪窗），红框内六类高风险操作全线禁止；**右列**由三步切号状态机承接（支持一键无损撤销与三态桌面联动），并与多设备 E2EE 同步协同实现跨端额度真对齐与休眠唤醒补拉。

基于上述实证，AGY Lens 坚持六项不可妥协的安全边界：

1. **主插件本体零凭证读取与存储**：AGY Lens 主插件（`sidecars/`）绝不读取 OAuth token、系统 Keychain / DPAPI、cookie 或 `state.vscdb` 认证字段，绝不直连 Google 私有后端 API。
2. **内置自动对齐仅走官方 CLI（默认零 PTY）**：后台自动对齐默认仅执行零 PTY 的官方 `agy login --status` 与 `agy usage --json`（默认 30 分钟冷却、按池消费门控 Gemini `$3.00` 或 3P `$0.50`、跨重置首轮 `≥ 10 分钟` 提前对齐、闲置 0 调用；仅未知 `plan_tier` 或旧版 CLI `< 1.5.28` 时内部按需回退一次临时隔离目录 `statusLine` PTY 探针）；所有后台短命子进程默认注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true` 杜绝 Windows 后台更新闪窗，同时在设置页提供独立的手动 `agy update` 升级入口。
3. **纯元数据登录/切号事件监听（默认关闭）**：不靠 30 秒高频轮询、更不读凭证，仅检查本机非敏感文件时间戳（含 Linux `-unified` 路径与 0 字节 `C/D/S` 会话标记）与 `daemon/hub_*.json` / `ls_*.json` 文件名集合变化，并内置自触发屏蔽、外部磁盘门控与噪点源自动熔断，防抖后只触发一次官方对齐。
4. **零留存官方纯管道登录向导（`agy login --no-browser`）**：覆盖 **Linux / macOS / Windows** 全平台的内置官方换号向导，直接通过纯标准管道驱动官方 `agy login --no-browser` 与 `agy logout`（无需伪终端模拟，支持直接粘贴完整回调 URL，严格校验 `accounts.google.com` 与 PKCE `S256`），一次性授权码透传后立即销毁内存，绝不落盘或记日志。
5. **通过只读 `external_quota.json` 干净解耦（默认关闭）**：若用户明确知情后愿意搭配外部独立伴随工具，可通过严格字段白名单、拒绝符号链接（`O_NOFOLLOW`）、拒绝一切敏感键、限 32 KiB 的只读本地快照接入 AGY Lens，既满足扩展性，又守住 AGY Lens 本体的绝对纯净。
6. **可选独立本地切号模块的物理与打包隔离（`v1.19.0`）**：对于希望一键在自有本地账号间切换的用户，独立工具存放于仓库 `extras/account-switcher/`——**不打入 `npm pack`、不随主插件自动更新分发、`sidecars/` 零 `import`、零外部依赖、零联网、不做后台令牌刷新或私有查额**，仅在用户阅读风险提示并二次确认后于独立状态目录本地安装运行；AGY Lens 仅通过子进程与非敏感元数据索引/回执交互（同时明确声明：尽管采用本地静态换凭据方案，仍无法保证完全零风险，请仅在自有可信环境按需启用）。
