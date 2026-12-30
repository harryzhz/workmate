---
name: workmate
description: WorkMate 数字伙伴控制台辅助技能与全量 CLI。用于查询/配置控制台全部对象（数字伙伴、群聊路由与多智能体协作、开放平台/OAuth 认证、运行时与 Profile、会话、定时任务、提醒、记忆、模板与观测运维），以及在协作会话中发送富媒体/卡片、读取历史消息、创建隔离 Git Worktree 分支与触发审批/提问卡片。
---

# WorkMate CLI 技能

会话首轮与自动化任务通过 `<system_reminder>`（`<role>`、`<proactive>`、`<memory>`、`<lark_context>`、`<collab_peers>`、`<substitute>`、`<listener>`、`<schedule>`、`<reminder_trigger>`、`<dream_job>`）注入上下文与约束，并通过环境变量自动注入 `workmate` CLI（零密钥暴露，自动绑定当前会话上下文）。**任意命令均支持离线 `workmate <cmd> --help` / `workmate <cmd> <sub> --help` 查精确选项；未知 Flag 将直接报错并给出纠偏建议。**

## 一、核心使用边界

1. **产物目录规范**：
   - 工作区级桥接产物（引用附件、待上传图表、临时文件）统一写 `<workingDir>/.workmate/`（自动 gitignore），**禁止写 `.local/`**。
   - 主动代码修复统一用 `workmate worktree create <slug>` 在 `<workingDir>/.worktrees/<slug>` 隔离开发，**禁止直改主目录分支**。
2. **输出、静默与合规红线**：
   - 常规文字/Markdown 回复直接作为本轮最终响应输出（默认仅发最终回复，中途思考不刷屏），不要再用 `workmate send` 重复发同一正文。
   - **飞书合规红线**：回复严禁含手机号或邮箱，否则会被安全策略拦截导致对方收不到消息。
   - **交互确认卡片优先**：需要用户做单选/多选确认、一次性确认多个问题或补充自定义新选项时，优先调用内置交互提问工具（`ask_question` / `AskUserQuestion` / `ask_user_question`）或 `workmate ask` 发送飞书交互卡片，避免仅用纯文字列出选项让用户手打（简单是非追问除外）。
   - 仅发送本地图片/文件、原始 Schema 2.0 卡片 JSON、长等待前中途播报或授权范围内的跨目标推送时才用 `workmate send`。
   - 仅在旁听、活跃话题免 @ 续聊或提醒/定时巡检判断**整轮无需发任何飞书消息且准备立即结束**时调 `workmate silence --reason "<原因>"`；若同轮前面有未发往飞书的待送达正文，未传 `--force` 会拦截并以**退出码 1**报错（长任务中途、等 `schedule` 或后台任务完成二次唤醒时严禁误静默）。显式 `@`（`trigger="mention"`）或私聊禁静默。

## 二、高频会话命令速查

### 1. 上下文、伙伴、群聊与成员 OpenID

飞书 `open_id`（`ou_xxx`）按飞书应用隔离，禁止跨应用混用或编造；正文 `@` 语法：`<at id="ou_xxx">姓名</at>`（不在群内则直接写姓名并注明「不在本群」）。

```bash
workmate context                                      # 当前会话 botId/chatId/话题锚点
workmate bots                                         # 已接入数字伙伴状态
workmate chats [--bot <botId>]                        # 已加入飞书群聊
workmate members --query "<姓名或邮箱>"                # 推荐按关键词查本群成员 OpenID
workmate members [--bot <botId>] [--chat <chatId>]    # 查看整群成员
workmate users search "<姓名或邮箱>" [--bot <botId>]   # 当前伙伴应用视角搜人
```

### 2. 发送图片、附件、卡片与通知（`send`）

> 多行正文请用 `<<'EOF'` heredoc 或 `--content-file <UTF-8路径>`，勿手写字面量 `\n`。受限会话仅允许向当前作用域（或定时任务绑定目标）发送。

