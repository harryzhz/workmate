# 会话管理机制与场景示例

本文档系统说明 `workmate` 在飞书（Lark）消息拓扑与 DeepSeek Harness（DSH）会话之间的映射、路由、复用、热切换与自动归档机制，并给出典型配置模式下的端到端示例。

> 核心源码参考：
> - 路由与上下文协议：[packages/channels/lark/src/router.ts](../../packages/channels/lark/src/router.ts)、[packages/channels/lark/src/types.ts](../../packages/channels/lark/src/types.ts)、[packages/channels/lark/src/lark-transport.ts](../../packages/channels/lark/src/lark-transport.ts)
> - 会话编排与生命周期：[packages/workbench/src/session-coordinator.ts](../../packages/workbench/src/session-coordinator.ts)、[packages/workbench/src/inbound-pipeline.ts](../../packages/workbench/src/inbound-pipeline.ts)、[packages/workbench/src/store.ts](../../packages/workbench/src/store.ts)、[packages/workbench/src/workspace-grouping.ts](../../packages/workbench/src/workspace-grouping.ts)
> - 特殊会话与交互入口：[packages/workbench/src/slash-commands.ts](../../packages/workbench/src/slash-commands.ts)、[packages/workbench/src/schedule-notifier.ts](../../packages/workbench/src/schedule-notifier.ts)、[packages/workbench/src/reminder-service.ts](../../packages/workbench/src/reminder-service.ts)、[packages/workbench/src/dreaming-service.ts](../../packages/workbench/src/dreaming-service.ts)

---

## 1. 核心数据模型与状态分层

系统采用 **「单一会话实体 + 多路由别名索引」** 的解耦模型，通过四套互补状态维护「飞书对话实体 ↔ DSH 会话」的完整生命周期：

```mermaid
flowchart LR
    Lark["飞书消息事件\n(app_id, chat_id, msg_id, root_id, thread_id)"]
    RK["routeKey 计算\n{larkAppId}:{chatId}:{scopeId}"]
    IDX["store.routeAliases\n多路由别名索引 (alias -> primary)"]
    B["store.bindings\n活跃会话主绑定 (1 会话 = 1 条记录)"]
    M["store.managedSessions\n受管会话台账 (上限 600)"]
    H["manager.handles & pendingAcquires\n按 sessionId 索引句柄 + 同路由创建合并锁"]
    D["DSH Session & WorkspaceRegistry\nplugin:workmate/origin + 侧边栏归属/归档"]

    Lark --> RK
    RK --> IDX
    IDX --> B
    RK --> B
    B --> H
    B --> M
    H --> D
    M --> D
```

| 状态层 | 存储位置 | 键值映射 | 核心职责 |
|---|---|---|---|
| **活跃路由绑定 `bindings` + 别名索引 `binding_aliases`** | SQLite WAL 主库 `$WORKMATE_HOME/workmate/workmate.db`（外键级联） | 主键 `routeKey` → `LarkSessionBinding`（含关联 `aliasRouteKeys`）；`aliasRouteKey` → `primaryRouteKey` | 用于查找可复用的会话与话题。多 Bot 群还会核对本伙伴的参与记录；支持多飞书锚点（原引用根、升级后话题根、`omt_*` 话题 ID、`chat` 模式直发消息 ID）透明指向同一份主绑定，确保单点真相且 UI 会话列表不重复 |
| **受管会话台账 `managed_sessions`** | 同上（按 `lastActivityMs` 淘汰，上限 600 条） | `sessionId` → `LarkManagedSession` | 覆盖所有桥接创建的会话（含 `per_message`、已解绑会话、`schedule`、`reminder`、`dreaming`），支撑**超时兜底归档**与 **Dreaming 增量整理** |
| **进程内句柄与并发控制** | `SessionCoordinator` 内存 `SessionActor`（5 态：`creating → idle → running → closing → archived`）与 `pendingAcquires` | `sessionId` → `SessionActor`（持有 `AgentHandle` 与 FIFO 串行队列）；`primaryRouteKey` → `Promise` | 按 `sessionId` 独占管理运行时句柄与回合串行化避免覆写泄漏；同路由并发首消息串行复用单次创建；`running` 期间阻塞空闲归档与抢占释放 |
| **DSH 原生归属与溯源** | DSH Session 事件流 + `workspaceRegistry` | `sessionId` → `plugin:workmate/origin` & `workspaceId` | 挂载到目标工作区、经 `SessionTitleGuard` 维护会话标题净化、供定时任务/提醒反推来源群与话题、供启动期历史会话识别与归档 |

---

## 2. 飞书消息拓扑与 `routeKey` 计算规则

理解群聊会话复用前，需先明确飞书 IM 在三种回复形态下发给机器人的字段差异：

| 飞书消息形态 | 触发方式 | `root_id` | `parent_id` | `thread_id` |
|---|---|---|---|---|
| **顶层消息** | 群主消息流直接发送 | 无 | 无 | 无 |
| **普通引用回复** | 用户点击「回复」或机器人调用 `im.message.reply(reply_in_thread: false)` | 指向引用链最初的顶层消息 ID | 指向直接被引用的消息 ID | 无 |
| **飞书原生话题** | 在话题内回复，或机器人调用 `im.message.reply(reply_in_thread: true)` | **指向该话题的根消息 ID** | 指向话题根消息或被引用消息 ID | `omt_...`（话题容器 ID） |

### `routeKey` 统一格式与别名同步

```text
{larkAppId}:{chatId}:{scopeId}
```

不同触发路径下 `scopeId` 的计算规则如下：

| 场景 / 会话模式 | 入站 `scopeId` 计算方式 | 回复后自动挂载的路由别名（`syncReplyRouteAliases`） |
|---|---|---|
| 私聊 · `p2pSessionMode = chat`（每人一个会话） | `p2p` | 无（固定单键） |
| 私聊 · `p2pSessionMode = per_message`（每条消息新建） | `msg:{messageId}` | 无（单轮即解绑） |
| 群聊 · `sessionMode = thread`（按话题复用） | 优先 `msg.rootId ?? msg.threadId ?? msg.messageId`；若 `rootId` 未命中活跃绑定且 `threadId` 存在，自动回退检查 `msg.threadId` | 1. 飞书返回的 `sent.rootId` 与 `sent.threadId`；<br>2. 非话题消息按 `new-topic` 升级为话题时的 `msg.messageId`；<br>3. `replyMode = chat` 群内直发时的 `sent.messageId` |
| 群聊 · `sessionMode = chat`（全群共享） | `chat` | 无（全群固定单键） |
| 群聊 · `sessionMode = per_message`（每次新建） | `msg:{messageId}` | 无（单轮即解绑） |
| 群聊 · 斜杠命令（`@Bot /status` 等） | `groupSessionMode === 'chat'` 时用 `chat`，否则按 `thread` 规则解析 | 同绑定透明解析（在原引用或新话题内发 `/new` 均作用于同一会话） |
| 定时任务 / 提醒事项推送后回写 | 发回原话题时用 `replyToMessageId`；群内直发时用 `sent.messageId` | 若飞书返回 `sent.threadId`，同步挂为别名；替换同路由旧会话时安全释放空闲旧句柄 |

Apps 在 `per_message` 下仍按原消息隔离。正文送达后，后台任务用本题身份和原受众回执复核发布权限，不创建可复用绑定。飞书只发终稿入口。停止指令先精确匹配运行中的回合、入站请求和后台生成。群顶层没有命中时，只在同一伙伴、群和发起人范围内按原始开始时间选择最近任务，重叠的同一消息只计一次。

> **CLI 与提醒锚点跟随**：正在执行互动回合的会话（`ExecutingTurnContext`）会以当前执行回合的真实消息/话题上下文为第一真相，确保 `workmate send` / `workmate history` / 提醒创建精准命中当前话题（兼容 `sessionMode: chat`、`per_message` 与历史多别名绑定）；无活跃执行回合时再回退读取持久化绑定的最新 `om_*` 锚点。

---

## 3. 分层配置与生效优先级

会话行为由 **智能体默认配置（`LarkBotConfig`）**、**群聊独立覆盖（`LarkGroupConfig`）** 和 **主动监听规则（`group.listener`）** 三层共同决定：

