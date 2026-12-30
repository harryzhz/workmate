# 安全与隐私规范（Security & Privacy Policy）

本文档说明 WorkMate（`@harryzhz/workmate`）的运行期安全边界、本地数据隐私原则、开源仓库防泄露规范及安全漏洞响应流程。

## 1. 运行期数据隐私与安全架构

WorkMate 是运行在用户本地宿主机的独立数字伙伴工作台（基于 DeepSeek Harness MIT 内核构建），遵循**本地优先、最小权限与零遥测**原则：

- **零遥测与无第三方中转**：本产品不收集任何使用遥测数据，不向除用户主动连接的渠道开放平台官方接口（如 `open.feishu.cn`、`accounts.feishu.cn`、`ask.feishu.cn`）与用户自行配置的模型服务商之外的任何第三方服务器发送配置、消息或代码内容。
- **本地存储与严格文件权限**：
  - 全局状态与敏感凭据统一存储在 `$WORKMATE_HOME/workmate/`（默认 `~/.workmate/workmate/`），包括 `workmate.db`（SQLite WAL 主库）、`config.snapshot.json`、`bridge.lock`、`operator-token`、`open-platform-session.json`、`user-oauth-tokens.json`、`cli-endpoint.json`，以及宿主根目录下 `.credentials.yaml`、`workmate-daemon.json`。
  - 数据目录以 `0o700` 创建，凭据与状态文件均以 `0o600` 权限原子写入（POSIX 平台）。
  - 工作区级附件下载与临时文件隔离写入 `<workingDir>/.workmate/`，主动代码修改隔离在 `<workingDir>/.worktrees/`，均自动加入目标仓库 `.gitignore`。
- **Apps 生成**在完整正文回执校验后单独发起，使用会话选定的运行时和本题公开需求。仅在正文与送达文本一致、未调用工具且通过隐私校验时，摘取本轮同受众的设计要点（最多 8 句、960 个字符）。不向生成任务提供会话历史或工具输出。原生模型不提供工具。外部生成仅允许声明隔离能力的适配器，使用临时工作目录和无历史线程。生成结果不经过会话、工具调用或普通回复，预检只回传固定诊断，禁止在日志中写入原始异常。失败不借用其他身份。生成阶段限时 5 分钟，每个实例最多 8 个并发任务。换绑、失权、停止或热重载后拒绝迟到结果。
- **逐消息会话**没有复用绑定。生成与读取必须校验本题的应用、会话、会话路由、原消息、发送者、接收范围和已确认回执。仅有托管会话记录无法授权。飞书草稿仍需有效的复用绑定。
- **Apps 草稿**只把经过隐私与安全检查的样式和静态节点送入断网沙箱，不执行模型生成的脚本。原生单选通过 CSS 切换结果。对声明有效的滑杆，沙箱内置逻辑只更新关联的数字和父元素的线性比例，不解释自定义表达式。输入留在沙箱内，不回传或持久化。草稿首次输入后，该框架停止向父页上报尺寸变化，长内容在框内滚动。
- **Web Apps 预览**仅对有提问权限且 Apps 授权有效的会话 Owner 开放。原型入口确认送达后，服务器重新鉴权并下发终稿，页面脚本只在此后激活。只有同一次尝试中连续挂载的预览可将有效输入保留到授权终稿。回合结束后，恢复权限或重试须重新读取本题授权结果，不能从历史消息恢复草稿。
- **飞书侧栏预览**默认关闭，群聊可覆盖伙伴设置。开启后，仅在 Apps、卡片回复和会话准入均有效时，才向本题接收者分享生成中的草稿。沿用旧会话、引用消息、使用私有记忆或无法确认来源时，不发预览。工具调用、插话或重试会停止本次预览。
  - 首卡禁转发，回执和受众核验通过后才放行。预览凭据仅限本题本次尝试，最长有效 2 分钟。持有有效预览链接即可读取草稿，请勿外传。链接和卡片回执均不能证明查看者身份。预览凭据不能换取正式链接、终稿或后续题目。请从原会话的最终回复打开终稿。
  - 侧栏通过同源 POST 提交短期凭据，不带 Cookie 或引荐信息，不接受重定向。服务端校验 Host 和 Origin，通过 SSE 只推送经校验的静态画面和状态，禁止缓存，不发送脚本或推理内容。预览流只在内存保留最新画面，不持久化草稿或预览凭据明文。预览不回传输入。
  - 隐藏或断线即清屏，重连先重验。撤回、失权、换绑、过期或关停后终止预览。终稿确认后清空草稿，独立授权的正式页面从初始值开始，不跨凭据传递输入。热重载只恢复可核验的投递进度，不恢复草稿授权。
