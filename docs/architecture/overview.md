# 架构分层与工程约束

本文档说明 `workmate` 的防腐层模块划分、运行产物边界以及 HTTP / RPC / Desktop 鉴权与接管约束。

## 1. 仓库分层（防腐层架构）

```mermaid
flowchart LR
    Core["packages/channels/lark\n纯 TS 飞书协议/路由/卡片\n(零 DSH 依赖)"]
    Host["packages/workbench\n薄 DSH Host 插件\n编排/RPC/鉴权/RuntimeCatalog"]
    UI["packages/ui\nDSH Client 插件\ndsh-client-ui-primitives"]
    Bundle["packages/dsh-bundle\nWeb Profile 装配 & workmate CLI"]
    Root["根包 @harryzhz/workmate\n双端 Bundle + CLI + Skill"]
    Ext["可选: workmate-runtimes\nctx.externalRuntimes"]

    Core --> Host
    Ext -.动态发现.-> Host
    Host --> Root
    UI --> Root
    Bundle --> Root
```

| 模块路径 | 职责与边界 |
| --- | --- |
| `packages/channels/lark` | 纯 TS 飞书多智能体长连接、SDK 脱敏日志与错误码翻译（`lark-logger`）、开放平台与 OAuth 认证、群路由、`<system_reminder>` / `<user_message>` 合成、监听规则、代答协作、卡片与实验性 Dreaming / 主动工作协议层（**零 DSH 依赖**） |
| `packages/workbench` | 薄 DSH Host 插件：模块化编排（`LarkBridgeManager` 协调 `BotConnectionPool` / `SessionCoordinator` & `SessionActor` / `InboundPipeline` / `AgentToolFacade` / `FeishuApprovalService` / `FeishuAskUserService` / `SessionTitleGuard` / `InstanceLock` / `SplitBrainDetector` / `Diagnostics`）、基于 Node/Electron 原生 `node:sqlite` WAL 的分层仓储与自动迁移引擎（`storage/*`）、Dreaming 离线记忆整理、一次性智能提醒、飞书交互式高危操作审批与 AskUser 提问闭环、本地目录浏览、运行时目录聚合、工作区与过期会话归档、定时任务群通知、斜杠命令及 Web / Desktop RPC / CLI 鉴权 API |
| `packages/ui` | DSH Client 插件：基于 `@deepseek-ai/dsh-client-ui-primitives` 原生组件构建的概览、智能体、群聊、自动化（定时任务 + 提醒事项）、任务与会话管理界面及悬浮配置窗 |
| `packages/cli` | 统一对外 CLI（`workmate`）：服务生命周期管理（`start/stop/restart/status/logs/open`）、旧版数据迁移与切换（`migrate/cutover`）、全量控制台管理命令（`bot`/`group`/`team`/`auth`/`identity`/`runtime`/`session`/`template`/`prompt`/`fs`/`ops` 及完整 `memory`/`schedule`/`reminder`/`approval`/`ask`/`lifecycle`/`plugin` 子命令）与全部数字伙伴协作/运维命令 |
| 根包 `@harryzhz/workmate` | `package.json` + `cordis.patch.yml` + `scripts/prepare-root.mjs`，面向 DSH Desktop / Web「添加插件」发布的零侵入独立双端 Bundle（整合 Host + Client UI + `workmate` CLI + Skill，支持 GitHub 仓库直装 / Release `.tgz` / 本地目录安装） |
| `skills/workmate` | 配套 `workmate` Agent 技能（`SKILL.md`），自动同步至 `~/.agents/skills/workmate/` 并按已启用外部运行时声明的 `skillDirs` 同步至专属目录（如 Claude Code 的 `~/.claude/skills/workmate` / `$CLAUDE_CONFIG_DIR/skills/workmate`） |

## 2. 防腐层与能力驱动约定

