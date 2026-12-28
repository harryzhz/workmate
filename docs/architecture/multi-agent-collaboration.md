# 多智能体协作架构（Multi-Agent Collaboration）

WorkMate 的「多智能体协作」（实验性功能，位于群聊配置 **「实验性 → 多智能体协作」**，默认开启）采用**零后台群、零自建中继、同群本机伙伴默认自动互信 + 双模自动路由**架构，用统一的 `workmate peer` CLI 和安全护栏覆盖「同群自动协作」「手动混编跨机协作」与「跨角色开发小队」场景。

## 1. 总体拓扑与双模自动路由

上层 Agent 与人类只面对一套统一入口；底层由 `PeerCollabService` 查询 `BotConnectionPool` 自动识别目标数字伙伴是否位于同一进程且在线，决定走同机 `LocalPeerBus` 还是跨机飞书原话题：

```mermaid
flowchart TB
    Entry["统一入口：workmate peer list / handoff / ask & 裸 /cancel"]
    Router{"目标伙伴是否同机在线？"}

    Entry --> Router

    Router -- "同机在线" --> LocalBus["同机直通 · LocalPeerBus"]
    Router -- "跨机 / 异地部署" --> Feishu["跨机协作 · 飞书原话题 + 外部共享载体"]

    LocalBus --> LocalHandoff["公开交棒：Turn-End 零尾巴进程内直唤"]
    LocalBus --> LocalAsk["后台静默问询：peer ask（隔离临时会话，不刷群）"]
    LocalBus --> LocalMulti["多 @ 并发：0ms 确定性串行退让"]

    Feishu --> FeishuHandoff["公开交棒：Turn-End 发送原生飞书 text @ 消息"]
    Feishu --> FeishuArtifacts["大产物真相源：Git 分支 / PR / 飞书云文档 / 附件"]
    Feishu --> FeishuMulti["多 @ 并发：Reaction / 回复观测退让 + 超时兜底接管"]
```

### 四条核心红线

1. **记忆与凭证本机自治**：不同步 `workmate.db`，不跨机传递密钥或本地环境；拥有对应代码仓与工具权限的数字伙伴在自己所在宿主机执行任务。
2. **大产物全部走外部真相源**：代码通过 Git 分支 / PR URL 传递，方案、评审与长日志通过飞书云文档或附件传递；话题正文只发精简结论与产物链接。
3. **同群本机自动互信与未知机器人 fail-closed**：未绑定小队的群默认 `collab.enabled = true`、`autoLocalPeers = true`；同一飞书群内存在 **≥ 2 个启用且允许在本群响应的本机数字伙伴** 时，SSOT（`resolveEffectiveGroupConfig`）自动将其纳入有效协作白名单；单 Bot 群有效态恒为 `effectiveCollab.enabled = false`（零污染、零多余标签）；未知跨机或三方机器人始终默认拦截，必须显式加入白名单或通过小队绑定。
4. **硬协议防循环与高危审批本群回流**：由代码层的白名单、轮次计数（`maxHops`，整数 `1–200`）、收尾轮硬阻断（`final_round`）与纯客套收尾零 LLM 跳过兜底，不依赖 Prompt 自觉；人类任意发言清零本话题计数，裸 `/cancel` 级联停止全员。任意机器或后台 `peer ask` 触发 `workmate approval` / `workmate ask` 时，一律在当前业务群原话题弹交互卡片并映射为真实人类发起人，严禁 Bot 互批。

### 默认自动本机互信规则（方案 B1）与安全边界

- **6 项准入条件**：`LarkBridgeStore.listAutoLocalPeersInChat` 与 `resolveEffectiveGroupConfig` 共同把关，仅当同群另一本机伙伴同时满足（1）非自身、（2）`otherBot.enabled === true`、（3）`isBotInChat(otherBot.id, chatId) === true`、（4）`isGroupEnabled(otherBot, otherRawGroup) === true`、（5）未显式关闭本群协作（`enabled !== false`）、未将当前伙伴放入 `excludedLocalBotIds` 且未锁定为不包含当前伙伴的纯手动白名单（`autoLocalPeers === false`）、（6）未被本群生效协作小队托管时，才自动互信纳入有效白名单。
- **尊重显式退订与小队互斥**：
  - 用户可在群配置或 CLI（`--collab-off`）显式关闭单群协作，或仅取消勾选个别本机伙伴（写入 `excludedLocalBotIds`），显式配置始终优先。
  - 已绑定生效小队的群由小队 SSOT 托管，同群非小队成员不会自动混入小队白名单；已暂停的小队绑定（`binding_disabled`）或本群停用小队角色的成员（`member_disabled_in_group`）不会经自动协作在后台偷偷重新拉起。
  - SQLite Migration 029（`029_default_group_collab`）严格区分存量状态：旧版未触碰默认值自动升级为 `enabled: true, autoLocalPeers: true`；历史显式自定义后关闭的配置保持 `enabled: false`；历史手工启用的白名单自动补写 `autoLocalPeers: false`，避免旧精准白名单意外混入其他本机伙伴。
