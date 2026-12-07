# 成员身份沙箱架构（Member Identity Sandbox）

成员身份沙箱用于在**共享一台团队开发机、共享 Agent 运行时/进程池、共享记忆库与共享本地代码仓**的前提下，将每次外部 CLI 工具调用自动路由到**当前飞书触发成员本人**的隔离凭证目录，避免所有成员共用宿主机主人的高权限账号。

## 1. 总体链路与边界

```mermaid
flowchart LR
    Msg["飞书群聊 / 私聊消息\n携带 union_id / open_id"] --> Batch["SessionActor 按发送人拆批\ncoalesceGroupKey = union_id"]
    Batch --> Turn["ExecutingTurnContext\n记录 senderUnionId / originHumanUnionId"]
    Turn --> Runtime["共享 Agent 运行时\nPATH 前置 identity-shims/"]
    Runtime -->|"调用 CLI"| Shim["workmate _identity-shim <tool>"]
    Shim -->|"POST /agent/identity/resolve\n会话防串路双校验"| IdSvc["MemberIdentityService\nFail-Closed 判定 + 适配器"]
    IdSvc -->|"未授权 / 混批 / 非真人"| Block["exit 77 拦截\n引导私聊 /auth <tool>"]
    IdSvc -->|"已授权"| Exec["注入成员沙箱 env\n执行宿主机真实二进制"]
```

### 核心不变量

1. **跨机器人全局唯一主键**：成员沙箱以企业内跨飞书应用唯一的 `union_id` 为主键（仅在租户未返回 `union_id` 时退化为 `open:<open_id>`）。同一成员在小队内任意机器人处完成一次授权即可全小队共享。
2. **多智能体委派身份继承**：当主控通过 `workmate peer ask` 或同机 `handoff` 委派子伙伴执行时，`ExecutingTurnContext` 自动透传 `originHumanUnionId`（即便目标机器人此前从未记录过该成员的应用级 `open_id` 也能完整保留），子伙伴调用受控 CLI 仍归属源头人类发起人。
3. **默认 Fail-Closed 与自动化身份归属**：
   - 未授权成员调用需认证工具 → 返回 `auth_required` 并引导私聊 `/auth <工具名>`，**绝不回退宿主机默认凭证**。
   - **定时任务（Schedule）**：创建时持久化记录创建人 `created_by_union_id`；执行时按 `显式指定 runAsUnionId → 创建人身份 → 私聊对象身份 → 目标智能体管理员（bot.adminUsers） → 全局服务身份` 依次解析，未命中仍 fail-closed。普通会话禁止通过 `--run-as` 冒用他人身份。
   - **一次性提醒（Reminder）**：创建时持久化记录创建人 `createdByUnionId`（链式续查自动继承）；到期执行时按 `创建人身份 → 所属智能体管理员 → 全局服务身份` 解析，未命中仍 fail-closed。
   - **纯机器人触发监听（Bot Listener）与夜间整理（Dreaming）**：无真人混批的纯机器人监听（如告警机器人触发排查）与夜间 Dreaming 自动解析为所属智能体的管理员身份（`bot.adminUsers`，缺失缓存 `union_id` 时自动实时补查并落库）；若智能体未配置管理员则回退全局服务身份或 fail-closed。
   - **纯本地只读 `git` 零凭证放行**：当缺少成员身份上下文（如外部运行时启动探测仓库状态）或未配置自动化身份时，对严格白名单内的纯本地只读 `git` 命令（`status`/`log`/`diff`/`rev-parse`/`check-ignore` 等，严禁网络、写操作及 `-c` 配置注入）在强制阻断宿主机 `gitconfig`/系统钥匙串/SSH 的零凭证环境下放行。
   - 同批混入多位发送人（或跨发送人中途插话）→ 当 `splitBatchBySender` 开启时，排队阶段按 `senderUnionId` 自动拆批，且异人中途 `steer` 自动退回按人排队而不污染在途轮次（显式 `/steer` 被退回时记录 `lifecycle` 审计事件、改贴 `OneSecond` 表情并在飞书回复简短排队与 `/stop` 提示；`auto` 静默排队）；若仍检测到多发送人，返回 `ambiguous_batch_sender` 硬拦截。