- **Apps 撤回**按会话和消息核对。群聊共享同群伙伴收到的撤回，私聊还须匹配伙伴。缺少可信会话范围时仅按原伙伴处理。撤回会终止预览和在途投递，并阻止迟到回执发布页面。单题链接和会话内读取共用同一检查。
  - 撤回原题、实际回复目标、任一已送达正文段或已确认的预览卡后，Apps 回合停止投递，待恢复记录随即删除。自然提问尚未确定是否生成页面时，只记录该题禁止投递 Apps，普通文字回复仍按原规则处理。回执迟到、缓存淘汰和关停快照都不能恢复已撤回的投递。
  - 系统清理预览卡时，原卡回执保留到平台明确确认删除。读卡核验期间的撤回立即生效。提交删除后，只暂缓判定同一回合、同一受众和同一张卡的潜在自删回声。管理员撤回、原题和回复目标的撤回始终生效。若收到匹配撤回而删除被拒、被中断或未确认，关停重开后也不补发。确认自删后，同卡作者通知无论先后均不取消合法投递。更新明确失败且确认自删时，后台任务只补发一次终稿入口，不重发已确认的正文。更新结果不确定时禁止补发。
  - 已核验的自删结果独立于本地出站缓存和待恢复记录。写入暂时失败时先在内存标记，记录脱敏告警，最多自动重试三次。热重载及正常关停前再次尝试写回。每次写回都核对原回合、伙伴、应用、受众、来源消息和卡片版本，只更新仍匹配的记录。重试只补写本地状态，不重复删卡或发消息，不重建已领取的回合，也不恢复预览凭据。
  - 存储暂时不可写时，当前实例先在内存撤权，按记录标识阻止读取和恢复。删除失效页面、清退待恢复回合及保存撤回决定各最多自动重试三次，后续读取或正常关停还会尝试写回。若存储一直无法写入且进程在写回前退出，内存状态无法跨进程恢复。
- **飞书 Apps 历史**：机器人卡片先按原始字段清除 Apps 源码，再写入缓存并标记 `sanitized_v=1`。持久化缓存同时保存正文的 SHA-256 摘要。仅当标记有效且摘要匹配时，回填才跳过旧版去重补偿。旧缓存曾合并相邻的相同字段，若无法区分公开示例的结束符和下一段私有内容的开头，保留安全前文和公开示例，隐藏有歧义的后缀。恢复出的片段只用于清洗，不能执行。
- **密钥与控制台管理 CLI 分层隔离边界**：
  - 面向前端控制台返回的视图经 `toPublicBotView()` 脱敏，不回传 `larkAppSecret` 明文，且从不向 CLI 输出渠道应用密钥或用户 OAuth Token 明文。
  - **本机宿主机终端**：仅持有本机 `0o600` `operator-token` 且**不携带**任何 Agent 会话头时，被判定为宿主机操作者，拥有完整控制台管理权限与运维排空权限（含 `/api/workmate/console-login/issue`）。
  - **飞书 Agent 会话内 CLI（`console_admin` / `console_admin_destructive` / `console_admin_or_operator` / `console_admin_destructive_or_operator`）**：默认 fail-closed 拒绝非管理员与非直接交互调用；新建数字伙伴默认开启「允许管理员通过 CLI 管理控制台」（`adminCliControlEnabled: true`，存量老伙伴保持既有配置，可随时由管理员发 `/admin-cli on|off|status [bot]` 秒级开关，或在关闭态发起单字段开启 Bootstrap 破死锁请求并经飞书卡片确认生效），后端 `ExecutingTurnContext` 核验当轮满足以下全部条件时放行：
    1. 触发来源必须为人类直接交互（`p2p` / `mention` / `active-thread`），严禁旁听监听（`listener`）、代答（`substitute`）、多智能体协作（`peer-collab` / `peer-ask`）或后台定时/提醒任务触发；
    2. 当轮及合批合并队列内**所有**消息发起人均为人类用户且全部属于该数字伙伴的 `adminUsers`（防合批搭便车）；
    3. **高危与敏感权限变更强制飞书审批卡片（1A）**：删除数字伙伴、删除运行时配置、硬删除记忆、轮换只读链接密钥、排空入站（`/lifecycle/drain`）、插件热更新（`/plugins/update` 及 `/plugins/update/force`）、修改 `adminCliControlEnabled` / `adminUsers`、关闭态单字段 Bootstrap 开启，以及注册/修改/移除 `mode: "plugin"` 可执行身份插件时，后端强制向管理员发出飞书交互审批卡片（仅 `allowed-once` 放行，拒绝或超时返回 `403`）；
    4. **审批单禁代批、脱敏与防自答护栏**：`POST /approvals/:id/decide` 全面禁止会话内 LLM（含管理员 CLI 会话）代人类审批任何高危操作单（统一返回 `403 admin_cli_approval_decide_forbidden`，仅人类可在飞书交互卡片、Web 控制台或宿主机终端确认）；`GET /runtime-profiles` 与 `GET /identity/config` 对会话内管理员 CLI 自动掩码 `env`/`extraEnv` 敏感值；`POST /questions/:id/answer` 强制禁止回答当前会话自身挂起的交互提问（返回 `403 admin_cli_self_answer_forbidden`）。
    5. **外置运行时防裸 `sessionId` 冒用与受限作用域隔离**：已绑定 `external_session_links` 的外置运行时会话调用 CLI 时，必须携带匹配的外部会话标识（`x-workmate-external-session-id` / `ext:`）或有效的 Per-Session HMAC 证明（`x-workmate-session-proof`），否则 fail-closed 返回 `403 session_proof_required` / `403 session_proof_invalid`；普通受限 CLI 会话对 `/agent/send`、`/agent/history`、`/agent/messages/:id` 及 `/bindings`、`/reminders`、`/topics`、`/events`、`/groups` 等只读列表强制按所属数字伙伴/群聊作用域裁剪与拦截。