- **协议层零宿主依赖**：`packages/channels/lark` 不得反向依赖任何 `@deepseek-ai/*` 包。
- **动态运行时发现**：业务桥接层与前端统一通过 `RuntimeCatalog` / `/api/workmate/runtimes` 动态读取 DSH 原生预设及可选的 `ctx.externalRuntimes`（由独立配套插件 `workmate-runtimes` 提供），**禁止硬编码引擎分支**。
- **Codex 轮次失败**时，适配器统一处理 `turn/completed`、`turn/failed` 和 `turn/error`。纯文本和 JSON 共用传输状态解析，带标准原因短语的 HTTP 状态也会保留。排除请求、诊断、认证头、引用值和完整凭据值后，再从可信说明中提取类别及其他状态。结合字段名、分隔符、认证方案和载荷识别独立认证头。括号或列表分隔符后的空格不影响前文分类，连续值中的方案词不构成头部。词内撇号不截断说明。适配器与提醒服务通过零依赖包 `@workmate/errors` 共用文本分类规则。选取内层原因和截短摘要时保留决定重试的分类，非瞬时错误优先。`errorMessage` 为单行，最长 240 个 UTF-16 码元。含敏感内容时只保留可信的固定分类，缺少安全信息时显示“运行时执行失败”。取消优先于失败。
- **Codex GPT 推理强度**由当前代理 `/v1/models` 的显式声明决定。代理未声明时采用 Codex `model/list`，限档列表不扩充，空数组表示不可调节。两者均未声明时按完整模型 ID 回退。GPT-6.3 Astra、6.2 Astra、6.2 Sol、6.1 Terra、6.1 Sol、6 Astra、6 Sol 支持 Low、Medium、High、XHigh、Max、Ultra，GPT-6 Luna 和 5.6 Luna 止于 Max。档位表不提供上下文长度，也不扩充离线清单。离线仅列出 GPT-6.1 Sol 和 GPT-6.2 Sol。
  - 独立启动配置的目录即使非空，也可能漏掉已选模型。控制台仅为显式选中的模型查询 `/runtimes` 的 `fallbackEffortsByModel`，保留原值，不把缺项加入可用模型清单，也不借用其他配置的目录。当前目录恢复声明后，限档和禁用立即优先。
  - 伙伴和群表单跨页共用当前启动配置的目录。同时改并发上限时，写入后直接取共享状态已采纳的同批运行时和模型，无需等待重绘。同一修订号下优先用对应启动配置的非空独立目录，分别校验主模型、分档目标和夜间整理模型。仅在目录明确排除手选档位时清空，伙伴主配置省略该字段，群覆盖显式提交空字符串，避免合并更新时保留旧值。
  - 只有目录明确返回空列表、原线程仍有手选档位时，才在下一轮沿用原协作模式和指令，将目标模型的 `settings.reasoning_effort` 清空。热切、冷恢复和同模型刷新遵循同一规则。无法确认原协作模式时会报错，保留原线程。
- **Antigravity 工具审批**：每次 ACP 请求都核对当前会话、`danger-full-access` 预设实际配置和生效的审批策略。仅在沙箱为全访问、策略为 `never` 时，任务查询（`manage_task` 的 `list` / `status`）、步骤更新（`update_steps`）和一次性计时（`schedule`）才可选取唯一明确的 `allow_once`，不记录会话授权。切回普通预设后下一次请求立即走宿主审批。
  - 普通审批和全访问都按 ACP 原始选项核对 ID 和授权范围。热更新期间借用旧客户端时，缺失的授权类型也不得推断为单次允许。普通审批允许自定义选项 ID，只有明确的会话授权才能选择 `allow_always`。
  - Auto、其他运行时、命令执行、终止任务、发送输入、周期任务和无法确认范围的请求均不享受此单次授权。取消、冲突的选项 ID 或缺失审批服务时不放行。该规则不改变提问和管理员审批。
- **记忆路径解耦（跨运行时 Memory）**：桥接层不得感知或硬编码各 Agent 运行时私有的本地记忆文件路径，而是通过统一、运行时无关的 Memory 层（SQLite `memory_entries` + FTS5 trigram 索引 + `$WORKMATE_HOME/workmate/memory/<botId>/MEMORY.md` 只读镜像）提供首轮有界渐进披露注入与 `workmate memory` 按需检索/沉淀/双时态纠偏能力，供所有原生与外部运行时及 Auto-Dream 离线整理共享。

### 观测枢错误归类