4. **私聊隔离授权链接与后台自动收尾**：在群聊触发 `/auth all` 或 `/auth <工具名>` 时，成员专属验证链接与设备码仅通过私聊发给发起人本人，绝不回显在公开群聊；同时后台启动单飞、有界自动监听（上限 10 分钟），用户浏览器确认后自动落库、联动校验换票工具并私聊回执（无需手动回复 `/auth complete`，仍保留手动命令兜底）。
5. **共享开发机最佳实践**：推荐在团队共享 macOS/Linux 开发机上用干净的专用系统账号运行 WorkMate（账号内不存任何个人默认凭证），所有成员平等通过 `$WORKMATE_HOME/identities/<slug>/` 沙箱授权。

## 2. 目录与存储模型

- **SQLite Migration v18 / v19 / v20**：
  - `member_identities`：成员档案（`union_id`、`slug`、`display_name`、`git_name`、`git_email`、`git_rules_json`、`status`）。
  - `member_tool_grants`：成员×工具授权状态与非敏感挑战元数据（绝不落盘原始 Token）。
  - `identity_audit_events`：有界审计日志（`MAX(seq)` `O(log N)` 裁剪，上限 5,000 条）。
  - `schedule_bindings`：额外持久化 `created_by_union_id`、`created_by_name`、`run_as_union_id` 用于定时任务创建人与显式执行身份绑定。
  - `meta['identity_sandbox_config_json']`：全局开关、拆批策略、服务身份策略与工具适配器清单。
- **沙箱目录布局**（POSIX `0o700`，按 `$WORKMATE_HOME` 隔离）：
  - `$WORKMATE_HOME/workmate/identity-shims/`：受控工具可执行 shim（由 `buildRuntimeEnv` 置于运行时 `PATH` 最前；关闭沙箱时自动清空）。
  - `$WORKMATE_HOME/identities/<slug>/{home,xdg-config,xdg-data,xdg-cache,git,ssh,browser}/`：成员个人隔离凭证与配置目录。
  - `$WORKMATE_HOME/identity-plugins/`：`plugin` 模式受控可信插件目录（仅接受该目录内、无软链逃逸、不可 group/world-writable 的普通可执行文件）。

## 3. 统一适配器接口与可插拔插件协议

所有工具模式均经由 `IdentityAdapterRegistry` 统一实现 `IdentityToolAdapter` 生命周期接口（内置 `lark-cli` / `git` / `gh`、声明式 `isolated-home` / `profile-env` / `token-exchange` 与外部可执行 `plugin`）：

| 模式 (`mode`) | 适用工具 | 隔离机制 |
| --- | --- | --- |
| `lark-cli` | `@larksuite/cli` | 隔离 `HOME`/`XDG_*`、首次 `/auth` 自动用触发机器人凭据通过 `--app-secret-stdin` 初始化应用配置与独立 `master.key.file`、剥离宿主 `FEISHU_APP_*`/`OPENCLAW_HOME`/`HERMES_HOME`，内置 `--no-wait` / `--device-code` 远程 Device Flow |
| `git` | Git 提交与推拉 | 写成员私有 `gitconfig`（`0o600`，显式清空继承的 `credential.helper`，并支持按目录 `gitdir` / 按远程 URL `hasconfig:remote.*.url` 的 `[includeIf]` 规则片段）、注入 `GIT_CONFIG_NOSYSTEM=1` 阻断 macOS 系统级 `osxkeychain`、`GIT_SSH_COMMAND` 隔离宿主机 `~/.ssh` 并剥离 `SSH_AUTH_SOCK` 及宿主机残留 `GIT_AUTHOR_*`/`GIT_COMMITTER_*`（恢复 Git 原生优先级：仓库本地 `.git/config` > 成员沙箱 `includeIf` 规则 > 成员默认身份）；配合 `workmate worktree` 防多人互踩工作树 |
| `gh` | GitHub CLI | 注入独立 `GH_CONFIG_DIR` 与 `GH_PROMPT_DISABLED=1`，剥离宿主 `GH_TOKEN`/`GITHUB_TOKEN` |
| `isolated-home` | 任意通用 CLI | 子进程隔离 `HOME` 与 `XDG_*`，支持自定义 `extraEnv`/`stripEnvKeys`/`authBeginArgs`/`authCompleteArgs`/`authStatusArgs` |
| `profile-env` | 支持多 Profile 环境变量的 CLI | 注入 `<profileEnvKey>=<prefix><slug>`（可选叠加 `isolateHome`）与声明式远程授权参数 |
| `token-exchange` | 需上游 CLI 动态换票的 CLI | 在上游工具（`exchangeSourceTool`，支持指向 `plugin` 模式工具）的成员沙箱环境中执行换票命令并注入 `targetEnvKey`，内置有界 LRU+TTL 内存缓存 |
| `plugin` | 任意自定义鉴权/多站点/按参数分流 CLI | 外部可执行适配器（**JSON-over-stdio v1 协议**）：调用 `<plugin> [...pluginArgs] <action>`，stdin 传入上下文 JSON，stdout 返回严格 Schema 校验的 JSON |