- **普通提问晚答**：仅当原发起人的身份有据可查，且本人在同一应用的原卡提交有效回答时，原会话的本次续轮可按该成员当前授权解析工具。仅信任本应用原卡、档案或查询确认的成员标识。仅当通讯录成功返回本人且未提供 Union ID 时，才检查临时成员授权。展示缓存、查询失败和退避均不能作为授权依据。请求或轮次取消、查询超时即拒绝，迟到回执不能补授身份。确认 Union ID 后不再使用临时成员键的授权。跨应用同机交棒须核对目标应用的成员映射，标识冲突时拒绝沿用。续轮仍为机器人来源，不授予控制台管理、审批、自动化创建者或再委托身份。代答、跳过和缺失身份记录均不授予成员身份。审批超时仍拒绝。
- **鉴权与会话接管边界**：
  - `/api/workmate/*` 与 `/api/workmate-rpc` 默认 fail-closed，必须通过宿主 `ctx.connection.admit(req)` 或本地受限 CLI / Operator Bearer Token 鉴权，写操作额外执行同源（Origin/Host）校验。
  - 桌面端会话打开通道（`/api/workmate/desktop/*`）永远严格限定为 Owner 会话访问；控制台一次性登录签发接口（`/api/workmate/console-login/issue`）限定 Owner 会话或纯宿主机终端，严禁向 Agent 会话签发；本地目录浏览（`/api/workmate/fs/dirs`）、审批/提问裁决（附防自批/防自答护栏）与提醒审批（`/api/workmate/reminders/:id/approve`）面向 `console_admin`（Owner、宿主机终端与已授权管理员 CLI）开放。
  - **纯 loopback（本机访问）**：`/api/workmate/open` 使用进程级 32 字节随机密钥签发的 HMAC-SHA256 票据完成同源 Owner 跳转，绝不向群聊消息泄露主 `launchToken`。
  - **非 loopback（局域网 / 服务器 / 反向代理）**：`/api/workmate/open` 绝不签发 `launchToken`。已认证的 Owner 点击后直接跳转进入完整会话；未登录的群成员仅在持有对应会话的有效 `v2` HMAC 票据（默认 30 天 TTL，过期自动拒收，群顶栏任务看板标签页剩余不足 7 天自动续期）且开启「允许群成员只读查看」时，通过只读隔离策略进入单会话只读视图，管理员可随时在控制台一键重置签名密钥令历史链接立即失效。
  - **群内指令、私聊豁免与卡片按钮权限**：群聊内 `/agent`（修改本群独立运行时 / `inherit` 恢复默认）、`/model`（修改本群默认模型）、`/cot`、`/admin-cli` 与提醒事项卡片按钮均 fail-closed 限定数字伙伴 `adminUsers` 中的人类管理员；`adminUsers` 私聊豁免 `allowedUsers` 白名单，且在 `p2pEnabled: false` 时保留 `/console` 与 `/admin-cli` 防反锁入口。
  - **主机订阅额度（`/usage`、`/usage refresh`）** 仅接受已明确识别的私聊或群聊中、本伙伴 `adminUsers` 内的人类发起人。私聊关闭时不增加命令豁免。详情仅向该管理员本人发送不可转发的私聊卡，不写入卡片历史回填。群聊仅给通用提示，私聊失败或缺少回执时也不回传读数。命令审计只记 `/usage`。
  - **控制台一次性登录指令（`/console`）**：仅允许 `bot.adminUsers` 中的人类管理员触发，签发进程内存态 **2 分钟有效、单次使用** 的 256-bit 不透明登录码，群内触发时仅通过私聊发送给该管理员，`GET`/`HEAD` 仅渲染确认页而不消耗凭据，仅在同源 `POST` 确认时原子消费并换取 30 天 `SameSite=Strict` Owner Cookie。

