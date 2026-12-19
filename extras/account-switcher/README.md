# AGY Account Switcher 1.0.0

AGY Lens v1.19.0 的独立可选本地模块。需要 Node.js 24 或更高版本。无需安装 npm 依赖，可单独复制此目录使用。主插件不随本模块安装，也不负责启动它。

**风险提示**　此工具会复制长期有效的登录凭据，切换时会改写官方凭据和会话标记。仅用于自己有权使用的本机账号。先保存工作并结束活跃任务。官方存储格式、进程名称或状态输出变化时，切换可能失败，必要时请通过官方客户端重新登录。避免在共享主目录、多人共用的系统账号、同步盘或备份范围内存放 Vault。

模块不发起网络请求，不执行授权或刷新，不查额度，不自动轮换账号。登录和续期由官方客户端处理。启动官方应用后，它可能按自身配置联网。仅在可信环境中运行，尤其要检查 PATH 中的 agy 和 Node 的启动配置。

## 安装与使用

以下示例从本目录执行。可以直接调用源码入口。安装会复制 bin、lib 和 package.json 到独立运行目录，生成含版本和各文件 SHA-256 的 manifest.json，并将 enabled 设为 true。自定义目标请使用空的专用目录。安装不更改 PATH。

```sh
node bin/agy-switcher.mjs install --json
# 或在首次安装时指定目录
node bin/agy-switcher.mjs install --target /absolute/private/runtime --json
node bin/agy-switcher.mjs status --json
```

首次收录时先用官方客户端登录。每个账号登录后各执行一次 capture。标签会显示在索引和命令输出中，请只填非敏感短名称。所有命令均支持 --json。默认输出缩进 JSON，--json 输出单行 JSON。错误通过非零退出码和固定错误码返回。

```sh
node bin/agy-switcher.mjs capture --label 工作 --json
node bin/agy-switcher.mjs list --json
node bin/agy-switcher.mjs switch --slot <slotId> --json
node bin/agy-switcher.mjs switch --slot <slotId> --scope cli+hub --hot --json
node bin/agy-switcher.mjs switch --slot <slotId> --scope cli+hub --json
node bin/agy-switcher.mjs switch --slot <slotId> --scope desktop --hot --json
node bin/agy-switcher.mjs switch --slot <slotId> --scope desktop --no-restart --json
node bin/agy-switcher.mjs consume-receipt --tx-id <txId> --json
node bin/agy-switcher.mjs recover --json
node bin/agy-switcher.mjs remove --slot <slotId> --json
```

将尖括号占位符替换为返回的 UUID。list 仅读取非敏感元数据索引（槽位 ID、标签、完整邮箱，不含任何令牌或密钥）。remove 仅删除指定 Vault 副本。切换时会更新已知账号的现场凭据，未收录账号自动加入同一 Vault，标为 autoCaptured。匹配依次使用本地解码的 sub、非空刷新令牌、规范化邮箱。解码仅用于本地匹配，不能验证身份。

## 平台支持

| 平台 | 默认根目录 | capture 范围 | switch 与进程处理 | Vault 和事务日志保护 |
| --- | --- | --- | --- | --- |
| Linux 无头文件槽 | ~/.local/state/agy-account-switcher | cli（默认）、hub | cli 同步；cli+hub 传 `--hot` 时热切同步，否则异步优雅停服 | file_0600，明文文件，目录 0700 |
| macOS | ~/Library/Application Support/agy-account-switcher | keychain（含 standalone 回退） | desktop 传 `--hot` 时热切同步；默认异步退出并重开应用，`--no-restart` 仅冷态同步 | 独立 Keychain 主密钥与 AES-256-GCM |
| Windows | %LOCALAPPDATA%\agy-account-switcher | keychain | desktop 传 `--hot` 时热切同步；否则需先关闭应用、CLI 和相关进程 | DPAPI CurrentUser 封装主密钥与 AES-256-GCM |