```bash
# 图文卡片（![说明](img:0) 指定图位，省略附末尾；--image-mode 支持 fit_horizontal|medium|small|tiny）
workmate send --image ./.workmate/tmp/chart.png --image-mode small <<'EOF'
## 指标趋势
![延迟趋势](img:0)
EOF

workmate send --file ./.workmate/tmp/report.pdf "完整报告见附件。"
workmate send --top-level --title "阶段通知" --mention "ou_xxx:姓名" --content-file ./.workmate/tmp/summary.md
workmate send --card-file ./.workmate/tmp/card.json
```

### 3. 多智能体协作（`peer`）

仅当本群开启协作并配置白名单后可用，自动区分同机 LocalBus 直通与跨机飞书原话题：
- **`peer handoff`**：回合末主回复发出后自动投递（同机支持 `--context-file <[标签::]路径>`，严禁跨机或 `--immediate` 携带；禁正文手写多个 `@Bot` 或贴大段日志）。
- **`peer ask`**：仅限同机（`mode="local"`）**1–2 分钟内单点口径确认/轻量只读查核**（默认 120s，上限 600s，不刷屏群聊）；**多步复核、改代码或长排查必须直接用 `peer handoff`**，严禁先 `peer ask` 超时再交棒。

```bash
workmate peer list
workmate peer status
workmate peer handoff --to "<伙伴名|botId|openId>" --summary "<核心结论>" \
  [--pr "<URL>"] [--doc "<URL>"] [--branch "<分支>"] [--context-file "调研::./.workmate/tmp/plan.md"]
workmate peer ask --to "<同机伙伴>" --question "<单点问题>" [--branch "<分支>"] [--timeout 120]
workmate peer stop --to "<同机伙伴>" [--scope ask|turn|all]
workmate peer stop --ask-id "<askId>"
```

### 4. 历史消息与单条消息读取（`history` / `message`）

本机 Bot 发出的普通 Schema 2.0 卡片会持久化 Markdown 供历史回填。飞书 `/usage` 和 `/usage refresh` 的订阅额度卡仅私聊发送给发起命令的人类管理员，不写入回填记录。高频读取可加 `--compact` 减少输出。

```bash
workmate history --limit 30 [--compact]               # 当前话题最近 30 条
workmate history --thread none --limit 30 [--compact] # 整群主消息流
workmate message om_xxx [--no-download] [--raw] [--download-dir ./.workmate/attachments/quoted]
```

### 交互页生成与离线预检

按问题设计构图，让用户直接操作图中的对象。草稿不执行生成的脚本。能提前给出真实反馈时，先写完整 CSS，再尽早闭合控件与结果所在的局部容器，不必等整个围栏写完。控件用唯一、稳定的 `id`，以英文字母开头，仅含英文字母、数字、下划线和连字符，最长 48 个字符。

- 离散比较可用同一父元素下至少两个同 `name` 的 `radio`，仅一项 `checked`。每项配 `label[for]`，在控件后放非空结果，用 `#a:checked ~ .result-a` 这样的规则逐项切换。不同区块的单选组请用不同的 `name`，同名跨块会暂停编辑并保留已选项。下拉框需要能通过 CSS 选项状态切换后方的结果，依赖脚本的下拉框等终稿再启用。
- 只有直接读数和线性比例能准确表达关系时才用草稿滑杆。选 `div`、`section`、`fieldset`、`figure` 或 `label` 作父元素，直接子元素中先放唯一的 `output[for]`，再放唯一的 `input[type=range]`。让 `for` 指向滑杆的 `id`，用空属性 `data-wm-range` 声明联动。`output` 只放等于初值的数字，单位写在外面。沙箱只更新这个数字和父元素的 `--wm-ratio`（0 到 1）。
  - 滑杆的父元素未闭合时，草稿会禁用滑杆。写完读数、滑杆和联动图形就闭合父元素，后续里程碑、说明等另起同级块。
  - 显式写出十进制 `min`、`max`、`step`、`value`，整数部分最多 7 位，小数部分最多 6 位。初值在范围内并对齐正步长。每帧最多声明 16 个滑杆，每个最多 100000 步。未声明或声明无效的滑杆可能要等终稿才能使用。