批量失败、实时指标和首次审计回填共用摘要归类规则。已有错误码优先，已归类的历史记录保持原样。推断时，超时和限流优先于鉴权失败。

HTTP 状态行和状态字段中的 401、403 表示鉴权失败，后面的描述和计量字段不改变该判断。Token 计量值和 `No authentication error` 本身不表示鉴权失败。例如，`HTTP/1.1 401 Tokens rejected` 归为鉴权失败，`status=503 tokens: 403` 归为上游错误。

### 订阅额度刷新

概览进入与手动刷新沿用 `GET /observability/runtime-quotas` 的 `ops_read` 鉴权。传 `refresh=1&progress=start` 发起查询，有快照先返回并标记 `refreshing`，保留各项 `fetchedAtMs`。每次用 `progress=<nextCursor>` 等下一份完整视图，最多等待 10 秒再续读。没有游标才结束，`invalidated` 表示本轮失效，需清空重试。省略 `progress` 的调用仍等待完整结果或命中 5 分钟缓存。

- 飞书 `/usage` 通过同一运行时目录查询，命中 5 分钟内的完整缓存时标记「缓存」。`/usage refresh` 跳过完整缓存，仍可复用正在进行的查询。续读与私聊卡片发送并行，慢回执期间只保留最新完整视图，无变化不更新。发卡前和收到回执后复核配置、自动发现项与认证来源。失效时清空原卡并提示重查，复核不触发额度探测。已确认原卡的读数更新失败时也复核权限和配置。若已撤权、配置失效或无法核实，只对该卡限时尝试一次清除读数，并保留投递失败提示。首卡回执未知时不重发。卡片只显示内置产品名或匿名序号，同类窗口取可用读数中的最低值，最多显示 8 项。时间为本机时区的 CLI 返回时间和窗口重置时间。
- 最多并发查询 4 个来源，默认配置优先，同一运行时按账号去重。临时失败可保留一小时内的成功值并标记 `stale`，未登录或代理模式跳过。复用前及等待返回后核对配置、启动环境与认证来源。发现项消失或来源变化时，旧轮次和对应快照失效。无账号指纹的配置一旦跳过便不再回退到此前的读数。
- 续读丢包后可在 5 秒内用原游标重试，直到客户端使用下一游标。重试不延长窗口，也不启动新查询。每轮最多 128 个读者，最多保留最近 64 轮有效终态。切页取消当前请求，最后一个读者离开且没有待续读的页面时停止查询。
- 内置 TRAE 默认配置在开始发现模型时或成功获取额度后，可预启动一个一次性进程，空闲 60 秒回收。预启动不发 RPC，领取前核对启动参数、环境、程序、配置和账号文件。只有已领取的备用进程在初始化时确认意外退出且无诊断信息，才可在原期限内冷启一次并重新确认账号。任何诊断信息（含未知诊断）或单独的写入失败都不触发冷启。认证拒绝、限流、取消、超时和已发出的账号或额度请求均不重放。异常退出与清理失败分别脱敏告警，不覆盖原结果。
- Codex 省略面板不使用的重置积分明细。仅当旧版明确拒绝该字段时，按原参数重试一次。卡片时间取自命令行工具（CLI）返回读数的时刻，上游服务的采样时间未知。
- 分别测量点击到首次可读、首个新值、全部结束。首个新值的目标是 1 秒内显示，受外部服务响应和冷启动影响。旧读数、占位和错误均不计入，慢来源保留各自的超时与失败处理。

## 3. 产物目录边界

| 产物类型 | 存放路径 | 约束 |
| --- | --- | --- |
| 产品运行期全局数据与状态 | `~/.workmate/workmate/`（`$WORKMATE_HOME/workmate`） | 包含 `workmate.db`（SQLite WAL 主库，含 `memory_entries`、`triage_context_scopes`、`pending_turns`）、`memory/<botId>/MEMORY.md`（Memory 人类可读只读镜像）、`dreaming/<botId>/recent-transcripts.md`、`config.snapshot.json`（低频配置只读灾备快照）、`bridge.lock`（本机 PID 互斥锁）、`operator-token`（本机运维排空凭证）、`backups/`（迁移前 JSON 原样备份与热备）、`cli-endpoint.json`、`open-platform-session.json`、`user-oauth-tokens.json`（POSIX `0o700` / `0o600`） |
| 目标工作区产品产物（如消息附件） | `<workingDir>/.workmate/` | 自动写入目标仓库 `.gitignore` |
| 主动代码修改隔离工作树 | `<workingDir>/.worktrees/` | 自动写入目标仓库 `.gitignore` |
| 本仓库研发临时产物 | `<本仓库>/.local/` | 仅用于开发 `workmate` 自身；**严禁将产品运行产物写入目标工作区的 `.local/` 目录** |

