---
name: workmate
description: WorkMate 数字伙伴控制台辅助技能与全量 CLI。用于查询/配置控制台全部对象（数字伙伴、群聊路由与多智能体协作、开放平台/OAuth 认证、运行时与 Profile、会话、定时任务、提醒、记忆、模板与观测运维），以及在协作会话中发送富媒体/卡片、读取历史消息、创建隔离 Git Worktree 分支与触发审批/提问卡片。
---

# WorkMate CLI 技能

会话首轮与自动化任务通过两级 `<system_reminder>`（内含 `<role>`、`<proactive>`、`<memory>`、`<lark_context>`、`<substitute>`、`<listener>`、`<schedule>`、`<reminder_trigger>`、`<dream_job>` 等子标签）提供会话元数据与协作约束，并通过环境变量自动注入 `workmate` CLI（零密钥暴露，自动感知当前会话上下文）。

## 一、使用边界

1. **产物目录规范**：
   - 工作区级桥接产物（引用消息附件下载、待上传图表、临时内容文件等）统一写入 `<workingDir>/.workmate/`（自动写入 `.gitignore`），**禁止写入 `.local/`**。
   - 主动代码修复与优化统一通过 `workmate worktree create <slug>` 在 `<workingDir>/.worktrees/<slug>` 创建隔离分支，**禁止直接修改主工作目录分支**。
2. **输出与主动发送分工**：
   - 常规文字/Markdown 回复直接作为当轮最终响应输出即可（默认仅发送本轮最终完整回复，中途等待文案会收进思考气泡而不会刷屏），不要再用 `workmate send` 重复发送同一份正文。
   - **飞书合规红线**：飞书渠道返回消息严禁包含手机号或邮箱地址，否则会被飞书安全策略拦截导致对方收不到消息（如需提及请用文字代称或脱敏表述）。
   - 仅在发送本地图片/文件附件、原始飞书 Schema 2.0 卡片 JSON、长等待（如 `schedule` 定时器）前需先同步用户的中途阶段播报、或跨群/跨人推送时调用 `workmate send`；未单独播报时请确保最终回复自包含完整结论。
   - 仅在旁听监听（`<listener>`）、活跃话题免 @ 续聊或主动提醒/定时巡检轮次判断**整轮无需向飞书发送任何消息、准备立即结束本轮**时，才运行 `workmate silence --reason "<简要原因>"`（整轮终结型静默控制面，会丢弃本轮最终飞书回复；**未开启过程消息时，同轮前面步骤输出的正文尚未发往飞书**，因此在长任务中途、等待内置 `schedule` 定时器期间、或收到后台命令/子任务完成通知被二次唤醒时严禁误以为已回复而调用 `workmate silence` 或输出 `<no_reply/>`，仅确认需丢弃前面未发送正文并整轮静默时才显式追加 `--force`），纯文本环境可输出 `<no_reply/>` 或 `<no_reminder_needed/>` 兜底；当用户显式 `@` 提及（`trigger="mention"`）或私聊时禁止静默或输出 `<no_reply/>`，若问题超出角色职责范围请简短礼貌说明职责边界并拒答。

## 二、常用命令速查

### 1. 服务管理与迁移

```bash
# 独立启停、状态查看、日志与数据迁移
workmate start [--port 3980] [--host auto|127.0.0.1|<IP>] [-d|--daemon]
workmate stop | restart | status | logs [--tail 80] | open
workmate migrate [--from ~/.dsh] [--to ~/.workmate] [--dry-run] [--force] [--no-sessions] [--disable-bots] [--json]
```

### 2. 查询当前上下文、数字伙伴与群聊

```bash
# 查看当前会话绑定的 botId、chatId、话题根消息 ID 及在线数字伙伴/群列表
workmate context

# 列出已接入的数字伙伴或已加入的飞书群聊
workmate bots
workmate chats [--bot <botId>]
```

### 3. 查询群成员与人员 OpenID（按数字伙伴应用隔离）

飞书 `open_id`（`ou_xxx`）按飞书应用隔离：同一人在不同应用下的 `open_id` 不同，禁止混用其他应用的 `open_id` 或编造。