- 草稿保留固定名称、阈值和能随输入准确联动的纯 CSS 结果。需要脚本计算的辅助读数、状态文字和图标先留空，选中样式和高亮保持中性。例如里程碑写成 `<li>校对 50%<span></span></li>`，不要按初值预填完成判断或勾选图标。预览会暂缓显示联动块内带 id 的独立数字辅助槽（直接子元素 small 或无 for 的 output），固定事实和单位请另放。
- 非线性图形和复杂计算留到终稿。绑定事件后立即按控件当前值重算读数、图形和每项状态，输入变化时同步更新。例如进度为 41% 时，若题目也要求剩余比例，应同步显示 59%。

生成原生交互页时可用 `workmate page check < reply.md`。标准输入为可公开的正文和唯一末尾 `workmate-page` 围栏。只在本地检查，不执行、发布或回显源码。失败时根据 `reason` 和 `hint` 只修当前页并复验一次。通过时 `repairs` 列出发布前可自动修正的项目。不要将私有内容作为测试输入。首屏与操作仍需在浏览器核对。

### 5. 一次性跟进提醒（`reminder`）、Worktree 与工作日

`reminder` 到期触发一次自动归档；**群聊必填 `--mention <open_id:负责人>`**（可选 `--cc <open_id:抄送人>`、`--urgency high`）；创建前先 `list` 去重，单链限续查 3 次 / 14 天 / 指令 ≤ 2400 字：

```bash
workmate reminder list [--status active|archived|all] [--compact]
workmate reminder create --title "跟进发版结果" (--at "2026-12-20 15:00" | --after 3600) \
  --mention "<open_id>:<负责人>" [--cc "<open_id>:<关注人>"] [--kind delegation] \
  [--worktree "<path>" --branch "<branch>" [--pr "<url>"]] \
  --prompt "检查进展：已闭环调 workmate silence 静默；否则 @ 负责人同步状态。"
workmate reminder update <reminderId> [--at "<YYYY-MM-DD HH:mm>" | --after 1800] [--title "..."] [--prompt "..."]
workmate reminder approve | run | cancel | delete <reminderId>

workmate worktree create <slug> --prefix agent/       # 隔离分支至 <workingDir>/.worktrees/<slug>
workmate worktree list
workmate workday [YYYY-MM-DD] [--next]                # 确定性中国工作日/节假日核对
```

### 6. 周期性定时任务（`schedule`）

```bash
workmate schedule list
workmate schedule create --title "每日巡检" --weekly "1,2,3,4,5@09:30" --tz Asia/Shanghai \
  [--skip-non-workdays] --prompt-file ./.workmate/tmp/patrol.md
workmate schedule update <scheduleId> (--daily 07:00 --tz Asia/Shanghai | --pause | --resume)
workmate schedule bind <scheduleId> --bot <botId> --chat <chatId> --mode chat --notify non_empty [--skip-non-workdays]
workmate schedule unbind | run | delete <scheduleId>
workmate schedule history <scheduleId> [--limit 20]
workmate schedule clear-ended [--bot <botId>]
```

### 7. 跨运行时团队长期记忆（`memory`）

四类：`feedback`（纠偏）/ `user`（偏好）/ `project`（决策）/ `reference`（指针）；三级作用域：`bot` / `chat` / `workspace`；`--title` 建议 ≤ 35 字自包含核心结论：