## 4. HTTP / RPC 鉴权与 Desktop 会话接管约束

- **统一鉴权与载体无关通道**：
  - 面向 `@deepseek-ai/dsh@0.2.2-rc.5` 与 `0.2.3-alpha.2+` 的自定义 HTTP 路由（`/api/workmate/*`）在注册时显式声明 `auth: 'anonymous'`（保留外层 Host/Origin 防重绑定校验，避免 `0.2.3-alpha.2+` 默认 `required` 策略拦截 CLI Bearer / Operator Token），并在插件内显式执行受限 CLI / Operator Bearer Token 或 `ctx.connection.admit(req)` 的 fail-closed 鉴权；跨站顶层导航（`/open`、`/console-login` 的 `GET/HEAD`）同步挂载于 `webserver/request`，认证入口 URL 兼容 `connection.authenticatedUrl` 与 `webserver/entry-url` 事件。
  - Web 与 Electron Desktop 客户端统一走 `ctx.connection.fetch.register('/api/workmate-rpc')` + `ctx.connection.rpc.call('/api', 'workmate-rpc', ...)` 载体无关通道（兼容 Desktop `file://` 渲染进程与 `__DSH_TRANSPORT__`）。
  - 桌面端会话打开通道（`/api/workmate/desktop/*`）严格限定 Owner 会话访问，一次性登录链接签发接口（`/api/workmate/console-login/issue`）限定 Owner 会话或纯宿主机 `operator-token`；其余控制台与运维管理接口（含 `/fs/dirs`、`/observability/checkpoint`、`/lifecycle/*`、`/plugins/update*`、`/approvals/:id/decide`、`/questions/:id/answer`、`/reminders/:id/approve`）采用分层 fail-closed 策略（`console_admin` / `console_admin_destructive` / `console_admin_or_operator` / `console_admin_destructive_or_operator`）：Owner 会话与纯宿主机 `0o600` `operator-token` 终端直接放行；Agent 会话内仅当数字伙伴启用 `adminCliControlEnabled`（新建默认开启，支持 `/admin-cli` 开关及关闭态单字段 Bootstrap 确认开启）且当轮全部发起人为 `adminUsers` 人类直接交互（不含 `peer-collab`/`peer-ask`/`listener`/`substitute`）时放行，高危破坏性操作、权限/管理员变更及可执行身份插件变更强制经飞书交互审批卡片确认，审批裁决附防自批与受保护审批单护栏。