- **应用隔离 `open_id` 有界缓存与入站懒自愈**：
  - `LocalPeerOpenIdCache` 按 `(viewerBotId, chatId)` 维护上限 2,000 条的 LRU 缓存（删除伙伴或群配置时清理），通过 `resolveBotOpenIdInViewerMembers` 单点算法解析并仅缓存真实飞书 `ou_*`（永不混用跨应用 `botOpenId` 或持久化 `local:*`）。
  - `onChatsSynced` 后台异步预热多本机伙伴群的真实 `open_id`；`listGroupCollabCandidates` 顺手回写；入站热路径（`InboundPipeline`）仅在存在 `local:*` 占位符且遇到飞书原生机器人 `@` 或人类同消息多 `@` 时按需触发 2s 超时 + in-flight 去重懒自愈，普通人类单 `@` 消息零额外延迟；跨机/降级发送飞书原生 `text @` 前若仍为 `local:*` 会先按需解析，仍解析失败则显式报错，严禁发出无效 `<at user_id="local:...">` 标签。

## 2. 入站护栏与防循环协议

### Step 0 机器人 `@` 默认 fail-closed

`packages/channels/lark/src/peer-collab-guard.ts` 在 `decideLarkRouting` 的 Step 0 统一拦截 `senderType === 'bot'` 的群聊直接 `@` 提及：

- 群未开启 `collab.enabled` 或发送方不在 `collab.peers` 白名单且 `allowHandoff !== false` 时，默认静默拒绝（不进入普通 `mention` 分支，但仍允许落入显式开启 `senderType: 'bot'` 的主动监听规则）。
- 新建小队和四种内置模板默认接力 30 轮。新绑定的群跟随小队，群内单独设置的上限优先，`workmate team bind <teamId> <chatId> --max-hops 0` 恢复继承。已有小队和群绑定保留原值，普通群仍默认 4 轮。将普通群转存为小队时沿用原群上限。
- 跨机话题从最新消息向前逐页读取，只取计数所需的消息和发送者信息。机器人附件不计轮次，同一伙伴跨页连续发言只算一轮。读到最近的人类发言、话题起点或已能确定超限时停止。每页最多 50 条，最多 8 页，共用 1.5 秒时限。历史中断、游标异常或预算耗尽仍无法确认轮数时，拦截本次接力并记录 `peer_collab_history_incomplete`。普通历史查询仍最多返回 100 条。
- 命中白名单时，按 `PeerHopTracker` 本地计数与远端话题历史重算（`countPriorPeerCollabHops`，同一伙伴连续发言合并为一轮）取最大值计算当前 `hopCount`：
  - `hopCount > maxHops`：直接阻断并记录 `peer_collab_events(kind='blocked')`。
  - `hopCount === maxHops`：注入 `<peer_collab final_round="true">`，汇总结果并通知已核实的人类发起人，不默认要求确认。后端同时拒绝暂存交棒和 `--immediate`。
- 收到对方纯客套收尾（如「收到」「好的，辛苦了」「LGTM」）且无图片附件时，在 `InboundPipeline` 以零 LLM 成本快速静默跳过。

### Turn-End Dispatch（回合末统一交棒）与协作名录注入