```bash
workmate memory list [--bot <botId>] [--scope bot|chat|workspace] [--type feedback|user|project|reference] [--status active|superseded|archived|all] [--compact]
workmate memory search "<关键词>" [--bot <botId>] [--limit 20] [--compact]
workmate memory get <memoryId>
workmate memory facets [--bot <botId>]
workmate memory upsert --type feedback --title "<核心结论>" --content "<正文>" [--scope chat|workspace|bot] [--tags "a,b"] [--pin]
workmate memory update <memoryId> [--title "..."] [--content "..."] [--tags "a,b"] [--pin|--unpin]
workmate memory supersede <oldId> --reason "<替代原因>" --type project --title "<新标题>" --content "<新结论>"
workmate memory verify <memoryId1> [<memoryId2> ...]
workmate memory forget <memoryId> --reason "<原因>"
workmate memory delete <memoryId> [--hard]   # --hard 会话内需管理员审批卡片
```

### 8. 高危审批、交互提问与静默（`approval` / `ask` / `silence`）

```bash
# 发送高危审批卡片并等待（批准退出码 0，拒绝/超时退出码 2；会话内 LLM 严禁代批任何 approval decide）
workmate approval request --tool "deploy-prod" --reason "发布生产配置变更" [--timeout 300]
workmate approval list

# 发送交互提问卡片（回答/跳过退出码 0，取消或授权超时退出码 2，普通提问待答 pending 退出码 3；每题自动支持自定义补充新选项）
# 普通提问的 --timeout 单位为秒，默认 3600（1 小时），范围 5 至 43200（12 小时）。审批和方案确认沿用原时限。
# pending 表示已结束前台等待，原卡仍可答。停止依赖决定的步骤并结束本轮，不猜答案、不重问、不轮询。
# 仅在已确认送达时引导原卡作答。未确认送达时按工具提示说明可用入口。
# 日常向人提问省略 --timeout，仅按用户明确要求或专项测试另设，不用几秒超时提前结束。
# 卡片已送达就不再另发等待提醒或复述问题、选项。保留真实进展、风险和最终答复。
# 提交后自动在原会话续办一次。跳过不代表授权，审批仍须明确同意。超长内容见原对话同名编号附件。
# 单题单选 / 多选（--required 标记必填）
workmate ask --question "请选择发布策略" --header "发布方式" \
  --option "灰度发布 (Recommended)::先放 10% 流量观察" --option "全量发布::直接全量生效" \
  [--multi-select] [--required]

# 多题同时确认（含单选 + 多选 + 自定义补充，推荐 --questions-file - 配合 heredoc 免 shell 转义）
workmate ask --questions-file - <<'EOF'
[
  {"id":"env","header":"发布环境","question":"选择目标部署环境","required":true,"options":[{"label":"Staging","description":"预发验证"},{"label":"Prod","description":"生产发布"}]},
  {"id":"checks","header":"验收项","question":"需要执行哪些检查？（可多选并在下方补充新项）","multiSelect":true,"options":[{"label":"单元测试"},{"label":"E2E 冒烟"},{"label":"UI 亮暗复核"}]},
  {"id":"notes","header":"补充说明","question":"还有其他需要特别注意的事项吗？"}
]
EOF

workmate ask list
workmate ask answer <questionId> (--skip | --answers-json '[{"id":"q1","selected":["灰度发布"]}]')

# 整轮静默（若存在未送达正文且未加 --force，返回退出码 1 并拒绝静默）
workmate silence --reason "常规确认，无需介入" [--force]
```

---

## 三、控制台全量管理与宿主机运维（扩展参考）

控制台全量配置管理（`bot` / `group` / `team` / `auth` / `identity` / `runtime` / `session` / `template` / `prompt` / `fs` / `ops`）与宿主机服务/数据库/热更运维（`start` / `stop` / `restart` / `migrate` / `db` / `doctor` / `lifecycle` / `plugin`）完整命令与权限边界，请按需查阅同目录 **`references/admin-cli.md`**，或直接运行 **`workmate <domain> --help`**。