| 配置项 | 智能体默认 | 群聊覆盖 | 主动监听（`listener`）命中时 | 活跃话题续聊（`active-thread`）命中时 |
|---|---|---|---|---|
| **会话策略 (`sessionMode`)** | `groupSessionMode`（默认 `thread`） | `inherit` / `thread` / `per_message` / `chat` | **强制用 `listener.sessionMode`**（默认 `per_message`） | **强制为 `thread`** |
| **回复方式 (`replyMode`)** | `groupReplyMode`（默认 `reply`，UI 称「引用回复」） | `inherit` / `new-topic` / `reply` / `chat`（新群默认 `new-topic`） | **未在话题中时**用 `listener.replyMode`；**已在话题中时锁定 `new-topic`** | 若原为 `listener` 且无 `threadId` 则用 `listener.replyMode`，其余锁定 `new-topic` |
| **触发方式 (`mentionTriggerMode`)** | `mention_and_active_thread` / `mention_only` | `inherit` / 覆盖 | 不受此项控制，由监听过滤规则决定 | 决定是否允许 `mention` / `listener` / `schedule` / `reminder` 话题免 `@` 续聊 |
| **空闲归档 (`idleCloseMinutes`)** | 默认 `720`（12 小时，0 为关闭） | 可选覆盖（新群默认 `360` 分钟） | 继承群 / 智能体生效值 | 继承群 / 智能体生效值 |
| **允许静默跳过 (`allowSilentEmptyReply` / `active-thread`)** | 固定 `false` | 固定 `false` | 由 `listener.allowSilentEmptyReply` 决定（默认 `true`） | 原为 `listener` 话题时继承 `listener.allowSilentEmptyReply`，且所有纯 `active-thread` 续聊均允许通过 `workmate silence` 或 `<no_reply/>` 静默跳过（若与显式 `@Bot` 同批合批则保持禁静默） |
| **完成后自动关闭 (`autoCloseAfterCompletion`)** | 仅 `per_message` 时为 `true` | 仅 `per_message` 时为 `true` | `listener.autoCloseAfterCompletion \|\| listener.sessionMode === 'per_message'` | 固定 `false` |
| **运行时与工作目录** | `agentPreset` / `model` / `reasoningEffort` / `defaultWorkingDir` | `runtimeMode: override` 与 `workingDir` 可独立覆盖 | 继承群 / 智能体生效值 | 继承群 / 智能体生效值 |

> **关键设计不变量**：
> 1. **已在话题内则留话题（`resolveReplyModeInContext`）**：当入站消息已处于飞书原生话题中（`Boolean(msg.threadId)`）时，无论命中 `@Bot`、斜杠命令、活跃话题、代答还是主动监听，均固定以 `replyMode = 'new-topic'`（`reply_in_thread: true`）在原话题内回复，不会把回复甩到群主消息流外面；仅当消息尚未进入话题（`!msg.threadId`）时，才按配置的 `replyMode` 决定新建话题、普通引用回复还是群内直发。
> 2. **代答模式自动升级**：当命中 `substituteMode`（`@代答目标`）时，若 `activeThreadFollowup === true` 且群会话模式为 `per_message`，路由器会自动升级为 `thread` 以支持话题内持续跟进。

---

### 群话题首条消息的状态表情

按话题复用会话时，可在数字伙伴或群设置里开关「话题根消息状态表情」。开始处理和原话题追问显示「在做了」(`OnIt`)，等待提问或审批显示「稍等」(`OneSecond`)。同话题还有排队、执行或交棒任务时继续显示处理中。最终答复送达后，负责人把首条消息的表情换成「已完成」(`DONE`)。中间播报、静默、取消、撤回或投递失败都不会触发完成表情。

状态表情是可选反馈。关闭表情或写入失败不影响任务状态。工作台、群顶栏、`/tasks` 和 Pin 卡共用同群话题台账。任务按根消息和话题别名归并，伙伴接力和会话切换沿用原任务。

- **待确认**优先显示仍需人操作的提问和审批。同一话题有多张卡时只计一次。晚答已排队时转入续办，接收失败后恢复原卡。其他未答卡仍保留待确认。
- **进行中**包括执行中、排队、有效接力和明确的同话题跟进。手动重开也在此列，详情会标明原因。每次交棒单独等待指定伙伴接手，同话题的其他答复不会结束接力。跟进失败后，有剩余跟进时保留异常提示，取消其余项仍显示异常。
- **已完成**包括手动结单和自动完成。普通问答与监听回复在最后一轮最终答复完整送达、其他执行全部结束、交棒结果已知且无剩余工作时自动完成。自动完成保留会话和绑定，追问或有效续办仍可接手。
- **异常**保留失败、中断及投递不明的记录。**待核实**保留未产生独立结果、静默或历史证据不足的记录。两类都能从看板进入列表筛选。仅过程消息、交互卡或部分回执不能证明完成。

手动结单仍沿用 `/done`、`/close` 和看板操作原有的权限与会话处理规则。结单保存失败时保留当前会话。手动结单后，只有明确重开或收到飞书创建时间晚于结单时间的人类新消息才会重开。恢复执行、迟到回执、机器人消息和缺少可信时间的消息都保留手动结单状态。

每个群话题在重开后仍保留最近一次手动结单时间。接单和写入回复时都会核对原消息时间，重启后也一样。手动结单前的请求可以补发正文，但不会更改当前话题的关联会话、轮数或状态表情。改名、保存摘要和刷新看板不影响判断。

指定伙伴接手时，系统按群、话题、触发消息和接收身份核对交棒。即使消息更早或另一伙伴已回复同一消息，尚未接手的指定伙伴仍能接单。预约不算接手。接收方通过伙伴路由校验后即可接单，即使发送方在接收方答复后才取得回执，也不会重新挂起接力。每个接收者的有效回复只记一次，独立的跟进失败仍保留。

飞书指定伙伴在执行前因客套或分流静默，或因历史不全、轮次上限被拦截时，只结束与已核验的发送方、群、话题、触发消息和接收伙伴及应用匹配的接力。发送回执和退出顺序不影响结果，重启后也不会重新挂起。静默和拦截不计回复，不触发完成表情。其他待接手目标、独立失败和较新的结果继续保留。拦截不会阻止后续合法入站。

同话题并发执行按开始时间排序，同一毫秒内按原接单次序区分。每轮结束即保存最新已决结果、来源消息、可信时间和会话，仍有执行或排队时继续显示进行中。重启后，较早轮次的有效补发只增加一次回复轮数，不能覆盖较新轮次的成功或失败。来源时间不可信时留空。

放弃恢复、禁用或停机时无法继续的请求，在清除待处理记录的同一事务中按原接单顺序记录中断。中断提示不增加回复轮数。较旧请求中断时保留较新的结果。

Apps 确认撤回后立即阻止重投。待处理记录删除成功后，只刷新受影响的话题，延迟补写也遵循同一规则。撤回不增加轮数。没有其他工作时，已有送达结果的任务恢复原结果，首轮未完成的任务显示中断。

跟进失败后的重试在接单时绑定当次失败。重启恢复在认领待处理记录前逐条取回原关联，确认送达后只解除匹配的失败。接力不属于跟进重试，恢复旧版在途记录时会忽略接力误绑的失败标识，同批真人重试仍保留自己的关联。等待回执期间再次失败会保留新异常，同时记录成功补发的轮数和会话。已送达消息的普通重放不能重复记账或消除异常。

合批回复沿用原投递目标。收到回执时，按原接单顺序从同话题仍有效的请求中选最新一条，使用该请求的来源、可信时间和重试关联。投递期间有撤回就重新选取。整批只记一轮，同时记录本批所有有效来源。全是旧请求或有效请求已全部撤回时不记账，也不显示本轮完成表情。恢复补发遵循同一规则。看板摘要、标题和成员名称等展示文本统一脱敏，跳转链接单独按权限生成。

普通最终回复由认领该批消息的投递流程一次结算，热更续接沿用同一规则。只有渠道明确拒绝卡片且允许降级时，才改发富文本。发送失败、回执未知（含缺少有效消息标识）或仅部分分段确认送达时，每批只记一条脱敏错误审计和一次投递错误指标，保留已确认段数。不补发正文或异常提示，不记整批成功，不交棒，也不触发模型冷却。目标撤回和用户停止仍按取消流程处理。

提问和审批登记时按卡片编号关联原群和话题。旧请求在话题重开后新发起的交互仍可正常处理，但不会让看板进入等待。恢复普通提问时沿用登记时的关联。即使发卡失败，只要控制台仍可处理，看板就保留「待确认」。同一话题跨会话的最后一项结束后才解除等待。重启会恢复有效的普通提问，清除已失效的等待。重开时若仍有待处理项，恢复「待确认」，否则等实际接单后才显示「在做了」。