- **小队暂停时怎么说**：仅当确需人介入时，生效小队的主控和成员在公开回复或卡片的第一句写清谁在哪里做什么，再说原因、完成标准和下一步。决策列选项、影响和推荐理由。内部可处理、等待 CI、已完成或用户叫停时不索要确认。
- **让人能接着办**：普通提问卡送达后，无新进展就不再发等待提醒或复述选项。有有效原卡时直接在卡上提交，无需另发文字或点名。否则，确需文字补资料时，请人在原话题输入 `@`、选中当前回复伙伴并同条发送内容；仅点名模式会忽略纯文字。只缺接力时点名生效主控；主控停用、未入群或离线时由当前伙伴接收并跟进。继续接力和审批超时都不代表授权。
- **飞书选人和内部交棒分开**：选人提示只用接收者现有连接已核实的飞书显示名，不在入站时请求资料。名称不可靠时由当前伙伴接收，例如「请在原话题输入 `@`，选中与本条消息发送者同名、同头像的机器人，同条发送『继续核对导出文件行数』。」不猜别名、不代点名、不改触发策略。内部名录和 `peer handoff` 仍用 WorkMate 配置名。
- **整批末轮优先**：无论首轮还是续聊，排队合批中只要有末轮，保留用户正文、多人分工和收尾通知，不再提示交棒。暂存和立即交棒均返回 409。
- **协作名录自动注入（`<collab_peers>` + 续轮锚点）**：只要群聊开启 `collab.enabled` 且配置了协作伙伴，无论由 `listener`、单 `@` 还是多 `@` 触发，新会话首轮均由 `InboundPayloadHydrator` 自动注入 `<collab_peers>` 名录（包含伙伴名称、职责分工 `roleSummary`、路由模式 `local`/`feishu` 与主控身份）；长会话后续续轮（非末轮）则在 `<lark_context>` 内注入单行轻量协作锚点，防止长上下文稀释队友分工意识。对于单智能体 + 单群聊（非私聊、非复用原会话、非多群广播）的定时任务（`ScheduleNotifier`），首轮同样复用同一套 `resolvePromptCollabRoster` + `composeCollabPeersReminder` 自动注入 `<collab_peers>`。
- **回合末统一交棒**：`workmate peer handoff` 默认将交棒请求暂存在当前活跃回合（群聊交互走 `TurnStateRegistry.stagePendingHandoff`，定时任务走 `ScheduleNotifier.stagePendingHandoff`，均保持同轮单槽替换语义防并发扇出），等待本轮主回复或定时任务主卡片成功投递飞书后再触发投递：
  - 若本轮被静默（`workmate silence` / 空输出 / `<no_reply/>`）、命中非工作日免打扰或 `notifyOn="error_only"`、撤回、禁用、裸 `/cancel` / `aborted` 取消或异常失败，暂存交棒自动清空，避免产生幽灵交棒；定时任务多目标广播时仅对归属 `(botId, chatId)` 的群聊派发一次。
  - 若目标伙伴在同机且在线，`LocalPeerBus.dispatchLocalHandoff` 直接将上下文与本轮回复正文合成进程内交棒回合直唤目标伙伴（定时任务场景以卡片消息 `sent.messageId` 或原话题锚定并复用卡片绑定路由与自动化发起人身份），群聊内不出现冗余的「`@BotB` 传话尾巴」；同机交棒支持通过 `--context-file <[标签::]路径>` 传递本地共享调研/快照路径引用（不刷屏群聊）。
  - 若目标伙伴跨机、同机未连接或显式传 `--immediate`，自动降级/直发原生飞书 `text @` 消息（飞书仅对 `text` / `post` 消息触发原生 `@` 推送，不发交互卡片；定时任务场景以 `replyInThread: true` 话题回复挂在定时任务卡片下）并附带精简摘要与外部产物链接；服务端与协议层双层拦截/剔除 `context_file` 本地路径，避免宿主机路径泄露到公开群聊。

## 3. 同机静默问询（`workmate peer ask`）

`LocalPeerBus.executePeerAsk` 面向「主控先在后台做单次快速口径确认/轻量查核，再由主控统一回复人类」的场景；对于多步复核、长耗时排查或需对方修改代码/独立验收的任务，请直接使用 `workmate peer handoff` 异步交棒，避免同步长等阻塞主控回合：

