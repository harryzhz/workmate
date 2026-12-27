# WorkMate 控制台全量管理与宿主机运维 CLI 参考

本文档为 `skills/workmate/SKILL.md` 的扩展参考，覆盖低频控制台全量配置管理（`bot` / `group` / `team` / `auth` / `identity` / `runtime` / `session` / `template` / `prompt` / `fs` / `ops`）及宿主机服务与数据库运维命令（`start` / `stop` / `restart` / `migrate` / `db` / `doctor` / `lifecycle` / `plugin`）。任意命令均支持离线执行 `workmate <domain> --help` 或 `workmate <domain> <sub> --help` 查看精确参数。

## 一、权限与安全边界（Fail-Closed）

- **本机宿主机终端**（持有本机 `0600` `operator-token` 且无会话上下文）：完整控制台管理、审批裁决与运维排空权限（含 `ops console-login`）。
- **飞书 Agent 会话内（Admin CLI）**：新建数字伙伴默认开启 `adminCliControlEnabled: true`（存量伙伴可由管理员发 `/admin-cli on [botId|botName]` 开启，或调用 `workmate bot update <botId> --admin-cli` 触发关闭态 Bootstrap 飞书卡片确认）。仅当当轮（及合批全部消息）由 `bot.adminUsers` 中的人类通过私聊 / `@提及` / 活跃话题直接触发时放行（`peer-collab`/`peer-ask`/旁听/代答不透传）。
- **强制人工审批（1A）**：删除数字伙伴/运行时配置/协作小队、硬删除记忆、轮换只读密钥、排空入站、插件热更新、修改 `adminCliControlEnabled`/`adminUsers`、以及注册/修改/移除 `mode: "plugin"` 可执行身份插件时，后端强制向管理员发送飞书交互审批卡片逐次确认。
- **严禁会话内代批与密钥泄露**：
  - `workmate approval decide` 对任何会话内 LLM（含管理员 CLI 会话）**统一拒绝（`403 admin_cli_approval_decide_forbidden`）**，仅人类可在飞书交互卡片、Web 控制台或宿主机终端确认；
  - 会话内 Admin CLI 读取 `runtime profile list` 与 `identity config` 时，敏感 `env`/`extraEnv` 值自动掩码为 `***`；
  - `ops console-login` 仅宿主机终端可用（飞书内用 `/console`）。
- **同群只读会话预览**：普通群聊会话允许只读调用 `workmate session preview <sessionId>` 与 `workmate session collab list/show` 查看**同群**会话/协作任务；Dreaming 会话允许查看**同 Bot** 下的会话与协作任务；跨群/跨 Bot 一律返回 `403`。

所有配置写入命令支持高频 flags + `--patch-json` / `--patch-file`（与当前配置深度合并，不丢未传字段和密钥）+ `--dry-run` 预览。

---

## 二、控制台全量管理 CLI

### 1. 数字伙伴管理（`bot`）

```bash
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
```

### 2. 群聊配置与持久化协作小队（`group` / `team`）

```bash
workmate group list [--bot <botId>]
workmate group get <botId> <chatId>
workmate group sync [botId]
workmate group update <botId> <chatId> [--enable|--disable] [--cwd <dir>] \
  [--reply-mode inherit|new-topic|reply|chat] [--session-mode inherit|thread|per_message|chat] \
  [--trigger-mode inherit|mention_and_active_thread|mention_only] \
  [--role-mode inherit|append|override] [--role-name "..."] [--role-prompt "..."] \
  [--listener-on|--listener-off] [--listener-scope all|top_level] [--listener-mention-filter exclude_peer|any|none] [--listener-prompt "..."] \
  [--collab-on|--collab-off] [--collab-max-hops <1-200>] [--collab-peer <openId|botId|名称[::分工]>] [--collab-coordinator <botId|名称|self>] [--sync-local-peers] \
  [--patch-json '{...}'] [--dry-run]
workmate group reset <botId> <chatId>
workmate group collab candidates <botId> <chatId>

# 新建小队和内置模板默认 30 轮，普通群默认 4 轮。更新时省略上限保留原值。
# 每群至多绑定一个小队。新绑定默认继承，bind --max-hops 0 或 inherit 可清除本群覆盖。
workmate team list
workmate team get <teamId>
workmate team create --name "研发交付小队" [--desc "..."] [--cwd <dir>] [--shared-prompt "..."] \
  [--member <botId[:角色名[:分工简述]]>] [--max-hops <1-200>] [--patch-json '{...}']
workmate team update <teamId> [--max-hops <1-200>] [--name "..."] [--cwd <dir>] [--shared-prompt "..."] [--patch-json '{...}'] [--dry-run]
workmate team delete <teamId>   # 破坏性操作：Agent 会话内自动触发管理员审批卡片
workmate team bind <teamId> <chatId> [--cwd <dir>] [--shared-prompt "..."] [--coordinator <memberId>] \
  [--max-hops <0|1-200>] [--reply-mode inherit|new-topic|reply|chat] [--session-mode inherit|thread|per_message|chat] [--force-replace] [--patch-json '{...}']
workmate team unbind <teamId> <chatId>
workmate team adopt-group <botId> <chatId> [--name "..."]
workmate team preview <teamId> <chatId> [--member <memberId|botId>]
```