删除数字伙伴前，系统用原身份清理它在话题首条消息上管理的表情。确认清理成功后，才按需取消看板置顶和移除群顶栏入口。无法确认时返回 `409`，保留配置、未确认的表情记录和看板入口，支持重试。删除成功后，后续状态由新负责人更新。

### 普通提问的等待与续办

飞书普通提问在原卡展示题内编号、问题和选项全文。卡片超出容量时，先在同一对话发送脱敏的编号文本附件，投递失败时保留控制台答题入口。单批最多 16 题，每题最多 20 项，规范化后的整批数据上限为 256 KiB，超过时明确要求拆分。

- 新发普通提问默认等待 1 小时。`workmate ask --timeout` 按秒指定，默认 3600，低于 5 秒按 5 秒计，超过 43200 秒按 12 小时计。CLI 为 HTTP 响应另留 30 秒。宿主显式设置的更短时限和取消信号仍生效。
- 等待期内回答直接交回原调用。到点只释放前台等待，保留原卡和话题待回复状态，不刷新表单。`workmate ask` 返回 `pending`、退出码 3，调用者应结束本轮，不猜答案、不重问或轮询。审批仍按超时拒绝处理，方案确认不开放晚答。
- 日常向人提问省略 `--timeout`，仅按用户明确要求或专项测试另设。普通卡已送达就不再复述问题和选项。本轮只有一条输入、没有中途补充，且原卡仍待答时，空回复或纯静默标记不再触发额外消息。发卡失败或尚未确认送达时，保留实际进展和风险，提示一次控制台答题入口。发送前按最新回执更新指引，卡片已送达就移除过时的指引。只有带指引的过程消息拿到有效消息标识，才省略后续重复指引。回复卡被拒后若改发分段富文本，会在发送指引所在段前再核对原卡，只用该段的回执判断是否需要补发指引。合批、免点名续聊和中途补充同样适用，进度气泡不显示「无需回复」。模型主动静默时只发必要的答题指引，不发送被静默的正文。用户停止任务或撤回提问来源后不再补发指引。
- 飞书明确限流后，带提问指引的回复在每次重试前复查当前执行和原卡投递状态。停止或撤回后不再重试。原卡已送达时只发实际正文，纯指引直接跳过。已在途的请求按实际回执记录。
- 带提问指引的独立进展和工具进展，首次发送、限流重试、分段回退都按实际投递结果收尾。只补回未发或明确拒收的正文。已调用发送接口但回执未知或缺少消息标识时，正文不重发，也不算送达。最终结论照常发送，仍需答题入口时按原卡最新状态补一次。用户中途停止后不再续发或交棒，只按有回执的分段记录回复，保留已有回复的监听会话绑定。
- 待答记录和已排队的回答保存在本机 SQLite，最多同时保留 128 张，达到上限拒绝新提问。等待期间跳过自动空闲归档。明确取消、撤回、解绑或停用时关闭提问。热更新后按原会话和权限恢复。
- 普通提问超时后，回答或跳过触发的新一轮入站审计标为「提问续办」，摘要不包含题目、选项、答复或答题人信息。重启恢复仍按实际次数标记，例如「重启自动恢复 #2」。
- 同一提问只接收一份答案。原生计时提问可向仍在执行的原轮投递，其余回答按原会话串行排队，禁止合批、自动转向别的会话或借用管理员身份。续轮保留原发起人的普通答题资格，私聊还需匹配当前绑定与准入名单。旧绑定仅在缺少 `chatType` 时按绑定的 `trigger` 识别会话类型，`p2p` 为私聊，其余为群聊。发卡、提交和恢复都拒绝与显式类型冲突的请求。管理员代答不改变后续提问人，续轮仍为机器人来源，不新增审批或身份委托权限。
- 本人在原飞书卡片提交有效答案后，无需再次点名。登记时只认单一真人直接触发、同机交棒中经两端应用核对的真人，或上一次已核验的本人续轮。每张卡单独核对操作人。成员工具和 `workmate identity me` 以 `question_reply` 标明来源，执行时重新检查原会话、成员状态、工具授权与依赖。中途补充另行排队。
- 直接发起时只有 Open ID 的，先核对原卡回调和本应用成员档案。首次确认 Union ID 后只检查该正式成员的当前授权。
- 仍缺 Union ID 时，通过原应用实时查询通讯录，返回后复核应用、会话和执行轮次。仅查询成功、实际返回的 Open ID 匹配本人且未返回 Union ID 时，才按临时成员键检查授权。展示缓存、姓名和头像不能证明身份。查询失败、处于退避期、缺少用户或标识冲突时，工具拒绝执行，`identity me` 不解析成员。
- 工具鉴权和 `identity me` 的晚答查人均限时 10 秒，包含获取应用凭据的时间。请求断开、轮次取消或查人超时会中止网络请求并结束等待。迟到结果不能确认成员或产生放行记录，单次取消不触发共享退避。工具准备完成后再核对轮次和当前授权。
- 管理员代答、控制台或 CLI 代答、跳过、空答、历史推断、混合来源、自动化以及缺少上述证据的旧记录，都不会带入成员身份。答题资格可保留到下一题，不能单凭这项资格恢复工具权限。
- 等待期内提交显示「已收到你的回答」。晚答先提示「已提交，无需重复操作」，原会话确认接收后才更新原卡。跳过单独提示。同步拒收时提示在原卡重试。若回调返回后才拒收，已显示的提示无法更改，控制台显示重试原因，原表单仍可提交。
- 投递前持久化答复。只有原会话写入匹配的 `user/message` 才回写结果卡，普通续轮核对消息 ID，原生计时答复核对调用 ID 和答案。仅入队、认领和轮次开始都不结案。重启先核会话记录，已接收的不重投，未派发的按原队列恢复。丢弃或接收等待超过 5 分钟可在原卡重试，重试前再次核对原会话记录和收件箱。

## 4. 五级入站路由决策链