- **严格限定同机与单点快问**：跨机伙伴显式报错（`peer_ask_local_only`），引导改用 `workmate peer handoff`；已废弃 `--deep` 重度模式（CLI 与后端均 fail-closed 报错 `peer_ask_deep_deprecated` 引导改用 `peer handoff`）；禁止跨群、跨伙伴越权调用（fail-closed CLI 会话作用域校验）。
- **隔离临时会话、防排水死锁与同话题只读记忆**：在目标伙伴侧创建无痕一次性临时会话执行（`ephemeralUntracked: true`，不污染工作区树与 `managed_sessions`），通过能力无关连接选项 `allowRetiringBorrow` 在软退休健康进程上安全重入借用（保持单进程 `--app-data-dir` 写锁独占）、在硬退休忙碌时 fail-fast 避免 60s 排水死锁；首轮本地只读提取目标伙伴自己在本话题最近 1–2 轮结论摘要注入 `<target_thread_memory>`（≤ 1,500 字、严格按 `(botId, chatId)` 隔离、零飞书 HTTP）。
- **快问结束时释放资源**：从同步占用并发名额起，每次请求独立清理计时器、取消监听、执行上下文和在途索引。更新活动时间、写入归档标记和释放临时会话分别尝试，仍由会话管理器保护在途轮次和待答问题。取消、超时、执行失败或达到工具调用上限时，即使读取最终锚点或写入协作事件失败，也保留原状态、诊断和已有的部分回答。审计与清理失败的告警只记录快问编号和失败步骤。
- **预算守卫、人类审批暂停墙钟与精准单点停止**：调用链环路检测（A→B→A 立即拒）、最大嵌套深度 ≤ 2、全局并发上限 ≤ 4、超时控制（默认 120s，范围 5–600s；按模型能力动态降档，冷态目录查询超时 2s；`PeerAskBudgetGuard` 追踪在途 `activeToolCallIds`，75% 时间预算绝不打断纯推理收尾，仅在工具返回边界或后续新工具调用时软刹车；不支持中途 steer 的标准 ACP 超步 `maxToolCalls + 2` 提前止损并返回已捕获 `partialAnswer`；进入人类审批/提问卡等待态时自动暂停墙钟与 75% 计时器，人类响应后按剩余预算恢复；超时/止损响应附带 `partialAnswer` / `softBrakeReason` / `toolCalls` 诊断字段），并与父会话及话题级裸 `/cancel`（或裸 `/stop`）绑定级联取消；同时支持按单智能体或 `askId` 精准停止，不中断主控或其他并行伙伴：
  - **飞书群聊**：`@某伙伴 /stop`、`/stop @某伙伴`、裸 `/stop <伙伴名>` 或 `@主控 /stop <伙伴名|@伙伴|askId>` 均只停止目标单智能体；仅无 `@` 且无参数的裸 `/cancel` / `/stop` 触发全员急停。
  - **CLI / 控制面**：`workmate peer status`（`GET /agent/peer/active`）查看活跃伙伴与在途 `peer ask`；`workmate peer stop --to <伙伴> | --ask-id <askId>`（`POST /agent/peer/stop`）精准终止目标并写入 `peer_collab_events(kind='cancel')` 审计。
- **跨应用人类审批回溯**：解析话题内最近人类发起人的 `union_id` 并通过目标伙伴应用映射为目标应用视角下的 `open_id`，确保后台 `peer ask` 触发的 `workmate approval` / `workmate ask` 仍只接受真实人类审批。

## 4. 多 `@` 并发仲裁（同机确定性 + 跨机退让兜底）

当人类在同一条群消息中同时 `@` 多个协作伙伴时，`resolveMultiMentionCoordinator` 按固定优先级选举主控：**群配置指定主控（`coordinatorOpenId`） > 消息中首位被 `@` 的协作伙伴**。

- **同机确定性串行**（`LocalPeerBus.arbitrateSameHostMultiMention`）：
  - 主控立即进入执行（`action: 'lead'`），注入 `<multi_mention_coordinator>` 提示优先给框架并按需调用 `workmate peer handoff`。
  - 非主控检测到主控在本机在线时，0ms 静默退让（`action: 'yield', mode: 'local'`），零碰撞、零额外延迟。
- **跨机观测退让与离线兜底**（`CrossHostBackoffCoordinator`）：
  - 主控在执行前确保对原消息加反应（默认复用已配置反应，未配置时自动补 `OnIt`，回合结束后自动撤销）。
  - 非主控在未检测到同机主控时，进入有界退让窗口（`multiMentionWaitSec`，默认 `6s`，范围 `3–20s`）：实时监听飞书 `im.message.reaction.created_v1`（应用反应）与群内主控机器人回复消息，并在窗口中点做 1 次轻量 `listMessageReactions` 兜底查询。
  - 一旦确认跨机主控已认领，立刻静默退让并记 `peer_collab_events(kind='backoff', mode='feishu')`。超时仍无认领且消息仍有效时，由本机接手。
  - 执行 `/new` 或提醒接管话题后，只取消本伙伴在该群、该话题的旧消息等待，清理认领订阅和定时器。伙伴信息查询可由其他话题继续使用。

## 5. 配置、持久化、任务聚合与观测