- 默认运行目录是根目录下的 runtime，入口为 runtime/bin/agy-switcher.mjs。AGY_SWITCHER_HOME 必须为独立绝对路径。该变量只改变工具状态目录，**不会隔离官方凭据、系统密钥库或进程**。工具拒绝在插件树、.gemini 或已知 Lens 数据目录内存放状态。sharedFsWarning 和 multiUserWarning 是尽力检测，无法保证共享存储隔离。Windows 还需确保用户目录 ACL 私有。
- Linux 仅支持文件存储及 Secret Service 失败后的文件回退。无总线或 AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true 时按 CLI 标记 C 选槽。总线环境下回退按共享标记 S 选槽。写 unified 时维护 C，在有总线或已有 S 时同步 S，写 legacy 时清除相应标记。Hub 按 D 选槽，cli+hub 写 unified 并沿用该文件已有的 writer_id。新标记写入 1，已有标记保留原字节。切换沿用收录时的 CLI 或系统槽版本。
- Linux 先检查 agy server status。存在活跃任务、其他 agy 客户端或无法判定空闲时拒绝，空闲服务先停止。cli+hub 仅对当前用户识别出的 Antigravity 语言服务发送 SIGTERM，等待最多 15 秒，超时中止。远端重连由官方 SSH 客户端负责。进程识别依赖系统进程名、可执行路径与启动参数。
- macOS 使用 /usr/bin/security 的标准输入，命令行过长时返回 KEYCHAIN_TOO_LARGE。同步已有 standalone 文件并清理 credential-user-scope。自动退出最多等待 15 秒，不强杀。若提交后重开失败，请手动打开应用。
- Windows 通过 PowerShell 管道操作通用凭据并清理 credential-user-scope。写入副本最多 2560 字节，超长时仅从副本移除 ID 令牌并尽可能补齐邮箱，仍超长则拒绝。两种加密后端都使用随机 32 字节主密钥、每次随机 12 字节 IV、16 字节认证标签，并绑定格式版本、用途和库 ID。

## 集成与恢复

同步命令直接返回 receipt。异步命令在 Worker 取得锁并确认目标后返回 accepted 和 txId，最终结果请按 txId 消费。每条收据有效期 30 分钟，未指定 txId 时先取最早的一条。没有可用结果或事务仍持锁时返回空 receipt。原子改名保证至多一个消费者认领。收据包含完整邮箱和进程摘要，请勿公开转发。过期后无法消费，磁盘文件可能继续保留。

- committed 表示凭据已写入并核验。stale_ls 表示写盘期间语言服务已重新启动，请再冷切一次。failed 时检查 errorCode 和 staleProcesses。
- status 显示 hasJournal 时先停止客户端写入并执行 recover。已提交的事务直接清日志，其余按逐槽哈希恢复原始字节。遇到第三方登录时保留现场，收录可识别的现场凭据，并报告 EXTERNAL_CHANGE。恢复可重复执行。其他主机持有的锁不会自动抢占。遇到 BUSY 请先核对持锁主机和进程。
- index.json 保存非敏感元数据（槽位 ID、标签与邮箱，不含令牌/密钥），vault.json 保存凭据。Linux 的日志包含完整备份，文件权限无法防护同一用户或管理员。不要把状态目录加入版本控制。

## 卸载与清空

```sh
node bin/agy-switcher.mjs uninstall --json
node bin/agy-switcher.mjs purge-vault --confirm --json
```

卸载清理清单中的运行文件并禁用，保留 Vault。清空命令从源码入口仍可执行，删除本地 Vault 和对应密钥材料。两者均不会登出、撤销官方登录或删除官方槽位。删除文件无法保证擦除存储快照或备份中的副本。

## 测试

在 Linux 仓库根目录运行。测试使用临时 HOME、合成数据、系统接口替身和隔离的 Worker。macOS、Windows 原生系统行为仍需分别在专用测试账号环境验收。

```sh
box=$(mktemp -d)
HOME="$box" TMPDIR="$box" AGY_SWITCHER_HOME="$box/state" node --test extras/account-switcher/test/*.test.mjs
rmdir "$box"
```