每条经 WebSocket 长连接到达的消息先通过 `MessageDeduplicator`（按 `{larkAppId}:{messageId}` 去重），过滤禁用智能体与机器人自发消息后，严格按 **1 → 5 短路优先级** 路由（[router.ts:417-687](../../packages/channels/lark/src/router.ts#L417-L687)）：

```mermaid
flowchart TD
    IN["入站消息 im.message.receive_v1"] --> GATE0{"去重通过 / Bot启用 / 非自发?"}
    GATE0 -- "否" --> DROP0["忽略 (dedup / bot_disabled / self_message)"]
    GATE0 -- "是" --> ISP2P{"chatType == p2p?"}

    ISP2P -- "是" --> B1["分支 1: 私聊 P2P\n校验 p2pEnabled + allowedUsers\n斜杠命令 -> command; 其余 -> trigger=p2p"]
    ISP2P -- "否" --> GRPGATE{"群已启用?\n已配群看 group.enabled\n未配群看 groupAccessMode==all_joined"}
    GRPGATE -- "否" --> DROP1["忽略 (group_disabled)"]

    GRPGATE -- "是" --> B2{"分支 2: 是否直接 @Bot?"}
    B2 -- "是" --> B2OUT["人类: 斜杠命令 -> command / 其余 -> trigger=mention\n其他 Bot: 默认拦 bot_mention_blocked（已配 bot 监听可透传）\n群开 collab 且在白名单且未超 maxHops -> trigger=peer-collab"]

    B2 -- "否" --> B3{"分支 3: 活跃话题免@续聊?\n有 rootId 或 threadId\n且命中原话题或在途点名\n且通过续聊准入"}
    B3 -- "是" --> B3OUT["解析斜杠命令 -> command\n其余 -> trigger=active-thread\n强制 sessionMode=thread 复用原会话"]

    B3 -- "否" --> B4{"分支 4: 代答模式命中?\nsubstituteMode.enabled\n消息为 text/post、@目标本人之外\n且通过来源群/发言人/关键词过滤"}
    B4 -- "是" --> B4OUT["trigger=substitute\n注入 substitute 提示词\n话题内锁定 replyMode=new-topic"]

    B4 -- "否" --> B5{"分支 5: 群主动监听命中?\nlistener.enabled 且通过 scope/mentionFilter/msgTypes/sender/keywords"}
    B5 -- "是" --> B5OUT["trigger=listener\n注入 listener 判断指令\n话题内锁定 replyMode=new-topic"]
    B5 -- "否" --> DROP2["忽略 (no_matching_rule / listener_*)"]
```

### 分支 3（`active-thread`）续聊准入矩阵

当群内消息未直接 `@Bot`，但带有 `rootId` 或 `threadId` 时，先按应用、群和话题查找主路由或别名。单 Bot 群沿用下表规则。

**多 Bot 群只让参与本话题的伙伴免点名续聊。** 同群还有其他已启用且允许响应的本机伙伴，或生效的协作名单中有其他伙伴时，逐个核对以下条件。

- 真人明确点名后，该伙伴接手处理时可接收同话题补充。补齐伙伴信息、读取协作历史和等待跨机认领时，点名尚未生效。重启合批时，单独保存仍有效的原始点名，合并正文不会授予续聊资格。撤回最后一条点名后，已接收的补充即使再次重启也会继续处理。伙伴还未发言时，新消息需重新点名。取消或执行结束后，在途资格失效。
- 本伙伴已在这个话题发言，或已通过定时任务、提醒等发起话题，收到投递回执后可续聊。轻量快回沿用原有效期。消息根和原生话题 ID 可指向同一绑定。若提醒等已将话题转给新会话，免点名追问和命令按原生话题的当前归属处理。接管时解除同一话题的旧绑定和快回资格。话题换绑或执行 `/new` 后，仍在等资料、创建或恢复会话、排队的旧消息停止提交。已交给运行时的任务可以正常收尾，迟到回执和重启恢复都不能重新接管话题。重新点名即可开启新会话。
- 仅入群、创建会话、收到交棒、旁听或静默都不算参与。已发言后再静默不清除原记录。未通过时，明确点名、独立监听和代答仍按各自规则处理。

参与记录随话题绑定持久化，解绑或换会话时清除。升级时只沿用已有的定时任务、提醒、已回复的监听绑定，或能在本地回复审计中核对伙伴、群、会话和话题的记录。v44 升级只扫描一次审计记录，按会话索引查找绑定。主路由与别名冲突时，以主路由为准。旧记录缺少证据时，重新点名即可继续。

| 原绑定 `trigger` | `allowThreadFollowup` 放行条件 | 续聊是否允许空输出静默 |
|---|---|---|
| `mention` / `schedule` / `reminder` / `peer-collab` | `mentionTriggerMode === 'mention_and_active_thread'`（仅限人类发言；协作同伴间交互走显式 `peer-collab`） | 续聊与 `peer-collab` 轮次均允许静默（`workmate silence` / `<no_reply/>`）；显式人类 `@Bot` 仍禁静默 |
| `substitute` | `bot.substituteMode.activeThreadFollowup === true` 且通过来源群、来源发言人与排除关键词过滤（不重复校验包含关键词） | 续聊轮次允许静默（`workmate silence` / `<no_reply/>`）；显式代答首轮仍禁静默 |
| `listener` | 已回复，或多 Bot 群内有真人点名正在处理，且 `mentionTriggerMode === 'mention_and_active_thread'` | 是（继承 `listener.allowSilentEmptyReply`） |

---

## 5. 会话生命周期状态机（创建、复用、热切换与归档）

```mermaid
stateDiagram-v2
    [*] --> Unbound: 新 routeKey 无绑定

    Unbound --> Creating: acquireAgent() 加同路由创建锁\n(并发首消息排队复用)
    Creating --> Active: 创建 session-{uuid}\n写入 origin + 挂载工作区\n按 sessionId 注册句柄

    Active --> Active: 命中主 key 或 aliasRouteKeys\n内存复用 (model/effort 热切换 select)\n回复后自动同步新话题/直发别名
    Active --> Dormant: 服务重启或句柄释放\n(bindings 含 aliasRouteKeys & hasReplied 持久化)

    Dormant --> Active: 下条消息命中 routeKey\nctx.agents.resume(sessionId) 成功
    Dormant --> Unbound: resume() 失败\n删除失效 binding 并回退新建

    Active --> Rebuilt: agentPreset 或 workingDir 变更\nunbindRoute(archive=false) 并新建
    Rebuilt --> Active: 新会话接管该 routeKey

    Active --> UnboundKeepSession: 回合结束触发自动解绑\n(per_message 或 autoCloseAfterCompletion)\n删除 binding 及所有别名 + dispose 句柄
    UnboundKeepSession --> Archived: 定时清扫超 idleCloseMs\n或启动期历史对账归档

    Active --> Archived: 以下任一路径立即归档\n1. 监听首轮静默 (isNeverRepliedListener)\n2. 斜杠命令 /new /close /agent\n3. 控制台点击「结束并归档」\n4. 空闲超时 sweepIdleBindings()

    Archived --> [*]
```

### 5.1 复用、热切换、并发保护与强制重建

当 `decision.sessionMode !== 'per_message'` 时（见 [session-coordinator.ts](../../packages/workbench/src/session-coordinator.ts)）：

| 场景 | 行为 | 是否保留原对话历史 |
|---|---|---|
| **仅变更 `model` 或 `reasoningEffort`** | 复用原会话，调用 `agent.model.select(...)` 热切换并更新 binding（保留全部别名） | 保留 |
| **变更 `agentPreset` 或 `workingDir`** | 调用 `unbindRoute(existing.routeKey, { archive: false })`，以新运行时/目录新建会话 | 新建（旧会话待超时归档） |
| **同话题多消息并发到达** | `pendingAcquires` 按主 `routeKey` 串行合并首轮创建：第一条创建（`isNew: true`），后续等待并直接复用同一会话（`isNew: false`） | 共享同一会话 |
| **服务重启后内存无句柄** | `ctx.agents.resume(sessionId)` 恢复持久化会话；恢复失败才清理 binding 并新建 | 保留 |
| **首轮 vs 续轮提示词** | 首轮（`isNew: true`）注入 `<role>`、`<proactive>`、有界 `<memory>` 核心记忆索引与完整 `workmate` 工具指引；续轮只注入本轮 `<lark_context>` 与 `turnReminders` | 续轮共享会话上下文 |

### 5.2 四条关闭与归档路径

1. **回合结束即时处理**：无并发轮次（`inFlightTurns <= 1`）时，`per_message` 或 `autoCloseAfterCompletion = true` 删除 binding（含别名）并按 `sessionId` 释放句柄；`isNeverRepliedListener`（监听首次静默）还会**立刻归档**该会话。
2. **周期空闲清扫（`sweepIdleBindings`，默认每 5 分钟）**：扫描超期 `bindings`（按主绑定原子清理全部别名并归档），再扫描已解绑但未归档的超期 `managedSessions` 做兜底归档。
3. **启动期历史对账（`reconcileHistoricalSessions`）**：扫描工作区遗留未归档桥接会话，超期自动归档并顺带修复被标记污染的旧标题。
4. **显式触发与后台专有会话**：`/new`、`/close`、`/agent` 与控制台「结束并归档」立即解绑全部别名并归档；Dreaming 会话执行完立即归档；Schedule / Reminder 推送后通过 `replaceRouteBinding()` 反向注册绑定并安全释放被替换的空闲旧句柄，空输出的 `new` 定时任务直接归档。

---

## 6. 各类场景与配置模式下的端到端示例

> 以下所有示例均使用脱敏占位符（应用 `cli_demo`、群聊 `oc_team`、消息 `om_msg_*`、话题 `omt_topic_*`、成员 `Alex` / `Sam`、路径 `/Users/demo/workspace`）。

### 场景 1：私聊（P2P）——「每人一个会话」vs「每条消息新建」

| 配置模式 | 连续两条私聊消息 | 生成的 `routeKey` | 会话结果 |
|---|---|---|---|
| `p2pSessionMode: chat`（默认） | 消息 1（`om_msg_1`）→ 消息 2（`om_msg_2`） | 两条均为 `cli_demo:oc_p2p_1:p2p` | 共享同一会话 `S1`，直到超过 `idleCloseMinutes` 或发送 `/new` |
| `p2pSessionMode: per_message` | 消息 1（`om_msg_1`）→ 消息 2（`om_msg_2`） | `...:msg:om_msg_1`、`...:msg:om_msg_2` | 分别新建 `S1`、`S2`，每轮结束即解绑，互不携带历史上下文 |

---

### 场景 2：群聊标准研发协作（推荐默认模式）

**配置组合**：
- `replyMode: new-topic`（话题内回复：无话题时新建话题，已在话题中时继续留在话题内）
- `sessionMode: thread`（按话题复用）
- `mentionTriggerMode: mention_and_active_thread`（`@` 或活跃话题）
- `idleCloseMinutes: 360`

```mermaid
sequenceDiagram
    participant A as Alex
    participant B as Sam
    participant Bot as 智能体
    participant Store as Binding & 别名索引

    A->>Bot: om_msg_1 (顶层): "@Bot 帮我排查登录超时"
    Note over Bot,Store: 命中分支 2 (mention), scope=om_msg_1\n新建会话 S1, 写入 ...:om_msg_1 -> S1
    Bot->>A: om_msg_2 (reply_in_thread=true)\n飞书以 om_msg_1 建话题 omt_topic_1\n自动挂别名 ...:omt_topic_1 -> S1

    A->>Bot: om_msg_3 (话题 omt_topic_1 内, 未@): "看下 Redis 连接池配置"
    Note over Bot,Store: root_id=om_msg_1, thread_id=omt_topic_1\n命中分支 3 (active-thread) -> 复用 S1

    B->>Bot: om_msg_4 (顶层新消息): "@Bot Review 这个 PR"
    Note over Bot,Store: 命中分支 2 (mention), scope=om_msg_4\n新建独立会话 S2, 写入 ...:om_msg_4 -> S2\n与 S1 完全并行隔离
```

群聊话题首次回复时从首问提取标题，续聊沿用已有题名。模型生成的标题可替换首问标题，`/title` 手动命名优先级最高。已截短的历史标题不会自动补写。

- 首问标题和 Card 2.0、`post` 页脚按 40 个汉字宽度展示，ASCII 字符按半个汉字计。超长时优先在接近末尾的标点或空格处省略，`…` 计入上限。开启话题标题后，`📌` 仍在页脚首位。
- 手动和模型标题最多 40 个字符。`/tasks` 和置顶看板通常展示完整的 40 个字符。看板超过 20,000 字节时先减少条目，再按需缩短最后一条标题。

---

### 场景 3：群聊严格显式触发（`mention_only`）

**配置组合**：`replyMode: new-topic`、`sessionMode: thread`、`mentionTriggerMode: mention_only`（仅 `@` 时）

| 步骤 | 消息内容与位置 | 飞书字段 | 路由命中分支 | 会话行为 |
|---|---|---|---|---|
| 1 | Alex 顶层发 `@Bot 帮查下发布流水线` | `msgId=om_msg_1` | 分支 2（`mention`） | 新建 `S1`，绑定 `...:om_msg_1 → S1` 并拉起话题 |
| 2 | Sam 在话题内回复 `Alex 你看下是不是配置没同步`（未 `@Bot`） | `rootId=om_msg_1`, `threadId=omt_topic_1` | 分支 3 被 `mention_only` 拒绝 → `ignore` | **零打扰**，不唤醒 Agent |
| 3 | Alex 在同一话题内回复 `@Bot 对比下生产和测试配置` | `rootId=om_msg_1`, `threadId=omt_topic_1` | 分支 2（`mention`），`scope=om_msg_1` | **复用 `S1`**，且留在原话题内回复 |

---

### 场景 4：群聊无状态问答（`per_message`）、全群共享（`chat`）与直发续聊

| 模式 | 配置要点 | `routeKey` 与别名变化 | 典型行为 |
|---|---|---|---|
| **每次新建** | `sessionMode: per_message` + `replyMode: reply` | `...:msg:om_msg_1`、`...:msg:om_msg_2`（无持久化 binding） | 每次 `@Bot` 开启干净会话，回复完立刻解绑，不触发免 `@` 续聊 |
| **全群共享** | `sessionMode: chat` + `replyMode: chat` | 始终为 `cli_demo:oc_team:chat` | 群内所有 `@Bot` 消息共享同一个长期会话；若在某个已有话题内 `@Bot`，回复仍自动留在原话题内 |
| **群内直发 + 按话题复用** | `sessionMode: thread` + `replyMode: chat` | 顶层 `@Bot` 绑定 `...:om_msg_1 → S1`；群内直发 `om_msg_2` 后自动追加别名 `...:om_msg_2 → S1` | 成员直接点击引用/回复 Bot 直发的 `om_msg_2`（`root_id = om_msg_2`），透明命中 `S1` 无缝续聊 |

---

### 场景 5：代答模式（`substituteMode`）的两种跟进策略

**前置条件**：智能体启用 `substituteMode`，代答目标为 `Alex (ou_alex)`。

1. **`activeThreadFollowup: true`（开启话题持续跟进）**：
   - Sam 在群内发 `om_msg_1`：`@Alex 这个接口限流阈值是多少？`（未 `@Bot`）
   - 命中分支 4（`substitute`）；即便群配置为 `per_message`，也会自动升级为 `thread`，写入 `...:om_msg_1 → S1`。
   - 后续 Sam 在话题内免 `@` 追问 → 命中分支 3（`active-thread`）复用 `S1`（即便群为 `mention_only` 也放行）。
   - **防自触发与精准过滤**：Alex 本人发消息提及自己时不会触发代答；可进一步按来源群（`chatFilterMode` / `chatIds`）、来源成员类型与名单（`senderTypes` / `senderFilterMode` / `senderOpenIds`）及去除 `@` 提及后的正文包含/排除关键词（`includeKeywords` / `excludeKeywords`，大小写不敏感）精准收窄触发范围；已有老配置缺省上述字段时默认全部不拦截，平滑兼容。
2. **`activeThreadFollowup: false`（仅单轮代答）**：
   - 命中分支 4 后 `autoCloseAfterCompletion = true`，回复完毕立刻解绑并释放句柄，后续不自动续跟。

---

### 场景 6：主动监听（`listener`）典型模式组合

#### 6a. 告警排查 / 项目讨论（话题续聊型）
- **配置**：`scope: top_level`、`replyMode: new-topic`、`sessionMode: thread`、`allowSilentEmptyReply: true`、`autoCloseAfterCompletion: false`
- **静默路径**：噪音消息建立临时绑定（`hasReplied: false`）→ Agent 输出空文本 → 判定 `isNeverRepliedListener` → **立即解绑、释放句柄并归档**，飞书群与 DSH 侧边栏均零残留。
- **回复路径**：命中真实告警/问题输出回复并置 `hasReplied: true`（跨重启持久化）→ 后续话题内免 `@` 追问进入分支 3 复用原会话，并保留空输出静默能力（同事间「收到」「我来改」继续静默）。

#### 6b. 未回复监听话题的防劫持保护
- 在监听首轮推理尚未回复（`hasReplied: false`）期间，若有其他群友在该消息下回复，分支 3 检查 `hasRouteReplied` 为 `false` 直接拒收，不会被提前劫持进 `active-thread`（重启后 `hasReplied: false` 同样保留）。

#### 6c. 变更观察 / 轻量日常（单次即关型）
- **配置**：`scope: top_level`、`replyMode: chat / reply`、`sessionMode: per_message`、`autoCloseAfterCompletion: true`
- 每条顶层消息独立评估，发现风险则提示一次并释放，不保留长期绑定。

---

### 场景 7：定时任务（`schedule`）与一次性提醒（`reminder`）推送转追问

| 投递模式 (`deliveryMode`) | 飞书发送方式 | 反向写入 `bindings` | 后续群内追问效果 |
|---|---|---|---|
| `chat`（群内直发） | 群主消息流发结果卡片，返回 `sent.messageId = om_card_1` | `cli_demo:oc_team:om_card_1 → S_job`（若有 `sent.threadId` 同步挂别名） | 成员直接回复该卡片即可复用 `S_job` 上下文追问 |
| `thread`（发回原话题） | 对来源 `replyToMessageId = om_orig_1` 调用 `reply_in_thread: true` | `replaceRouteBinding` 更新 `cli_demo:oc_team:om_orig_1 → S_job`（若替换了旧绑定且无在途回合，安全释放旧句柄） | 在原话题继续回复即衔接最新巡检/提醒结论 |

> **统一主动跟进提醒、确定性非工作日免打扰与链条护栏**：
> - **群提醒强制 `@` 主负责人 + `cc` 抄送**：群聊创建提醒强制要求至少 1 位主负责人（`mentions` / `--mention`），可选指定抄送关注人（`ccMentions` / `--cc`），服务端自动按成员缓存补齐漏填姓名；投递时由 `formatReminderOutputWithMentions()` 兜底补齐缺失的 `<at id="...">` 主负责人与 `cc <at id="...">` 抄送标签，杜绝无 `@` 群发。
> - **统一触发与到期核查（`proactive.remindersEnabled`）**：在 Bot 参与的对话（`@Bot`、活跃话题、私聊、Dreaming）及已启用主动监听的群内统一识别待跟进事项（含发版承诺、变更止损复查、待审、未来/下周日程与群内委派 `A @ B`），不再在未开监听的群做全局 `A @ B` 隐式旁听；到期拉起独立会话（自动注入 Bot/群 `<role>` 与 `<memory>`）并同时核查原话题与群主消息流，若负责人已回应但未给最终结果则在链额内自动顺延复查，逾期未回应则直接 `@负责人` 询问进展并按需 `cc` 关注人。
> - **链条护栏**：首条提醒可按实际约定设到任意未来日期（如“下周三”）；同一跟进链限制续查深度 ≤ 3、提示词 ≤ 2400 字符且同话题去重；链式续查窗口从首次触发基准起算、最长跨度 ≤ 14 天（支持跨周末/跨周顺延），递增退避 10 / 30 / 60 分钟，且续查自动继承父提醒主负责人与抄送人。
> - **非阻塞并发与重启补跑**：到期队列按上限 3 并发派发，互不阻塞；若服务重启时存在 2 小时内中断的 `running` 提醒，自动重排补跑 1 次（`retryCount` 记录补跑次数），超次后归档为 `error`。
> - **夜间与非工作日免打扰（确定性工具判定）**：Bot 启用夜间免打扰（默认 `00:00–08:00`）或非工作日免打扰（`skipNonWorkdays`，兼容旧 `skipWeekends`）后，普通优先级（`normal`）提醒若落入静默时段、周末或中国法定节假日，将通过 `packages/channels/lark/src/workday.ts` 确定性日历自动顺延至下一个真实工作日早晨（调休补班按工作日正常触发，记录 `deferredFromScheduledAt` 与 `deferredReason`）；周期性定时任务同样支持 `skipNonWorkdays` 非工作日静默跳过推送；高优提醒（`--urgency high`）允许穿透免打扰按时触发。大模型需要判断某日是否工作日/节假日时统一调用 `workmate workday [YYYY-MM-DD]`，禁止自行推算。

---

### 场景 8：混合 `replyMode` 下的引用链升级为话题（自动别名同步）

当同一条对话链**前半段为普通引用回复（无 `thread_id`）**、**后半段按 `replyMode: new-topic` 回复**（例如群内同时存在 `listener.replyMode: reply` 与 `group.replyMode: new-topic`，或中途将群从 `reply` 切换为 `new-topic`）时，`syncReplyRouteAliases()` 会自动桥接飞书的新旧锚点，保证会话不中断：

```mermaid
sequenceDiagram
    participant U as 成员 Sam
    participant F as 飞书服务端
    participant B as workmate
    participant S as Binding & 别名索引

    U->>F: M1 (om_msg_1, 顶层): 发起讨论或 @Bot
    F->>B: msgId=om_msg_1, rootId=无, threadId=无
    B->>S: 写入主绑定 ...:om_msg_1 -> 会话 S1
    B->>F: M2 (om_msg_2): 普通引用回复 (reply_in_thread=false)
    Note over F: M2 字段: rootId=om_msg_1, parentId=om_msg_1, threadId=无

    U->>F: M3 (om_msg_3): 在主群流引用 M2 并 @Bot 追问
    F->>B: msgId=om_msg_3, rootId=om_msg_1, parentId=om_msg_2
    B->>S: 按 rootId 计算 ...:om_msg_1 -> 命中并复用 S1

    B->>F: M4 (om_msg_4): 按群配置 new-topic\n调用 reply(message_id=om_msg_3, reply_in_thread=true)
    Note over F: 飞书以 M3 为根建新话题 omt_topic_1\n返回 M4: rootId=om_msg_3, threadId=omt_topic_1
    B->>S: promoteBindingRoute() 将主绑定原子迁移至 ...:om_msg_3\n解绑原主群流锚点 ...:om_msg_1，并挂别名 ...:omt_topic_1 -> S1\n(主列表仍为 1 条 S1 记录，且单会话至多归属一个原生话题)

    U->>F: M5 (om_msg_5): 在新话题内免@追问 "帮我拉下分支"
    F->>B: msgId=om_msg_5, rootId=om_msg_3, threadId=omt_topic_1
    B->>S: 命中主绑定 ...:om_msg_3 -> S1\n命中分支 3 (active-thread) -> 继续复用 S1
```

**关联保障**：
- **单会话单原生话题不变量**：一旦主群流普通引用链升级为飞书原生话题（`omt_*`），主绑定原子迁移至新话题根并解绑旧主群流根；若后续或并发有其他成员在主群流继续引用原消息 `M1`/`M2` 发起新分支（`!msg.threadId` 且 `replyMode = new-topic`），各自按 `msg.messageId` 独立建会话与话题（分流轻回复上下文以非破坏性 `peek` 共享），彻底杜绝多个独立飞书话题串入同一会话；
- **执行回合优先锚定**：在话题内执行 `workmate send` / `workmate history` 或创建提醒时，优先读取当前执行中回合的真实话题锚点，即使历史会话存在多别名或全群共享模式也不会串发到其他话题；
- 在该新话题中发 `@Bot /new` 或在控制台点击「结束并归档」时，`deleteBinding()` 会一次性清理 `om_msg_3` 与 `omt_topic_1` 并释放 `S1` 句柄。

---

### 场景 9：斜杠命令与控制台操作对会话的影响速查

| 操作 | 路由 / 句柄变化 | 归档动作 | 生效时机 |
|---|---|---|---|
| `/status` | 无变更 | 无 | 立即返回当前会话 ID、工作区、运行时、模型（含思考强度）、目录与 DSH 接管链接；无活跃会话时展示生效运行时、真实默认模型与思考强度 |
| `/usage` 或 `/usage refresh` | 不创建或切换会话，不调用模型 | 无 | 仅数字伙伴的人类管理员可查本机观测枢订阅额度。私聊直接发送命令，群里按原有规则点名伙伴或在活跃话题内发送。群里只提示，读数逐项更新到发起人本人的私聊原卡。默认复用有效缓存，`refresh` 主动刷新 |
| `/new` 或 `/close` | 删除主绑定与全部别名，按 `sessionId` 释放句柄 | 立即归档原会话 | 下一条消息创建新会话 |
| `/steer <补充内容>` | 保持绑定不变 | 无 | 会话运行中立即将补充文本/图片/引用注入当前轮次（不中断本轮，贴 `OK` 表情确认）；会话空闲时直接启动普通轮次；运行中因跨人身份隔离或底层回退转排队时记录 `lifecycle` 审计事件并改贴 `OneSecond`（`[稍等]`）表情（身份隔离同时在飞书回复简短排队与 `/stop` 提示），不丢消息 |
| `/cancel` | 保持绑定不变 | 无 | 向运行中 Agent 发送 `cancel({ kind: 'user' })` 中断当前回合 |
| `/model [id\|inherit] [effort]` | 活跃会话保持绑定不变并标记 `runtimePinned = true`；群无活跃会话时由管理员更新群独立配置（或 `inherit` 恢复默认）；私聊无活跃会话时更新智能体默认 | 无 | 无参随时查看当前生效运行时（含自定义启动配置/代理与团队覆盖）、真实默认模型/思考强度与可用列表；活跃话题内带参仅热切当前会话不改群默认；群主消息流（无活跃会话）下由 `adminUsers` 人类管理员修改本群默认模型（保留当前生效运行时与启动配置）或执行 `/model inherit` 恢复默认（新对话及未锁定话题下一轮起生效） |
| `/agent <id>` | 更新群独立运行时或 Bot 默认运行时（群聊禁用），删除主绑定与全部别名 | 立即归档原会话 | 下一条消息以新运行时创建会话 |
| 控制台「会话 → 结束并归档」 | 删除主绑定与全部别名，按 `sessionId` 释放句柄 | 立即归档 | 立即生效 |
| 控制台修改群 `model` / `reasoningEffort` | 保持原绑定（含别名）与会话 | 无 | 下一条消息进入 `resumeAgent` 时热切换 |
| 控制台修改群 `agentPreset` / `workingDir` | 下一条消息到达时解绑旧路由（含别名）并新建会话 | 旧会话待空闲超时归档 | 下一条消息生效 |

---

## 7. 智能分流与忙碌队列合批

当群聊消息高频且混杂闲聊、确认语与正式研发任务时，可在智能体「Agent 运行时 → 智能分流」开启无状态前置分流，也可在单个群聊「Agent 运行时 → 智能分流」中独立覆盖（支持 `跟随智能体` / `独立配置` / `关闭`，涵盖分流模型、生效范围、分流超时、上下文条数与有效窗口、上一轮回复开关、忙碌队列合批与完整自定义 System Prompt），以消除高思考主运行时的冷启动与排队阻塞：

- **可定制 System Prompt 与固定工具契约**：
  - 支持在配置页编辑完整 System Prompt，并通过 `{{bot_name}}`、`{{bot_role}}`、`{{chat_name}}`、`{{trigger}}`、`{{trigger_guide}}`、`{{active_session_rule}}`、`{{listener_name}}`、`{{listener_prompt}}` 占位注入运行时上下文（空变量自动折叠多余空行；留空回退内置默认模板；存量旧版 `customPrompt` 读取时自动合并迁移）；
  - `route_message` 工具定义（`silent` / `quick_reply` / `handoff`）固定下发，不可被用户修改；开启「按难度路由（`tierRouting`）」且当前为新建会话时，自动附加 `tier`（`lite` / `standard` / `heavy`）判档参数与三档说明，按各档配置的 `Agent + Profile + Model + 思考强度` 权重池（优先选择有空闲并发槽位且未处于短期故障冷却的组合）一次性选定新会话的运行时与模型，并在 `session_bindings` 标记 `runtimePinned = true` 与 `routedTier` 锁定全生命周期（续聊与重启恢复不被群默认配置覆写；显式 `@Bot` 新会话即使在 `passive_only` 模式下也会完成轻量定档且保持禁静默）；
  - `UserMessage` 与监听/角色规则**全文透传不截断**，近期群聊或话题消息条数由 `recentMessageCount`（0–50，默认 6）、有效时间窗由 `contextTtlMinutes`（1–1440 分钟，默认 30）、是否附带上一轮主回复全文由 `includeLastReply`（默认开启）控制；
  - **跨重启持久化与冷启动回填**：分流滑窗、上一轮主回复与轻回复临时话题（含别名）均增量持久化至 SQLite `triage_context_scopes`，同时启用群聊内被规则 `ignore` 的非自发消息与 Bot 自身回复也会同步写入群级滑窗；冷启动或停机空窗期若本地滑窗条数不足，首次分流会自动通过 `transport.listMessages`（`1.2s` 短超时兜底）懒回填真实群/话题历史并按 `messageId` 去重，确保重启后第一条消息依然具备完整上下文。
- **轻量分流闸门与可查看特殊会话（`LlmTriageService` + `TriageSessionRecorder`）**：
  - 热路径直接调用 DSH 原生或自定义配置的 `ctx.llm.stream()`（自动选择模型最低推理强度、思考模型自动省略 `temperature` 并放宽 `maxTokens`、不启动 Agent 循环、不阻塞主运行时队列）；
  - 每次模型调用完成后通过 `ctx.sessionPersistence` 落盘为标准 DSH v4 特殊会话（Step 1 完整保留 `system/message`、`request/header`、`user/message`、模型 `reasoning` / `tool-call` / `usage` 与 `tool/call` + `tool/result`，Step 2 零开销追加最终 `assistant/message` 裁决结论如 `` `handoff` `` / `` `silent` `` / `` `quick_reply` `` 与原因，打开会话无需展开过程折叠即可直接查看结论），挂载对应工作区并**立即自动归档**（不污染左侧主栏），同时写入 SQLite `triage_sessions`（默认保留最近 200 条，支持单删与清空），可在控制台「会话 → 智能分流」及「运行日志」一键打开复盘：
    - `silent`：闲聊或无需回应的纯确认语，零飞书写入（不贴 `OnIt` 表情），运行日志 `静默` 记录关联该分流会话；
    - `quick_reply`：**仅在当前路由尚无活跃主会话时允许**，直接以简洁纯文本回复并在内存记录临时轻回复话题（TTL 30 分钟），运行日志 `回复` 记录关联该分流会话；若群友随后在该话题下免 `@` 追问并升级为正式任务，自动将前序问答拼装为 `<triage_handoff_context>` 注入主运行时首轮并承接话题别名；
    - `handoff` / 回退直通：记录 `分流` 审计事件关联该分流会话并回填转交后的主会话 ID，随后安静贴上 `OnIt` 表情由主运行时接管处理。
- **三项分流安全不变量**：
  - **已接管话题防误杀不变量**：当 `routeKey` 已存在活跃主会话绑定时，裁决空间强制收敛为 `silent | handoff`（禁止 `quick_reply`），并在启用 `includeLastReply` 时喂入上一轮主回复全文，避免把对反问的“好的 / 选 B”误判为普通确认吞掉；
  - **显式 `@Bot` 禁静默不变量**：即使在 `all_group` 模式下，显式 `@Bot`（`trigger = mention`）与主运行时保持同一契约——严禁被分流静默（无活跃会话时仅允许 `quick_reply` 或 `handoff`，模型若返回 `silent` 自动纠偏为 `handoff`；已有活跃主会话时则零开销确定性直通主运行时）；
  - **非 `@Bot` 提及他人禁抢答不变量**：群主动监听或活跃话题免 `@` 续聊消息含 `peer_mentions`（仅 `@` 其他成员或其他智能体、未 `@` 本智能体）时，严禁分流 `quick_reply` 抢答，模型若误判 `quick_reply` 自动拦截降级为 `silent`。
- **三种生效范围、声明式直通规则与 Fail-Open 安全网**：
  - `passive_only`（推荐默认）：仅拦截 `listener` 与 `active-thread`，显式 `@Bot` 直达主运行时；
  - `active_thread_only`：主动监听首消息（`listener`）与显式 `@Bot` 均直达主运行时，仅对活跃话题续聊（`active-thread`）做分流滤噪；
  - `all_group`：覆盖全部群聊消息（含显式 `@Bot`），私聊 `p2p` 始终直达主运行时；
  - **声明式直通规则（`router.bypass`，支持 Bot 默认与群级覆盖，命中任一即直通并记录 `triage` 规则直通审计日志）**：
    - `senderTypes`（默认 `['bot']`）：应用 / 机器人发送的主流告警、CI / 工单通知与显式提及消息默认直通主运行时；活跃话题内免 `@` 续聊（`active-thread`）仅响应成员发言（监听源话题按监听规则 `senderTypes` 放行），且不回落至被动监听规则、不跳过分流，防止同话题多智能体互刷死循环；
    - `msgTypes`（默认空）：可选按消息类型（`interactive` 卡片 / `text` / `post` / `image`）直通；
    - `keywords`（默认空）：可选关键词（不区分大小写，如 `P0`、`CRITICAL`），命中即直通；
  - **多模态分流与引用消息自动预取**：
    - 当消息存在 `parentId` 引用关系时，自动短超时预取被引用消息的正文与图片（仅文本与图文均支持，自动跳过飞书 Schema 2.0 卡片降级占位图），同步提供给分流模型与主运行时；
    - 含图片消息（含引用图片）在分流模型声明支持 `image` 输入模态（`inputModalities`）、未勾选 `image` 直通且总张数不超过 `maxTriageImages`（默认 `5` 张，可配 `0-20`）时，通过 DSH `ctx.attachments.saveImage()` 归一化为标准 `ImageBlock` 后直接送入多模态分流与审计会话；本轮内缓存复用，判定 `handoff` 后主运行时免重复下载；
    - 纯文本分流模型、图片超限、图片加载失败、含文件 / 媒体 / 合并转发附件、原生模型未配置、分流超时或异常时均自动安静 Fail-Open 直通主运行时。
  - **停用即时止损**：在控制台关闭某群聊的响应开关或停用智能体时，会立即取消该范围内在途的分流、排队与执行中回合（含重启待恢复记录），清理飞书处理中表情并抑制任何延迟回复投递。
- **忙碌队列合批（`coalesceQueuedMessages`）与运行中补充（`autoSteerRunningTurn` / `/steer`）**：
  - 默认策略为**忙碌排队合批**：当目标 `SessionActor` 正在 `running` 时，期间通过分流进入等待区的多条有效消息自动合并为一个增量批次，在当前回合结束后作为单轮 Turn 提交给主运行时，统一清理全部批次表情与待完成记录；空闲会话首条消息零等待直发。
  - **显式补充（`/steer <补充内容>`）**：无论是否开启自动补充，用户均可随时通过 `/steer`（支持纯文本、附图与引用消息，自动跳过分流）向运行中轮次立即注入补充信息而不中断当前轮次；底层按运行时协议能力路由（DSH 原生 `agent.steer()`、Codex/TRAE `turn/steer`、Claude Code ACP `_session/steering`、Antigravity ACP 并发 `session/prompt` 接管），会话空闲时无缝走普通轮次；运行中因跨成员身份隔离或底层回退/暂不可注入而转为排队时，记录 `lifecycle` 审计事件并将消息表情切为 `OneSecond`（`[稍等]`，身份隔离同时回复简短排队说明与 `/stop` 提示），绝不静默“疑似失效”或丢消息。
  - **可选自动补充（`autoSteerRunningTurn`，默认关闭）**：支持 Bot 级开关与群级三态覆盖（`inherit` / `on` / `off`）；开启后仅在私聊（`p2p`）与按话题复用（`thread`）模式下自动将运行中到达的普通有效消息直接注入当前轮次，全群共享单一会话（`sessionMode: chat`）仍保持排队合批以避免多人无关任务混入同一轮。
- **冷会话与归档会话可靠跳转（`activateDshSessionDetailed`）**：当 `per_message`、未回复监听静默、Dreaming、空闲归档或智能分流会话释放内存句柄时，DSH 会将其从浏览器内存目录 `sessions.list.byId` 移出但保留磁盘持久化日志；控制台在点击「查看 / 打开」或触发深链接时若发现目标不在内存目录，会自动触发 `sessions.refresh()` 重新冷拉并等待投影同步、按需取消归档并等待状态同步后再打开，若磁盘记录确已清理则以 toast 明确提示用户。
- **长会话预览骨架保底与协作任务聚合**：
  - `readSessionPreview`（`packages/workbench/src/session-preview.ts`）顺序流式扫描全量事件并保底保留每轮 Turn 骨架（`user`、终态 `assistant` 与 `turn/end` `status`），超预算时优先压缩或裁剪早期轮次的大体积 `tool/result`，绝不丢弃最新轮次；支持通过 `POST /api/workmate/sessions/batch-preview`（单次上限 12 个 ID，`console_admin` 鉴权）批量拉取协作任务成员预览。
  - 多智能体协作群在保持各 Bot 底层 DSH 会话完全隔离的前提下，经 `collab_task_sessions`（Schema v27）按规范任务锚点（`omt_*` 优先）在读层聚合同一任务下的全部成员会话与 `peer_ask` 子会话（详见 [multi-agent-collaboration.md](./multi-agent-collaboration.md#5-配置持久化任务聚合与观测)）。

---

## 8. 优雅排空（Drain）、重启自动恢复与一致性不变量

宿主 DSH 在收到 `SIGTERM` / `SIGINT` 时提供 `5s` 进程停机宽限期。为消除计划内发版重启与意外重载/崩溃导致的消息中断报错，系统提供三层重启韧性保障：

1. **计划内重启零中断（优雅排空 Drain，默认超时 2 分钟）**：
   - 重启前在宿主机运维终端执行 `workmate lifecycle drain --wait`（**默认等待超时 `120` 秒 / 2 分钟**，可通过 `--timeout <秒>` 覆盖，上限 `900` 秒；底层调用 `POST /api/workmate/lifecycle/drain`，严格限定 Owner 会话或独立 `0600` `operator-token`，普通 Agent CLI Token 及 Agent 会话内默认禁止调用）；
   - 进入排空后立即暂停所有 Bot 的飞书 WSClient 入站长连接与新提醒/Dreaming 派发，同时**保留 REST 客户端在线**，等待全部在途回合、分流与后台任务自然回复完成；退出码 `0` 表示完全排空，`2` 表示超过等待超时仍有在途任务，`1` 表示调用或鉴权失败；若取消维护可执行 `workmate lifecycle resume-intake` 恢复入站：
     ```bash
     # 查看排空与在途任务状态
     workmate lifecycle status

     # 严格零中断重启（默认等待 2 分钟，仅完全排空即退出码为 0 时重启）
     workmate lifecycle drain --wait --reason "upgrade" \
       && launchctl kickstart -k "gui/$(id -u)/com.example.dsh-web"   # 或 systemctl --user restart dsh-web / kill -TERM <pid>

     # 限时排空后强制重启（最多等待 2 分钟，退出码 0 或 2 均重启，在途任务交由断点自动续跑）
     workmate lifecycle drain --wait --reason "upgrade"
     rc=$?
     if [ "$rc" -eq 0 ] || [ "$rc" -eq 2 ]; then
       launchctl kickstart -k "gui/$(id -u)/com.example.dsh-web"
     fi

     # 取消维护并恢复飞书入站
     workmate lifecycle resume-intake
     ```
2. **非计划重启 / 热重载 / 崩溃自动续跑（Durable Pending Turns）**：
   - 每个在途回合在 `pending_turns` 持久化完整可重放的入站消息快照（`inbound_msg_json`）、`sessionId`、`reactionId`、`intermediate_sent_count`、`handoff_turns_json`、事件流活跃心跳（`last_activity_at_ms`，每 15s 节流落盘）、停机冻结时刻与中断类型（`interrupted_at_ms` / `interrupt_kind`）以及分离的崩溃/优雅重启恢复计数（`recovery_attempts` / `graceful_recovery_attempts`）；同时 `lifecycle status / drain` 的 `activeTurns` 实时暴露 `lastActivityAtMs`、`idleSec` 与 `willAutoResume`，便于运维区分活跃长任务与静默卡死任务；
   - 多条消息合并提交前，每条记录都在入站快照中保存 `mergedInput: true`。重接或重放沿用这个标志，即使撤回后只剩一条。普通回答保留原底栏。合并回答命中交互程序时只发送清洗后的正文和底栏，不执行程序、不发布单题，也不附带会话链接。
   - 发生停机或 HMR 重载时，不再因单轮已运行超过 15 分钟就误杀在途长任务，而是只要未超绝对安全上限（6 小时）与恢复配额，一律将可恢复回合标记为 `interrupted`（`interrupt_kind = 'graceful_shutdown'` + `interrupted_at_ms`）落盘，并在 `2.5s` 并行停机预算内完成句柄释放、SQLite WAL checkpoint 与 `bridge.lock` 释放；
   - 新进程启动并连上飞书后自动按三步恢复：
     1. **先查已完成未送达**：从持久化 DSH 会话**尾部 2000 条事件滑窗**（兼容超长复用会话）核对匹配该 `messageId` 的 turn 是否已 `turn/end (completed)`，若已完成，仅向仍有效的请求补发一次。读取期间停止或撤回的请求不再投递，等待回执期间取消的请求不记成功、不更新看板轮数、不交棒。合批补发过程消息或最终回复时，飞书若明确拒绝目标（`230006`），排除该目标及其交棒，只向同一回复范围内仍有效的成员重试被拒的这一段。已成功或结果未知的部分不重发。飞书明确限流后，整批取消会立即结束等待。每次重试前重新核对同范围有效目标。等待期间撤回当前目标，剩余请求接续该段并共用原有的两次限流重试机会。
     2. **自动续跑护栏**：按**停机中断距今时长**（`now - (interruptedAtMs ?? lastActivityAtMs ?? startedAtMs) <= 15 分钟`，而非单轮总耗时）且满足总时长上限（6 小时）与配额（计划内优雅重启允许最多连续 `3` 次续跑，异常崩溃严格限制 `1` 次防毒丸循环）时，沿用原 `reactionId` 自动恢复——已有 `sessionId` 则复用原会话并注入 `<restart_recovery>` 避免重复副作用，未建会话则按原消息重投；
     3. **防循环兜底**：停机超窗、超过恢复上限、缺快照（老版本记录）或 Bot/群已禁用时，才清理表情、记 `error` 审计并按需通知交互用户。
3. **快速重启防撞锁（`InstanceLock.acquireAsync`）**：
   - 启动时若发现同主机旧 PID 仍短暂持有 `bridge.lock`（正处于 5s 停机释放窗口），自动退避等待最多 `6s` 无缝接管；跨主机锁冲突仍立即拒绝以杜绝双脑。

### 关键并发与一致性不变量

1. **单会话多锚点（`aliasRouteKeys`）**：所有写操作（`touchBinding`、`markBindingReplied`、`deleteBinding`）统一经 `resolvePrimaryRouteKey()` 落到单一主实体，确保空闲超时计时、`hasReplied` 标记与解绑归档不会发生副本分裂。
2. **句柄归属 `sessionId`**：`handles` 以 `sessionId` 为键，解绑或跨会话覆写绑定（`replaceRouteBinding`）时均精准释放目标句柄，杜绝孤立句柄泄漏。
3. **同路由并发创建合并**：`pendingAcquires` 在 `acquireAgent()` 层对同一主 `routeKey` 的异步创建加锁，避免用户在全新话题内连发多条消息时并发拉起多个重复会话。
4. **回复形态与会话复用正交**：`replyMode` 仅在消息尚不在飞书话题中（`!msg.threadId`）时决定投递容器；一旦进入话题，回复始终留在话题内，并通过回执别名同步保证 `sessionMode: thread` 在任何合法配置组合下都不丢失上下文。