### 部署建议

- 如需在局域网或反向代理后暴露 WorkMate Web 服务，请配合 HTTPS 与可信反向代理鉴权，并避免将 `workmate.db*`、`config.snapshot.json`、`bridge.lock`、`cli-endpoint.json`、`operator-token`、`workmate-daemon.json`、`.credentials.yaml`、`open-platform-session.json`、`user-oauth-tokens.json` 同步到云盘或纳入版本控制。
- 为飞书自建应用按最小必要范围配置可见成员与群权限；不再使用时可随时在「渠道认证」中撤销用户 OAuth 授权或登出开放平台会话。

## 2. 开源仓库防泄露规范（面向贡献者）

在向本仓库提交代码、测试、文档、配置或媒体资源时，必须遵守以下隐私基线：

| 类别 | 严禁提交 | 合规替代方式 |
| --- | --- | --- |
| 密钥与凭据 | App Secret、API Key、OAuth Token、Cookie、Bearer Token、Launch Token、私钥（`.pem`/`.key`）、`.env` | 使用环境变量占位或测试桩字符串（如 `sec_test`） |
| 平台真实标识 | 真实飞书 `cli_*` / `ou_*` / `oc_*` / `on_*` / `om_*` ID、真实租户/群/成员名 | 使用语义化短占位符（如 `cli_xxx`、`ou_owner`、`oc_team`、`om_msg_1`） |
| 个人隐私信息 | 宿主机真实路径（`/Users/<真实名>`）、未授权个人邮箱、手机号、真实联系人信息 | 使用 `/Users/demo/...`、RFC 2606 保留域名（`example.com`）与虚构名称 |
| 组织/公司非公开信息 | 内部系统名、内部域名、私有 npm registry 源、真实线上告警/日志/源码路径与行号 | 使用完全虚构的通用业务场景与官方公开接口 |
| 媒体与构建产物 | 未脱敏的真实桌面/聊天截图与录屏、含敏感 EXIF 元数据的图片、本地 `.tgz` 与运行日志 | 使用合成/脱敏演示数据并检查媒体元数据 |

### 自动化检查

仓库内置零依赖隐私与密钥扫描脚本，所有 PR 与 `main` 分支推送均由 CI 自动执行：

```bash
pnpm run check:privacy          # 扫描工作区全部受跟踪及未忽略文件
pnpm run check:privacy:staged   # 仅扫描 Git 暂存区（适合 pre-commit hook）
pnpm run check:privacy:history  # 扫描全量 Git 历史 commit 文本与 blob（支持传 range）
```

贡献者可在主仓库本地（已被 `.gitignore` 忽略）创建 `.local/privacy-denylist.txt`，每行填写需要额外拦截的个人姓名、组织内部域名或内部代号（支持 `#` 注释行与 `/regex/flags` 语法）。脚本会自动加载该本地文件（在 `git worktree` 中会自动继承主仓库根目录下的 `.local/privacy-denylist.txt`），也可配合 `--require-denylist`（或 `PRIVACY_REQUIRE_DENYLIST=1`）在本地 Git Hook 中强制要求词表生效，从而在不向公开仓库暴露任何敏感词的前提下实现强拦截。

## 3. 安全漏洞与敏感信息披露

如果您发现了本项目的安全漏洞，或发现仓库代码/文档/媒体资源中意外包含敏感信息：

1. **请勿在公开 GitHub Issue 或 Pull Request 中直接披露细节。**
2. 请优先通过本仓库 GitHub 页面 **Security → Advisories → Report a vulnerability** 提交私密安全报告，说明受影响版本、复现步骤与潜在影响。
3. 如维护者不慎向公开历史提交了凭据，请第一时间在对应平台**吊销并轮换凭据**（不可仅依赖覆盖提交），随后再清理 Git 历史并通知受影响方。