```bash
# 按姓名/邮箱关键词按需查询本群（或指定 --bot / --chat）成员真实 OpenID（推荐，避免大群全量输出）
workmate members --query "<姓名或邮箱>"
workmate members --bot <botId> --chat <chatId> --query "<姓名或邮箱>"

# 确需查看整群成员与应用列表时可省略 --query
workmate members

# 在当前数字伙伴应用视角下搜索人员
workmate users search "<姓名或邮箱>" [--bot <botId>]
```

- 在正文中 `@` 群内成员：`<at id="ou_xxx">姓名</at>`。
- 目标人员不在目标群内时：直接写姓名并标注「（不在本群）」。

### 4. 发送图片、文件附件、卡片或跨群通知

```bash
# 上传本地图片并发送图文混排卡片（可用 ![说明](img:0) 指定位置，省略则附在末尾）
workmate send --image ./.workmate/tmp/chart.png <<'EOF'
## 指标趋势

![延迟趋势](img:0)

核心接口 P95 已回落至正常区间。
EOF

# 发送二维码等小图（可选 fit_horizontal | medium | small | tiny）
workmate send --image ./.workmate/tmp/qr.png --image-mode small "请扫码确认"

# 上传并发送本地文件附件
workmate send --file ./.workmate/tmp/report.pdf "完整报告见附件。"

# 向指定群顶层或指定用户推送通知并 @ 成员
workmate send --bot <botId> --chat <chatId> --top-level --title "巡检通知" --mention "ou_xxx:姓名" --content-file ./.workmate/tmp/summary.md

# 发送飞书 Schema 2.0 原始卡片 JSON
workmate send --card-file ./.workmate/tmp/card.json
```

> 多行正文请使用单引号 `<<'EOF'` heredoc 或 `--content-file <UTF-8文件>`，避免在命令行参数中手写字面量 `\n`。

### 5. 多智能体协作（`peer`）

仅当本群在「实验性 → 多智能体协作」中开启并配置白名单伙伴后可用。底层自动根据目标伙伴是否同机选择**同机 LocalBus 直通**或**跨机飞书原话题**：

- **公开交棒（`workmate peer handoff`）**：采用**回合末自动投递（Turn-End Dispatch）**，在本轮主回复发出后自动投递（同机零群聊尾巴直唤，支持 `--context-file <[标签::]路径>` 传递同机共享调研/快照文件引用；跨机发送标准飞书 `text @` 消息并附带外部文档/PR 链接，严禁跨机或 `--immediate` 携带 `--context-file`；严禁在正文里手写多个 `@Bot` 触发并发，也严禁在话题贴大段代码/日志）。
- **同机静默咨询（`workmate peer ask`）**：仅限 `mode="local"` 的同机白名单伙伴，适用于**1–2 分钟内可返回的单点口径确认/轻量只读查核**（同步等待，默认 120s，显式 `--timeout` 上限 600s），在后台隔离临时会话中执行并直接返回结论，**不刷屏群聊**；**多步复核、长耗时排查或需对方修改代码/独立验收的任务必须直接使用 `workmate peer handoff` 异步交棒，严禁先 `peer ask` 超时再交棒**（跨机伙伴会显式报错提示改用 `handoff`；如触发高危审批会自动回流本群话题由人类发起人确认）。

```bash
# 查看本群已授权协作伙伴与路由模式（local / feishu）
workmate peer list

# 公开交棒给白名单伙伴（同机自动零尾巴直通，跨机自动发原生 @ 交棒）
workmate peer handoff \
  --to "<伙伴名称或 openId>" \
  --summary "已完成方案评审，请接力核查实现细节与边界测试" \
  --pr "https://github.com/org/repo/pull/123" \
  --doc "https://example.feishu.cn/docx/xxx" \
  --context-file "调研快照::./.workmate/tmp/plan.md"

# 同机后台静默咨询（仅用于 1–2 分钟内单点口径确认/轻量只读查核，不刷屏群聊，最大嵌套 2 层，默认 120s 超时、上限 600s；多步复核/长排查必须直接用 peer handoff）
workmate peer ask \
  --to "<同机伙伴名称或 botId>" \
  --question "请核查订单服务在并发重试下的幂等键实现是否有竞态" \
  --branch "feat/order-retry" \
  --timeout 120

# 查看当前群内活跃协作伙伴与在途 peer ask
workmate peer status

# 精准停止单个协作伙伴或单条后台问询（不中断主控与其他并行伙伴）
workmate peer stop --to "<同机伙伴名称或 botId>" [--scope ask|turn|all]
workmate peer stop --ask-id "<askId>"
```