### `plugin` 模式协议（v1）与安全约束

- **6 个标准动作**：
  - `manifest`：声明 `requireAuth`、`isolateHome`、`dependsOn`、`supportsBegin` / `supportsComplete` / `supportsVerify` / `supportsAnonymous` / `supportsReset`、`resetSubpaths`、`pollMode`（`poll` / `blocking`）、`pollIntervalMs`、`cacheKeyFlags`（按指定 CLI flag 分桶缓存 `resolve` 结果，如 `["--env"]`）。
  - `resolve`：接收 `member`、`sandbox`、`toolArgs`、`depEnvs`（或匿名探测 `anonymous: true`）；返回 `{ allowed?, envSet?, envUnset?, prependArgs?, cacheTtlSec?, reason? }`。
  - `begin`：发起授权，返回 `{ status: "authorized" | "pending" | "manual" | "linked" | "failed", verificationUrl?, userCode?, stateToken?, expiresInSec?, pollMode?, pollIntervalMs?, message? }`。
  - `complete`：接收 `auth.stateToken` 与 `timeoutMs`，返回 `{ status: "authorized" | "pending" | "expired" | "revoked" | "failed", accountLabel?, message? }`。
  - `verify`：在线验活，返回 `{ authorized, status?, accountLabel?, message? }`。
  - `reset`：执行工具专属登出或返回待清理的相对 `subpaths`（严禁包含 `..` 或绝对路径）。
- **安全红线**：
  - 仅允许 **Owner 网页/桌面会话或宿主机本地终端**注册、修改或移除 `mode: "plugin"` 工具；Agent 交互会话调用将返回 `403 admin_cli_privilege_escalation_forbidden`。
  - 插件必须位于 `$WORKMATE_HOME/identity-plugins/` 内（校验 `realpath` 防软链逃逸），POSIX 下禁止 group/world-writable（`mode & 0o022 === 0`）且须具备可执行权限。
  - 插件子进程统一剥离 `identity-shims`（防递归）并施加零凭证 Git/SSH 防护；任何超时、非 0 退出码或非合法 JSON 输出均按 `plugin_failed` **fail-closed** 拦截。

## 4. 常用命令速查

```bash
# 管理员开启并查看状态
workmate identity enable
workmate identity status

# 查看与探测可信目录中的插件适配器
workmate identity plugin list
workmate identity plugin inspect my-adapter --tool my-cli

# 注册 plugin 模式工具（需在宿主机终端或 Owner 会话执行）
workmate identity tool upsert --name my-cli --mode plugin --plugin my-adapter \
  --plugin-config '{"defaultEnv":"cn"}' --depends-on upstream-cli

# 新增自定义 profile-env CLI 或 token-exchange CLI（零代码改造）
workmate identity tool upsert --name my-cli --mode profile-env --profile-env MY_CLI_PROFILE \
  --isolate-home on --auth-begin-args "--json,auth,login,--begin" \
  --auth-complete-args "--json,auth,login,--complete,\${TOKEN}" \
  --auth-status-args "--json,auth,status"

workmate identity tool upsert --name repo-cli --mode token-exchange --target-env REPO_CLI_JWT \
  --exchange-source-tool my-cli --exchange-args "auth,get-token" --isolate-home on

# 按仓库目录或远程 URL 为成员配置独立 Git 身份规则（多成员共用目录零串人）
workmate identity member git-rule set --member <unionId|slug> --id oss \
  --dir /Users/demo/oss-repo --git-name "Demo OSS" --git-email "demo-oss@example.com"
workmate identity member git-rule set --member <unionId|slug> --id github \
  --remote "https://github.com/**" --git-name "Demo GH" --git-email "demo-gh@example.com"
workmate identity member git-rule list --member <unionId|slug>

# 查看成员与审计记录
workmate identity member list
workmate identity audit --limit 50
```

飞书内成员自助命令：`/auth all`（一键发起全部待授权工具并汇总私聊发链接，确认后自动生效并私聊通知）、`/auth complete`（手动立即完成挂起授权并校验联动换票工具）、`/auth verify`（一键校验全部工具）、`/auth`（查看状态）、`/auth <工具名>`、`/auth git <姓名> <邮箱>`、`/auth git list|set|rm`（按仓库/远程域名覆盖 Git 身份）、`/auth reset [工具名]`。