### 3. 渠道认证（`auth`）与成员身份沙箱（`identity`）

```bash
workmate auth status [--refresh]
workmate auth open-platform login [--wait] [--qr-out ./.workmate/tmp/open-qr.png]
workmate auth open-platform logout | apps
workmate auth user login <botId> [--wait] [--qr-out ./.workmate/tmp/user-qr.png]
workmate auth user revoke <botId>
workmate auth job <jobId> [--wait] [--qr-out <path.png>]

workmate identity status | enable | disable | me | config
workmate identity tool list | upsert --name <cmd> --mode <isolated-home|profile-env|token-exchange|lark-cli|git|gh|plugin> | remove <cmd>
workmate identity member list | upsert --union-id <unionId> | reset <unionId|slug> [--tool <cmd>]
workmate identity auth <begin|complete|verify|grant> --member <unionId|slug> [--tool <cmd>|--all]
workmate identity audit [--member <unionId>] [--tool <cmd>] [--limit <n>]
```

### 4. 运行时与自定义 Profile（`runtime`）

```bash
workmate runtime list
workmate runtime models [--runtime <id>] [--profile <id>] [--refresh]
workmate runtime concurrency set --runtime <id> [--profile <id>] --max <0-32|default>
workmate runtime profile list [--runtime <id>]
workmate runtime profile create --runtime <id> --name "..." [--env KEY=VAL] [--patch-json '{...}']
workmate runtime profile update <runtimeId> <profileId> [--name "..."] [--patch-json '{...}']
workmate runtime profile probe <runtimeId> [profileId]
workmate runtime profile delete <runtimeId> <profileId>
```

### 5. 会话、模板与 Prompt 生成（`session` / `template` / `prompt`）

```bash
# session list 默认省略 dream/triage 内部记录（加 --include-internal 显示），同时提供 sessions 别名与 --compact
workmate session list [--bot <botId>] [--include-internal] [--compact]
workmate session preview <sessionId> [--max-events <n>]
workmate session unbind <routeKey>
workmate session sweep
workmate session collab list [--team <teamId>] [--chat <chatId>] [--bot <botId>] [--status active|all] [--window 24h|7d|30d|90d] [--q <text>] [--limit <n>]
workmate session collab show <taskKey>
workmate session dream list [--bot <botId>] | delete <sessionId>
workmate session triage list [--bot <botId>] | delete <sessionId> | clear [--bot <botId>]

workmate template list | reset
workmate prompt generate --kind role|listener --desc "<需求描述>" [--bot <botId>] [--chat <chatId>]
```

### 6. 宿主机目录浏览（`fs`）与观测运维（`ops`）

```bash
workmate fs ls [path]
workmate fs mkdir --parent <dir> --name <name>

workmate ops cockpit | diagnostics | checkpoint
workmate ops events [--limit <n>] [--trace <traceId>]
workmate ops observability [--window 24h|7d|30d|90d] [--bot <id>] [--chat <id>] [--refresh-storage] [--compact]
workmate ops peer-collab [--window 24h|7d|30d|90d] [--bot <id>] [--chat <id>] [--limit <n>]
workmate ops clear-split-brain <botId>
workmate ops viewer rotate-secret
workmate ops console-login [--bot <botId>] [--name <标签>]   # 仅宿主机终端可用
```

---

## 三、宿主机服务启停、数据库与插件热更

```bash
# 服务托管与数据迁移
workmate start [--port 3980] [--host auto|127.0.0.1|<IP>] [-d|--daemon]
workmate stop | restart | status | logs [--tail 80] | open
workmate migrate [--from ~/.dsh] [--to ~/.workmate] [--dry-run] [--force] [--no-sessions] [--disable-bots] [--json]

# 数据库、自检、入站排空与免重启热更新
workmate db status | backup | verify | compact
workmate doctor
workmate lifecycle status | drain [--wait] [--timeout 120] [--reason "..."] | resume-intake
workmate plugin status [--check] | check [--force] | update [workmate|all] [--version <vX.Y.Z>] [--detached] [--no-wait] | force-drain
```