- 收到 `<peer_collab final_round="true">` 时为收尾轮，系统会硬拒绝继续 `handoff`，请汇总结论与分歧并 `@发起人` 由人类拍板。
- 若对方仅回复「收到/同意/辛苦了」等纯客套话，系统会自动静默跳过；人类在协作话题发送裸 `/cancel`（或 `/stop`）可级联停止全员，发送 `@伙伴 /stop`、`/stop <伙伴名>` 或 `@主控 /stop <伙伴名>` 可精准停止单个智能体而不打断其他并发伙伴。

### 6. 读取历史消息与被引用消息（含附件下载）

```bash
# 读取当前话题（或群聊）最近 30 条消息；传 --thread none 读取整群主消息流
workmate history --limit 30
workmate history --thread none --limit 30

# 读取单条消息全文（如 quoted_message_id="om_xxx"），自动下载图片/文件到 .workmate/attachments/<messageId>/
workmate message om_xxx
workmate message om_xxx --raw --download-dir ./.workmate/attachments/quoted
```

### 7. 一次性跟进提醒（`reminder`）与隔离工作树（`worktree`）

`reminder` 单次到期触发后自动归档，默认继承创建会话的群聊/话题或私聊路由；**群聊提醒必须至少指定一位主负责人（`--mention <open_id:负责人>`），禁止无 `@` 群发**，有需要周知的发起人或关注人时使用 `--cc <open_id:抄送人>`（可重复传参）。创建前先 `reminder list` 去重，系统硬限制单链最多续查 3 次、总跨度 ≤ 14 天、单条指令 ≤ 2400 字（禁止用作无限小时级轮询）：

```bash
# 查看待触发（active）或已归档（archived）提醒事项
workmate reminder list [--status active|archived|all]

# 按时间点核查（群聊必填 --mention 负责人，可选 --cc 抄送关注人、--urgency high）
workmate reminder create \
  --title "核查下午发版结果" \
  --at "<YYYY-MM-DD HH:mm>" \
  --mention "<open_id>:<负责人>" \
  [--cc "<open_id>:<关注人>"] \
  [--worktree "<path>" --branch "<branch>" [--pr "<url>"]] \
  --prompt '运行 workmate history --limit 20 并检查部署状态：已完成或群内已同步延期则调用 workmate silence --reason "已闭环" 静默；未完成则 @ 负责人同步当前部署状态并询问发布安排，cc 关注人。'

# 群内 A@B 委派事项跟进（--kind delegation；无明确时间则紧急故障 600s、常规协作/CR/审批 3600s）
workmate reminder create \
  --kind delegation \
  --title "跟进 PR 评审与合入" \
  --after 3600 \
  --mention "<B_open_id>:<负责人B>" \
  --cc "<A_open_id>:<发起人A>" \
  --prompt '同时运行 workmate history --limit 20 与 workmate history --thread none --limit 20 检查进展：已闭环则调 workmate silence 静默；若 B 已回应（如“收到/在看”）但尚未给出结果则顺延复查并静默；仍无进展则直接 @ B 询问当前进展或是否需要协助，并 cc A。'

# 改期/更新已有提醒，或审批/立即触发/提前闭环取消/删除
workmate reminder update <reminderId> [--at "<YYYY-MM-DD HH:mm>"|--after 1800] [--title "..."] [--prompt "..."]
workmate reminder approve <reminderId>
workmate reminder run <reminderId>
workmate reminder cancel <reminderId>
workmate reminder delete <reminderId>

# 在 <workingDir>/.worktrees/<slug> 创建隔离 Git Worktree 分支
workmate worktree create <slug> --prefix agent/
workmate worktree list

# 确定性工作日 / 节假日核对（禁止凭记忆推算）
workmate workday [YYYY-MM-DD] [--next]
```