- **工作台任务与群只读页**：
  - `GET /tasks` 和 `GET /tasks/badge` 仅向已授权的 Owner 提供。话题状态沿用原台账，按交互标识关联原群与话题。没有可靠关联的提问和审批按各自标识独立显示。处理操作复用原有提问、审批和话题接口。观测枢使用 `/cockpit?includePending=0`，CLI 保留原响应。
  - `chat_topics` 为每个话题保存最新已决轮次的顺序、结果、来源、会话和人工结单边界。v49 的 `topic_admissions` 只保存在途请求的原接单顺序与重试关联。待处理记录首次写入时绑定，认领或取消时随记录删除，人工结单时清除。升级已应用 v47 的库时保留原证据，不为历史请求推测重试关联。
  - v50 的 `topic_delivered_sources` 按话题、接收伙伴、应用和来源消息核对恢复记账。每个话题最多保存最近 512 个已送达来源，随话题删除。来源与回复轮数在同一事务写入。旧库不推测历史来源，缺少记录时仍按原接单和回执证据判断。
  - Apps 批量撤回与预览卡撤回共用一条通知路径。删除前在事务内按在途记录定位规范话题，提交并移除成功的重试项后按话题去重通知。过期的预览卡版本和系统自行移除卡片都不会取消任务。
  - 新执行和历史重判共用状态规则，详见[任务与会话生命周期](./session-management.md#群话题首条消息的状态表情)。启动时分批核对排队、跟进和已确认的最终送达记录，再恢复有效提问。旧版回复审计可能对应过程卡、停止通知或部分答复。只有能唯一核对同群、同话题、同会话和末段送达且没有矛盾记录时才自动完成。仅有归档、表情或时间接近的记录保留待核实。重判不改动原事件和活动时间，不重发消息、表情或看板。
  - 同话题跟进首次确定归属后，`topic_reminder_links` 保存提醒与群话题的对应关系。会话解绑或伙伴切换不影响归属，改派、归档或删除会释放旧关联。跟进失败与归档同时落库。仅在该失败之后开始且成功送达的有效重试才能消除它，原答复收尾和其他跟进取消都保留失败。
  - `topic_handoffs` 按群、规范话题、触发消息和目标伙伴或应用匹配交棒。飞书执行前终止记录还核对发送伙伴，按发送会话和本批来源限定影响范围。含终止在内的接收记录与未接手的交棒分开保留，每个话题各限 512 条。未接手记录超过上限时保留待核实标记，避免证据缺失被算成成功。手动结单或话题删除时清理关联。
  - 群顶栏 `/workmate/tasks` 与既有 `/workmate/chat-board` 复用群范围签名、有效期和只读数据接口，每次取数都复核开关与群范围。搜索仅匹配在群页可见的标题和伙伴名。两条路径均不请求工作台任务接口。
  - 群顶栏链接由本群已开启标签页、仍在群且连接可用的伙伴原位更新。Pin 卡可以由另一位伙伴维护。后台每 12 小时检查一次，在票据剩余不足 7 天时续期。扫描期间收到的连接或访问地址就绪通知合并到下一轮，当前扫描结束后立即串行补查。若排队期间标签页 ID 或链接已变更，旧扫描直接跳过。已删除的标签页不会自动重建。
  - 换链回执须在同一条目中确认原标签页 ID 和目标链接。仅当成功响应没有条目时，回读一次群标签页。无法确认则保留原登记、报告失败并允许重试。手动和后台同步都核对请求前的登记。请求期间登记发生变化，迟到的成功或失败回执都不能覆盖新登记及其错误。首次手动挂载无需预先开启自动续期。
- **Electron Desktop 适配**：
  - `cli-endpoint.json` 由 `bridge-manager.ts` 在 `webServer` 就绪后以 `webServer.getOrigin()` 动态回填，以适配 OS 随机端口。
  - `cli-support.ts` 生成的 `workmate` 包装脚本自动注入 `ELECTRON_RUN_AS_NODE=1` 并支持 Windows `.cmd`。
- **会话接管与只读查看（`/api/workmate/open`）**：
  - **绝不向飞书消息泄露主 `launchToken`**，统一使用进程级随机密钥签发的 HMAC 票据。
  - **Loopback 监听**：优先经由桌面端 `dsh-app://app` 渲染进程长轮询通道（`/desktop/open-wait` + `/desktop/open-ack`）直接切至桌面 APP 会话页并通过官方 `dsh://open` 置顶窗口；无桌面窗口或显式 `mode=web` 时平滑回退到同源 HTML 跳转 `ctx.connection.authenticatedUrl` 完成浏览器首跳鉴权。
  - **非 Loopback（局域网 / 服务器 / 反代）**：绝不签发 `launchToken`；已认证 Owner 直达完整会话，未登录群成员仅在开启「允许群成员只读查看」并持有效票据时经 DSH 原生 `RemoteAccessService`（`lark-viewer` 策略）进入单会话只读视图（详见 [SECURITY.md](../../SECURITY.md)）。
  - 只读页启动时从宿主插件清单及对应批次移除动态插件运行器、管理面板和本机应用入口。Owner 页保留完整清单，服务端仍逐次校验票据和会话权限。

## 5. 静态资源生成

- 飞书表情反馈资源由 `packages/ui/scripts/generate-emoji-assets.mjs` 从飞书开放平台官方目录生成，不手工拼装表情资源表。
