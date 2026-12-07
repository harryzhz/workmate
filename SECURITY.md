# 安全与隐私规范（Security & Privacy Policy）

本文档说明 WorkMate（`@harryzhz/workmate`）的运行期安全边界、本地数据隐私原则、开源仓库防泄露规范及安全漏洞响应流程。

## 1. 运行期数据隐私与安全架构

WorkMate 是运行在用户本地宿主机的独立数字伙伴工作台（基于 DeepSeek Harness MIT 内核构建），遵循**本地优先、最小权限与零遥测**原则：

- **零遥测与无第三方中转**：本产品不收集任何使用遥测数据，不向除用户主动连接的渠道开放平台官方接口（如 `open.feishu.cn`、`accounts.feishu.cn`、`ask.feishu.cn`）与用户自行配置的模型服务商之外的任何第三方服务器发送配置、消息或代码内容。
- **本地存储与严格文件权限**：
  - 全局状态与敏感凭据统一存储在 `$WORKMATE_HOME/workmate/`（默认 `~/.workmate/workmate/`），包括 `workmate.db`（SQLite WAL 主库）、`config.snapshot.json`、`bridge.lock`、`operator-token`、`open-platform-session.json`、`user-oauth-tokens.json`、`cli-endpoint.json`，以及宿主根目录下 `.credentials.yaml`、`workmate-daemon.json`。
  - 数据目录以 `0o700` 创建，凭据与状态文件均以 `0o600` 权限原子写入（POSIX 平台）。
  - 工作区级附件下载与临时文件隔离写入 `<workingDir>/.workmate/`，主动代码修改隔离在 `<workingDir>/.worktrees/`，均自动加入目标仓库 `.gitignore`。
- **密钥与控制台管理 CLI 分层隔离边界**：
  - 面向前端控制台返回的视图经 `toPublicBotView()` 脱敏，不回传 `larkAppSecret` 明文，且从不向 CLI 输出渠道应用密钥或用户 OAuth Token 明文。
  - **本机宿主机终端**：仅持有本机 `0o600` `operator-token` 且**不携带**任何 Agent 会话头时，被判定为宿主机操作者，拥有完整控制台管理权限与运维排空权限（`/api/workmate/lifecycle/drain|resume-intake`、`/api/workmate/console-login/issue` 等）。
  - **飞书 Agent 会话内 CLI（`console_admin` / `console_admin_destructive`）**：默认 fail-closed 拒绝全部控制台管理写操作；仅当目标数字伙伴由 Owner 显式开启「允许管理员通过 CLI 管理控制台」（`adminCliControlEnabled`，默认关闭）且后端 `ExecutingTurnContext` 核验当轮满足以下全部条件时放行：
    1. 触发来源必须为人类直接交互（`p2p` / `mention` / `active-thread`），严禁旁听监听（`listener`）、代答（`substitute`）、多智能体协作（`peer-collab` / `peer-ask`）或后台定时/提醒任务触发；
    2. 当轮及合批合并队列内**所有**消息发起人均为人类用户且全部属于该数字伙伴的 `adminUsers`（防合批搭便车）；
    3. 严禁自助提权：会话内 CLI 禁止修改 `adminCliControlEnabled`、`adminUsers` 与 `adminUserProfiles`；
    4. **破坏性操作强制审批**：`DELETE /bots/:botId`、`DELETE /runtime-profiles/:runtimeId/:profileId`、`DELETE /memory/:id?hard=1` 与 `POST /viewer/rotate-secret` 在会话内调用时，后端强制向管理员发出飞书交互审批卡片（仅 `allowed-once` 放行，拒绝或超时返回 `403`）。
- **鉴权与会话接管边界**：
  - `/api/workmate/*` 与 `/api/workmate-rpc` 默认 fail-closed，必须通过宿主 `ctx.connection.admit(req)` 或本地受限 CLI / Operator Bearer Token 鉴权，写操作额外执行同源（Origin/Host）校验。
  - 宿主机本地目录浏览接口（`/api/workmate/fs/dirs`）、审批与提问裁决接口（`/api/workmate/approvals/:id/decide`、`/api/workmate/questions/:id/answer`、`/api/workmate/reminders/:id/approve`）与桌面端会话打开通道（`/api/workmate/desktop/*`）永远严格限定为 Owner 会话访问；控制台一次性登录签发接口（`/api/workmate/console-login/issue`）限定 Owner 会话或纯宿主机终端，严禁向 Agent 会话签发。
  - **纯 loopback（本机访问）**：`/api/workmate/open` 使用进程级 32 字节随机密钥签发的 HMAC-SHA256 票据完成同源 Owner 跳转，绝不向群聊消息泄露主 `launchToken`。
  - **非 loopback（局域网 / 服务器 / 反向代理）**：`/api/workmate/open` 绝不签发 `launchToken`。已认证的 Owner 点击后直接跳转进入完整会话；未登录的群成员仅在持有对应会话的有效 HMAC 票据且开启「允许群成员只读查看」时，通过只读隔离策略进入单会话只读视图，管理员可随时在控制台一键重置签名密钥令历史链接立即失效。
  - **群内指令与卡片按钮权限收紧**：群聊内禁止执行会修改全局/群运行时配置的 `/agent` 指令；群内提醒事项卡片的确认/取消按钮默认 fail-closed，仅允许数字伙伴配置的 `adminUsers` 点击。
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