### 8. 管理周期性定时任务（`schedule`）

```bash
workmate schedule list
workmate schedule create \
  --title "每日服务巡检" \
  --weekly "1,2,3,4,5@09:30" \
  --tz Asia/Shanghai \
  [--skip-non-workdays] \
  --prompt-file ./.workmate/tmp/patrol-prompt.md
workmate schedule update <scheduleId> --daily 07:00 --tz Asia/Shanghai
workmate schedule update <scheduleId> --pause | --resume
workmate schedule delete <scheduleId>
workmate schedule bind <scheduleId> --bot <botId> --chat <chatId> --mode chat --notify non_empty [--skip-non-workdays]
workmate schedule unbind <scheduleId>
workmate schedule run <scheduleId>
workmate schedule history <scheduleId> [--limit 20]
workmate schedule clear-ended [--bot <botId>]
```

### 9. 跨运行时团队长期记忆（`memory`）

Memory 为所有原生与外部运行时提供统一的长期记忆库（四类分类：`feedback` 纠偏规则、`user` 用户偏好、`project` 项目决策、`reference` 外部指针；三级作用域：`bot` 全局、`chat` 群聊、`workspace` 工作区；支持双时态纠偏 `supersede`）。写入时将 `--title` 写为自包含核心结论或触发词（建议 ≤ 35 字）：

```bash
workmate memory list [--bot <botId>] [--scope bot|chat|workspace] [--type feedback|user|project|reference] [--status active|superseded|archived|all]
workmate memory search "<关键词>" [--bot <botId>] [--limit 20]
workmate memory get <memoryId>
workmate memory facets [--bot <botId>]

workmate memory upsert \
  --type feedback \
  --title "发布前必须核对灰度指标" \
  --content "团队要求每次发版先看核心接口 P95 与错误率 10 分钟再推进全量。" \
  [--scope bot|chat|workspace] [--scope-id <id>] [--tags "release,ops"] [--pin]

workmate memory update <memoryId> [--title "..."] [--content "..."] [--tags "a,b"] [--pin|--unpin]

workmate memory supersede <oldMemoryId> \
  --reason "已迁移至统一网关鉴权" \
  --type project --title "<新标题>" --content "<新结论>"

# 批量刷新经核验仍然准确的记忆时间戳（不改正文、不虚增更新计数）
workmate memory verify <memoryId1> [<memoryId2> ...] [--bot <botId>]

workmate memory forget <memoryId> --reason "临时迁移窗口已结束"
workmate memory delete <memoryId> [--hard]   # --hard 在 Agent 会话内需管理员审批卡片
```

### 10. 控制台全量管理 CLI（`bot` / `group` / `team` / `auth` / `identity` / `runtime` / `session` / `fs` / `ops`）

控制台可配置的全部资源均可通过 CLI 管理。权限采用分层 fail-closed 策略：
- **本机宿主机终端**（持有本机 `0600` `operator-token` 且无会话上下文）：完整管理权限。
- **飞书 Agent 会话内**：新建数字伙伴默认开启「允许管理员通过 CLI 管理控制台」（`adminCliControlEnabled: true`，存量伙伴可由管理员在飞书发 `/admin-cli on [botId|botName]` 立即开启，或直接调用 `workmate bot update <botId> --admin-cli` 触发关闭态 Bootstrap 飞书卡片确认开启）。仅当当轮（及合批全部消息）由 `bot.adminUsers` 中的人类通过私聊 / `@提及` / 活跃话题直接触发时放行（`peer-collab`/`peer-ask`/旁听/代答不透传）。涉及权限/管理员变更、可执行身份插件（`mode="plugin"`）变更、删除数字伙伴/运行时配置/协作小队、硬删除记忆、轮换只读密钥、排空入站或插件热更新等高危操作时，后端会**强制向管理员发送飞书交互审批卡片**确认；`approval decide` 强制禁止审批自身会话或任何 `console-admin:*` / `workmate_identity_*` 审批单，`console-login` 仅宿主机终端可用（飞书内用 `/console`）。