- **配置入口**：群聊配置弹窗 **「实验性 → 多智能体协作」**（`GroupCollabSection.tsx`）及「小队」视图，支持自动发现群内机器人并标注「本机 / 跨机」，保存时可一键双向同步同机协作伙伴的群配置。
- **存储模型与任务级会话聚合（Schema v27）**：
  - `peer_collab_events`（有界上限 5,000 条 + 90 天保留期）记录 `handoff` / `ask` / `backoff` / `cancel` / `blocked` 事件，v27 新增 `from_session_id` / `to_session_id` / `thread_id` / `trigger_message_id` 与 `(chat_id, to_bot_id, trigger_message_id)` 局部索引：
    - 同机 `local handoff` 先同步落库 `peer_collab_events`（含唯一 `trigger_message_id`）再派发异步 `handleInbound`，待接收方 `acquireAgent` 拿到 `sessionId` 后按 `(chat_id, to_bot_id, trigger_message_id)` 精确回填 `to_session_id`（零竞态、多轮往返不串位）；
    - `peer ask` 在 `LocalPeerBus` 一次写齐双方 `sessionId` 与 `collab_task_sessions(role_kind='peer_ask')`；跨机 `feishu handoff` 写入 `from_session_id` 与 `trigger_message_id = sent.messageId`。
  - `collab_task_sessions`（`PRIMARY KEY (chat_id, task_anchor, session_id)`，有界上限 5,000 行 + 90 天留存）在**不合并底层 DSH 会话**的前提下，按规范任务锚点（`omt_*` 原生话题 ID 优先于 `om_*`）在读层聚合同一任务下的全部成员会话与 `peer_ask` 子会话：
    - 仅在协作群/小队群或 `peer-collab`/`peer-ask` 触发时准入，排除私聊与未回复监听会话；
    - 飞书首次创建话题返回 `omt_*` 时，通过 `promoteCollabTaskAnchor` 在单一 SQLite 事务内冲突安全合并 `om_* → omt_*` 并同步更新 `peer_collab_events`；
    - `sessionMode: chat` 的长会话不覆盖其他话题标题，并在统计 Token/耗时时严格按单话题时间窗隔离；
    - 列表聚合经 SQL 下推 `HAVING COUNT(DISTINCT bot_id) >= 2 OR has_collab_event = 1`（精准纳入同话题双 `@` 协作与跨机单本地成员交棒，过滤日常单人问答），Token 严格只聚 `telemetry_usage_events(record_kind='llm_step')` 防双计，执行耗时聚合 `turn`/`proactive` 的 `COALESCE(exec_ms, latency_ms)` 并叠加 `peer_collab_events(kind='ask').duration_ms`，实时叠加 `SessionCoordinator` / `LocalPeerBus.listActiveAsks` 运行态。
- **观测、聚合接口与 CLI**：
  - `GET /api/workmate/observability/peer-collab?window=24h|7d|30d|90d&botId=&chatId=&limit=` 通过 SQLite SQL 分组聚合返回计数与最近明细；观测枢 **「洞察」** 页签下嵌 `PeerCollabPanel`。
  - `GET /api/workmate/collab/tasks`、`GET /api/workmate/collab/tasks/:taskKey`、`POST /api/workmate/sessions/batch-preview`（单次上限 12 个 `sessionId`）均严格要求 `policy: 'console_admin'`（禁止向 `lark-viewer` 访客开放）；对应 CLI 为 `workmate session collab list` 与 `workmate session collab show <taskKey>`。

## 6. 关键模块索引

| 模块 | 路径 | 职责 |
| --- | --- | --- |
| 协议与防循环纯函数 | `packages/channels/lark/src/peer-collab*.ts` | Schema、Step 0 拦截、轮次重算、多 `@` 选举、客套跳过判定 |
| 飞书反应事件与查询 | `packages/channels/lark/src/lark-transport.ts` | `im.message.reaction.created_v1` 分发与 `listMessageReactions` |
| 协作服务与交棒调度 | `packages/workbench/src/peer/collab-service.ts` | 伙伴发现、同机同步、Turn-End 交棒路由与飞书降级 |
| 同机协作总线 | `packages/workbench/src/peer/local-bus.ts` | 零尾巴直唤、同机多 `@` 仲裁、`peer ask` 与级联取消 |
| 跨机退让协调器 | `packages/workbench/src/peer/backoff-coordinator.ts` | 反应/消息认领观测、有界等待窗口与离线兜底 |
| 协作事件与任务聚合仓储 | `packages/workbench/src/storage/peer-collab-repo.ts`、`packages/workbench/src/storage/collab-task-repo.ts`、`packages/workbench/src/storage/collab-task-query.ts` | `peer_collab_events` 与 `collab_task_sessions` 写入、锚点原子晋升、SQL 聚合与实时态叠加 |
| CLI 入口 | `packages/cli/bin/peer-command.mjs`、`packages/cli/bin/commands/session-command.mjs` | `workmate peer list/handoff/ask` 与 `workmate session collab list/show` |
| 配置与观测 UI | `packages/ui/src/components/GroupCollabSection.tsx`、`packages/ui/src/views/PeerCollabPanel.tsx` | 群「实验性 → 多智能体协作」配置与观测枢协作明细面板 |