所有配置写入命令支持高频 flags + `--patch-json` / `--patch-file`（与当前配置深度合并，不丢未传字段和密钥）+ `--dry-run` 预览；运行 `workmate <domain> --help` 查看完整选项：

```bash
# 1) 数字伙伴管理（bot）
workmate bot list
workmate bot get <botId>
workmate bot auto-create --name "项目统筹" [--desc "..."] [--cwd /Users/demo/project] \
  [--wait --qr-out ./.workmate/tmp/qr.png] [--role-name "Leader" --role-prompt "..."]
workmate bot import --app-id cli_xxx [--name "..."] [--cwd /Users/demo/project]
workmate bot create --name "自定义伙伴" --app-id cli_xxx --secret-env LARK_APP_SECRET [--cwd /Users/demo/project]
workmate bot update <botId> [--cwd <dir>] [--runtime <preset>] [--profile <id>] [--model <m>] [--effort <lvl>] \
  [--role-name "..."] [--role-prompt-file <path>] [--reply-mode new-topic|reply|chat] \
  [--session-mode thread|per_message|chat] [--trigger-mode mention_and_active_thread|mention_only] \
  [--patch-json '{...}'] [--dry-run]
workmate bot set-avatar <botId> --file <PNG/JPG/WebP路径>
workmate bot enable|disable|toggle|reconnect|sync-profile|sync-chats|dream <botId>
workmate bot delete <botId>   # 破坏性操作：Agent 会话内自动触发管理员审批卡片

# 2) 群聊配置与多智能体协作（group / team）
workmate group list [--bot <botId>]
workmate group get <botId> <chatId>
workmate group sync [botId]
workmate group update <botId> <chatId> [--enable|--disable] [--cwd <dir>] \
  [--reply-mode inherit|new-topic|reply|chat] [--session-mode inherit|thread|per_message|chat] \
  [--trigger-mode inherit|mention_and_active_thread|mention_only] \
  [--role-mode inherit|append|override] [--role-name "..."] [--role-prompt "..."] \
  [--listener-on|--listener-off] [--listener-scope all|top_level] [--listener-mention-filter exclude_peer|any|none] [--listener-prompt "..."] \
  [--collab-on|--collab-off] [--collab-peer <openId|botId|名称[::分工]>] [--collab-coordinator <botId|名称|self>] [--sync-local-peers] \
  [--patch-json '{...}'] [--dry-run]
workmate group reset <botId> <chatId>
workmate group collab candidates <botId> <chatId>

# 持久化协作小队（team，单群至多绑定 1 队，SSOT 统一编排角色/目录/协作白名单）
workmate team list
workmate team get <teamId>
workmate team create --name "研发交付小队" [--desc "..."] [--cwd <dir>] [--shared-prompt "..."] \
  [--member <botId[:角色名[:分工简述]]>] [--max-hops 6] [--patch-json '{...}']
workmate team update <teamId> [--name "..."] [--cwd <dir>] [--shared-prompt "..."] [--patch-json '{...}'] [--dry-run]
workmate team delete <teamId>   # 破坏性操作：Agent 会话内自动触发管理员审批卡片
workmate team bind <teamId> <chatId> [--cwd <dir>] [--shared-prompt "..."] [--coordinator <memberId>] \
  [--max-hops <n>] [--reply-mode inherit|new-topic|reply|chat] [--session-mode inherit|thread|per_message|chat] [--force-replace] [--patch-json '{...}']
workmate team unbind <teamId> <chatId>
workmate team adopt-group <botId> <chatId> [--name "..."]
workmate team preview <teamId> <chatId> [--member <memberId|botId>]

# 3) 渠道开放平台与用户 OAuth 认证（auth）及成员身份沙箱（identity）
workmate auth status [--refresh]
workmate auth open-platform login [--wait] [--qr-out ./.workmate/tmp/open-qr.png]
workmate auth open-platform logout | apps
workmate auth user login <botId> [--wait] [--qr-out ./.workmate/tmp/user-qr.png]
workmate auth user revoke <botId>
workmate auth job <jobId> [--wait] [--qr-out <path.png>]
workmate identity status | enable | disable | me
workmate identity tool list | upsert --name <cmd> --mode <isolated-home|profile-env|token-exchange|lark-cli|git|gh> | remove <cmd>
workmate identity member list | upsert --union-id <unionId> | reset <unionId|slug> [--tool <cmd>]
workmate identity auth <begin|complete|verify|grant> --member <unionId|slug> [--tool <cmd>|--all]
workmate identity audit [--member <unionId>] [--tool <cmd>] [--limit <n>]

# 4) 运行时、并发上限与自定义 Profile（runtime）
workmate runtime list
workmate runtime models [--runtime <id>] [--profile <id>] [--refresh]
workmate runtime concurrency set --runtime <id> [--profile <id>] --max <0-32|default>
workmate runtime profile list [--runtime <id>]
workmate runtime profile create --runtime <id> --name "..." [--env KEY=VAL] [--patch-json '{...}']
workmate runtime profile update <runtimeId> <profileId> [--name "..."] [--patch-json '{...}']
workmate runtime profile probe <runtimeId> [profileId]
workmate runtime profile delete <runtimeId> <profileId>

# 5) 会话、模板与 Prompt 生成（session / template / prompt）
workmate session list [--bot <botId>]
workmate session preview <sessionId> [--max-events <n>]
workmate session unbind <routeKey>
workmate session sweep
workmate session collab list [--team <teamId>] [--chat <chatId>] [--bot <botId>] [--status active|all] [--window 24h|7d|30d|90d] [--q <text>] [--limit <n>]
workmate session collab show <taskKey>
workmate session dream list [--bot <botId>] | delete <sessionId>
workmate session triage list [--bot <botId>] | delete <sessionId> | clear [--bot <botId>]
workmate template list | reset
workmate prompt generate --kind role|listener --desc "<需求描述>" [--bot <botId>] [--chat <chatId>]

# 6) 宿主机目录浏览（fs）与观测枢运维诊断（ops）
workmate fs ls [path]
workmate fs mkdir --parent <dir> --name <name>
workmate ops cockpit | diagnostics | checkpoint
workmate ops events [--limit <n>] [--trace <traceId>]
workmate ops observability [--window 24h|7d|30d|90d] [--bot <id>] [--chat <id>] [--refresh-storage]
workmate ops peer-collab [--window 24h|7d|30d|90d] [--bot <id>] [--chat <id>] [--limit <n>]
workmate ops clear-split-brain <botId>
workmate ops viewer rotate-secret
workmate ops console-login [--bot <botId>] [--name <标签>]   # 仅宿主机终端可用，不向 Agent 会话签发
```

### 11. 高危操作审批、结构化静默与运维自检

```bash
# 向当前飞书群/私聊发送高危操作交互审批卡片并阻塞等待（批准返回退出码 0，拒绝/超时返回退出码 2）
workmate approval request --tool "deploy-prod" --reason "发布生产配置变更" [--timeout 300]
workmate approval list
workmate approval decide <approvalId> <allow_once|allow_session|reject>   # 禁批自身会话及 console-admin/identity 审批单

# 向当前飞书群/私聊发送结构化提问卡片（支持选项点选与自定义输入，回答/跳过退出码 0，超时/取消退出码 2）
workmate ask --question "请选择发布策略" --option "灰度发布 (Recommended)::先放 10% 流量" --option "全量发布" [--multi-select] [--timeout 300]
workmate ask list
workmate ask answer <questionId> (--skip | --answers-json '[{"id":"q1","selected":["灰度发布"]}]')

workmate silence --reason "常规确认消息，无需介入" [--force]
workmate db status | backup | verify | compact
workmate doctor
workmate lifecycle status | drain [--wait] [--timeout 120] [--reason "..."] | resume-intake
workmate plugin status [--check] | check [--force] | update [workmate|all] [--version <vX.Y.Z>] [--no-wait] | force-drain
```
