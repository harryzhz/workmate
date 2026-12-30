/**
 * Single Source of Truth (SSOT) for WorkMate helper CLI flag allowlists,
 * typo/alias suggestions, and offline subcommand `--help` documentation.
 */

export const CLI_GLOBAL_FLAGS = Object.freeze([
  'help',
  'h',
  'json',
  'session',
  'data-dir',
  'operator-token',
])

const COMMON_FLAG_CORRECTIONS = Object.freeze({
  'chat-id': '--chat',
  chatId: '--chat',
  'bot-id': '--bot',
  botId: '--bot',
  'user-id': '--user',
  userId: '--user',
  'open-id': '--user 或 --mention',
  openId: '--user 或 --mention',
  'session-id': '--session',
  sessionId: '--session',
  'thread-id': '--thread',
  threadId: '--thread',
  'message-id': '位置参数 <messageId> 或 --reply-to',
  messageId: '位置参数 <messageId> 或 --reply-to',
  reply: '--reply-to',
  'reply-to-id': '--reply-to',
  'after-seconds': '--after',
  afterSeconds: '--after',
  'max-limit': '--limit',
  count: '--limit',
  top: '--limit',
  brief: '--compact',
  short: '--compact',
  summaryOnly: '--compact',
  'no-internal': '默认已省略内部会话（如需查看请传 --include-internal）',
  target: '--to 或 --chat',
  recipient: '--to 或 --user',
  'prompt-text': '--prompt',
})

const COMMAND_SPECIFIC_CORRECTIONS = Object.freeze({
  send: Object.freeze({
    text: '正文位置参数 或 --content-file <路径>',
    body: '正文位置参数 或 --content-file <路径>',
    content: '正文位置参数 或 --content-file <路径>',
    message: '正文位置参数 或 --content-file <路径>',
    msg: '正文位置参数 或 --content-file <路径>',
    card: '--card-file <路径> 或 --card-json <JSON>',
    to: '--chat <chatId> 或 --user <openId>',
  }),
  reminder: Object.freeze({
    delay: '--after <秒>',
    seconds: '--after <秒>',
    in: '--after <秒>',
    text: '--prompt <指令> 或 --prompt-file <路径>',
    message: '--prompt <指令> 或 --prompt-file <路径>',
    content: '--prompt <指令> 或 --prompt-file <路径>',
    time: '--at "<YYYY-MM-DD HH:mm>" 或 --after <秒>',
  }),
  schedule: Object.freeze({
    delay: '--after <秒>',
    interval: '--every <秒>',
    text: '--prompt <指令> 或 --prompt-file <路径>',
    message: '--prompt <指令> 或 --prompt-file <路径>',
    timezone: '--tz <时区>',
  }),
  peer: Object.freeze({
    peer: '--to <伙伴名|botId|openId>',
    agent: '--to <伙伴名|botId|openId>',
    text: '--summary "<结论>"（handoff）或 --question "<问题>"（ask）',
    message: '--summary "<结论>"（handoff）或 --question "<问题>"（ask）',
  }),
  memory: Object.freeze({
    text: '--content "<正文>" 或 --content-file <路径>',
    body: '--content "<正文>" 或 --content-file <路径>',
    keyword: '位置参数 "<关键词>" 或 --query "<关键词>"',
    search: '位置参数 "<关键词>" 或 --query "<关键词>"',
  }),
  history: Object.freeze({
    n: '--limit <n>',
    max: '--limit <n>',
  }),
  silence: Object.freeze({
    message: '--reason "<简要原因>"',
    text: '--reason "<简要原因>"',
  }),
})

/**
 * Declarative specification for every WorkMate helper CLI command.
 * Every flag read by any `packages/cli/bin/**\/*.mjs` command MUST appear in
 * `CLI_GLOBAL_FLAGS`, `spec.flags`, or the relevant `spec.subcommands[sub].flags`.
 */
export const CLI_COMMAND_SPECS = Object.freeze({
  context: {
    summary: '查看当前会话绑定的 botId、chatId、话题根消息与在线伙伴/群列表',
    help: `用法：workmate context [--session <id>]

说明：
  查询当前会话绑定的智能体（botId）、群聊/私聊（chatId）、话题根消息及本机在线伙伴与群列表。

选项：
  --session <id>   显式指定会话 ID（默认自动读取当前会话环境变量）
`,
    flags: [],
  },

  bots: {
    summary: '列出所有已接入的数字伙伴及其在线状态',
    help: `用法：workmate bots [--session <id>]

说明：
  列出当前 WorkMate 实例已接入的全部数字伙伴及连接状态。
`,
    flags: [],
  },

  chats: {
    summary: '列出已加入的飞书群聊',
    help: `用法：workmate chats [--bot <botId>] [--session <id>]

选项：
  --bot <botId>    仅查看指定数字伙伴加入的群聊
`,
    flags: ['bot'],
  },

  members: {
    summary: '查询当前群（或指定群）成员与应用列表及 OpenID',
    help: `用法：workmate members [--bot <botId>] [--chat <chatId>] [--query <姓名或邮箱>]

选项：
  --bot <botId>          指定数字伙伴（默认当前会话伙伴）
  --chat <chatId>        指定群聊 ID（默认当前会话群聊）
  --query <关键词>        按姓名/邮箱/openId 关键词过滤（推荐，避免大群全量输出）
`,
    flags: ['bot', 'chat', 'query'],
  },

  users: {
    summary: '按当前数字伙伴应用视角搜索人员 OpenID',
    help: `用法：workmate users search <姓名或邮箱> [--bot <botId>]

选项：
  --bot <botId>    指定数字伙伴（不同飞书应用的 open_id 相互隔离）
`,
    flags: ['bot'],
    subcommands: {
      search: {
        flags: ['bot'],
        help: `用法：workmate users search "<姓名或邮箱>" [--bot <botId>]

说明：
  在当前（或指定）数字伙伴的飞书应用视角下搜索企业目录与已入群成员。
`,
      },
    },
  },

  send: {
    summary: '发送图文卡片、本地图片/文件附件、原始卡片 JSON 或跨群通知',
    help: `用法：workmate send [正文] [选项]

常用示例：
  workmate send --image ./.workmate/tmp/chart.png "核心指标见图"
  workmate send --file ./.workmate/tmp/report.pdf "完整报告见附件"
  workmate send --top-level --title "巡检通知" --content-file ./.workmate/tmp/summary.md
  workmate send --card-file ./.workmate/tmp/card.json

选项：
  --bot <botId>             指定发送智能体（默认当前会话绑定的智能体）
  --chat <chatId>           指定目标群聊 oc_xxx（默认当前会话所在群聊）
  --user <openId>           发送私聊消息给指定用户 ou_xxx
  --reply-to <messageId>    引用回复指定消息 om_xxx
  --thread                  以话题形式回复（配合 --reply-to 或当前话题）
  --top-level               强制在群顶层发送（不挂入当前话题）
  --title <标题>             卡片标题
  --text-only               以纯文本或纯图片发送（不使用消息卡片）
  --content-file <路径>      从 UTF-8 文件读取正文（也支持 stdin 管道）
  --card-file <路径>         直接发送飞书 Schema 2.0 卡片 JSON 文件
  --card-json <JSON>        直接发送飞书 Schema 2.0 卡片 JSON 字符串
  --image <路径>             上传并附带本地图片（可重复，正文中可用 ![说明](img:0)）
  --image-mode <模式>        图片宽度模式：fit_horizontal | medium | small | tiny
  --file <路径>              上传并发送本地文件附件（可重复）
  --mention <openId[:姓名]>  消息开头 @ 指定成员（可重复）
`,
    flags: [
      'bot',
      'chat',
      'user',
      'reply-to',
      'thread',
      'top-level',
      'title',
      'text-only',
      'content-file',
      'card-file',
      'card-json',
      'image',
      'image-mode',
      'file',
      'mention',
    ],
  },

  silence: {
    summary: '标记当前旁听/提醒/定时轮次整轮静默跳过（不向飞书发送回复）',
    help: `用法：workmate silence [--reason "<简要原因>"] [--force] [--session <id>]

说明：
  仅在旁听监听、活跃话题免 @ 续聊、提醒或定时巡检判断整轮无需打扰时调用。
  若同轮前面存在尚未发往飞书的待送达正文，未传 --force 将拒绝静默并以退出码 1 返回。

选项：
  --reason <原因>   记录静默跳过原因（也可作为位置参数传入）
  --force           强制丢弃同轮尚未发往飞书的正文并静默
  --session <id>    指定会话 ID
`,
    flags: ['reason', 'force'],
  },

  history: {
    summary: '读取当前话题或群聊的历史消息（自动回填本机 Schema 2.0 卡片正文）',
    help: `用法：workmate history [--bot <botId>] [--chat <chatId>] [--thread <id|none>] [--limit <n>] [--compact]

选项：
  --bot <botId>              指定数字伙伴（默认当前会话伙伴）
  --chat <chatId>            指定群聊 ID（默认当前会话群聊）
  --thread <rootOrThread|none> 读取指定话题；传 none 读取整群主消息流
  --limit <n>                返回条数（1..100，默认 30）
  --compact                  输出紧凑单行摘要，节省上下文 Token
`,
    flags: ['bot', 'chat', 'thread', 'limit', 'compact'],
  },

  message: {
    summary: '读取单条飞书消息全文并自动下载图片/文件附件',
    help: `用法：workmate message <messageId> [--bot <botId>] [--download-dir <目录>] [--no-download] [--raw]

选项：
  --bot <botId>          指定数字伙伴（默认当前会话伙伴）
  --download-dir <目录>   自定义附件保存目录（默认 <cwd>/.workmate/attachments/<messageId>/）
  --no-download          仅读取文本元数据，不下载图片/文件附件
  --raw                  在响应中包含飞书原始消息 body JSON
`,
    flags: ['bot', 'download-dir', 'no-download', 'raw'],
  },

  peer: {
    summary: '同群多智能体协作（查看伙伴、公开交棒、同机静默快问、状态与单点停止）',
    help: `用法：workmate peer <list|status|handoff|ask|stop> [选项]

子命令：
  list     查看本群已授权协作伙伴与路由模式（local / feishu）
  status   查看本群活跃协作伙伴与在途 peer ask（别名 active）
  handoff  回合末公开交棒给白名单伙伴（长任务/改代码/多步复核必用）
  ask      同机后台静默快问（仅限 1-2 分钟内单点口径确认，默认超时 120s、上限 600s）
  stop     精准停止单个协作伙伴或指定 peer ask（别名 cancel）

运行 \`workmate peer <子命令> --help\` 查看子命令完整参数。
`,
    flags: ['bot', 'chat'],
    subcommands: {
      list: {
        flags: ['bot', 'chat'],
        help: `用法：workmate peer list [--bot <botId>] [--chat <chatId>]

说明：
  列出当前群聊中已开启多智能体协作的白名单伙伴及各自路由模式（local / feishu）。
`,
      },
      status: {
        flags: ['bot', 'chat'],
        help: `用法：workmate peer status [--bot <botId>] [--chat <chatId>]

说明：
  查看当前群聊正在执行或排队中的协作伙伴回合及在途 peer ask 任务。
`,
      },
      active: {
        flags: ['bot', 'chat'],
        help: `用法：workmate peer status [--bot <botId>] [--chat <chatId>]`,
      },
      handoff: {
        flags: [
          'to',
          'summary',
          'summary-file',
          'doc',
          'pr',
          'branch',
          'issue',
          'ref',
          'context-file',
          'file',
          'immediate',
          'bot',
          'chat',
        ],
        help: `用法：workmate peer handoff --to <伙伴名|botId|openId> --summary "<核心结论>" [选项]

选项：
  --to <目标>                  白名单伙伴名称、botId 或 openId（必填）
  --summary <文本>             交棒核心结论与诉求（或用 --summary-file <路径>）
  --summary-file <路径>        从 UTF-8 文件读取交棒摘要
  --pr <URL>                   附带 PR 链接（可重复）
  --doc <URL>                  附带文档链接（可重复）
  --branch <分支名>            附带分支名（可重复）
  --issue <工单>               附带 Issue/工单链接（可重复）
  --ref <URL>                  附带其他参考链接（可重复）
  --context-file <[标签::]路径> 附带同机共享本地调研/规格文件（可重复，仅同机回合末可用）
  --file <路径>                同机共享文件路径简写（可重复）
  --immediate                  立即投递（默认回合末主回复发出后投递）
  --bot <botId> / --chat <id>  覆盖默认会话上下文
`,
      },
      ask: {
        flags: [
          'to',
          'question',
          'question-file',
          'context',
          'context-file',
          'doc',
          'pr',
          'branch',
          'issue',
          'ref',
          'timeout',
          'deep',
          'bot',
          'chat',
        ],
        help: `用法：workmate peer ask --to <同机伙伴名|botId|openId> --question "<问题>" [选项]

说明：
  仅限同机（mode="local"）白名单伙伴的 1–2 分钟内单点口径确认/轻量只读查核；
  多步复核、改代码或长耗时排查必须直接使用 \`workmate peer handoff\`。

选项：
  --to <目标>              同机白名单伙伴名称、botId 或 openId（必填）
  --question <问题>        咨询问题（或用 --question-file <路径>）
  --question-file <路径>   从 UTF-8 文件读取咨询问题
  --context <文本>         补充上下文
  --context-file <路径>    附带同机共享文件引用（可重复）
  --doc/--pr/--branch/--issue/--ref  附带结构化参考引用（可重复）
  --timeout <秒>           等待超时秒数（默认 120，上限 600）
  --bot <botId> / --chat <id>        覆盖默认会话上下文
`,
      },
      stop: {
        flags: ['to', 'ask-id', 'askId', 'scope', 'bot', 'chat', 'thread', 'root'],
        help: `用法：workmate peer stop (--to <同机伙伴> | --ask-id <askId>) [--scope ask|turn|all]

选项：
  --to <目标>           要停止的同机伙伴名称、botId 或 openId
  --ask-id <askId>      精准取消单条在途 peer ask
  --scope <范围>        停止范围：ask | turn | all（默认 all）
  --thread <threadId>   指定话题 ID
  --root <messageId>    指定话题根消息 ID
  --bot <botId> / --chat <id>  覆盖默认会话上下文
`,
      },
      cancel: {
        flags: ['to', 'ask-id', 'askId', 'scope', 'bot', 'chat', 'thread', 'root'],
        help: `用法：workmate peer stop (--to <同机伙伴> | --ask-id <askId>) [--scope ask|turn|all]`,
      },
    },
  },

  memory: {
    summary: '跨运行时团队长期记忆管理（查询、写入、纠偏替代、核验、归档与删除）',
    help: `用法：workmate memory <list|search|get|facets|upsert|update|supersede|verify|forget|delete> [选项]

子命令：
  list       列出记忆（支持 --scope/--type/--status/--limit/--compact）
  search     全文检索记忆（支持 --compact）
  get        按 ID 查看单条或批量记忆全文
  facets     查看各分类与作用域统计
  upsert     新建或合并记忆（feedback/user/project/reference）
  update     局部更新标题、正文、标签或置顶状态
  supersede  双时态纠偏替代（支持多 ID 合并至新记忆或 --into <targetId>）
  verify     批量刷新经核验仍准确的记忆时间戳
  forget     归档软失效记忆（别名 archive）
  delete     软删除或硬删除记忆（--hard 需管理员审批）

运行 \`workmate memory <子命令> --help\` 查看详细选项。
`,
    flags: ['bot'],
    subcommands: {
      list: {
        flags: ['bot', 'scope', 'scope-id', 'type', 'status', 'limit', 'query', 'q', 'compact'],
        help: `用法：workmate memory list [--bot <botId>] [--scope bot|chat|workspace] [--scope-id <id>] [--type feedback|user|project|reference] [--status active|superseded|archived|all] [--limit <n>] [--compact]`,
      },
      search: {
        flags: ['bot', 'scope', 'scope-id', 'type', 'status', 'limit', 'query', 'q', 'compact'],
        help: `用法：workmate memory search "<关键词>" [--bot <botId>] [--scope ...] [--type ...] [--limit <n>] [--compact]`,
      },
      get: {
        flags: ['bot'],
        help: `用法：workmate memory get <memoryId> [<memoryId2> ...] [--bot <botId>]`,
      },
      facets: {
        flags: ['bot'],
        help: `用法：workmate memory facets [--bot <botId>]`,
      },
      upsert: {
        flags: [
          'bot',
          'scope',
          'scope-id',
          'type',
          'title',
          'content',
          'content-file',
          'tags',
          'confidence',
          'supersedes',
          'reason',
          'pin',
        ],
        help: `用法：workmate memory upsert --type <feedback|user|project|reference> --title "<标题>" (--content "<正文>" | --content-file <路径>) [--scope bot|chat|workspace] [--scope-id <id>] [--tags "a,b"] [--confidence high|medium|low] [--pin] [--supersedes <oldId> --reason "<原因>"]`,
      },
      update: {
        flags: [
          'bot',
          'scope',
          'scope-id',
          'type',
          'title',
          'content',
          'content-file',
          'tags',
          'confidence',
          'status',
          'pin',
          'unpin',
        ],
        help: `用法：workmate memory update <memoryId> [--title "..."] [--content "..." | --content-file <路径>] [--tags "a,b"] [--scope ...] [--type ...] [--pin|--unpin]`,
      },
      supersede: {
        flags: [
          'bot',
          'scope',
          'scope-id',
          'type',
          'title',
          'content',
          'content-file',
          'tags',
          'confidence',
          'reason',
          'into',
          'pin',
        ],
        help: `用法：workmate memory supersede <oldId1> [<oldId2> ...] --reason "<替代原因>" (--into <targetId> | --type <类型> --title "<新标题>" (--content "<新正文>" | --content-file <路径>))`,
      },
      verify: {
        flags: ['bot'],
        help: `用法：workmate memory verify <memoryId1> [<memoryId2> ...] [--bot <botId>]`,
      },
      forget: {
        flags: ['bot', 'reason'],
        help: `用法：workmate memory forget <memoryId> [--reason "<原因>"] [--bot <botId>]`,
      },
      archive: {
        flags: ['bot', 'reason'],
        help: `用法：workmate memory forget <memoryId> [--reason "<原因>"] [--bot <botId>]`,
      },
      delete: {
        flags: ['bot', 'reason', 'hard'],
        help: `用法：workmate memory delete <memoryId> [--hard] [--reason "<原因>"] [--bot <botId>]`,
      },
    },
  },

  reminder: {
    summary: '一次性主动跟进提醒（单次触发自动归档，支持群聊 @ 负责人与改期）',
    help: `用法：workmate reminder <list|create|update|approve|cancel|run|delete> [选项]

子命令：
  list     列出待触发或已归档提醒（支持 --status active|archived|all 与 --compact）
  create   创建一次性跟进提醒（--at 或 --after 二选一；群聊必填 --mention）
  update   改期或修改提醒内容（支持 --at 或 --after <秒>；已归档提醒改期将自动重启）
  approve  管理员审批待确认的提醒
  cancel   提前闭环并取消提醒
  run      立即触发一次提醒检查
  delete   删除提醒记录

运行 \`workmate reminder <子命令> --help\` 查看完整选项。
`,
    flags: [],
    subcommands: {
      list: {
        flags: ['status', 'compact'],
        help: `用法：workmate reminder list [--status active|archived|all] [--compact]`,
      },
      create: {
        flags: [
          'title',
          'prompt',
          'prompt-file',
          'at',
          'after',
          'mention',
          'cc',
          'kind',
          'urgency',
          'reason',
          'bot',
          'chat',
          'user',
          'reply-to',
          'mode',
          'cwd',
          'worktree',
          'branch',
          'pr',
        ],
        help: `用法：workmate reminder create --title "<标题>" (--at "<YYYY-MM-DD HH:mm>" | --after <秒>) (--prompt "<指令>" | --prompt-file <路径>) [选项]

选项：
  --title <标题>            提醒事项标题（必填）
  --at "<YYYY-MM-DD HH:mm>" 指定精确触发时间（与 --after 二选一）
  --after <秒>              相对当前时间多少秒后触发（与 --at 二选一）
  --prompt <指令>           到期执行指令（或 --prompt-file <路径>）
  --mention <openId:姓名>   主负责人（群聊必填，可重复）
  --cc <openId:姓名>        抄送关注人（可重复）
  --kind <类型>             提醒类型，如 delegation / followup
  --urgency <级别>          normal（默认，遵循夜间免打扰）| high（P0 穿透夜间免打扰）
  --reason <说明>           创建原因说明
  --worktree <路径> --branch <分支> [--pr <URL>]  绑定隔离工作树元数据
  --bot/--chat/--user/--reply-to/--mode/--cwd     覆盖默认投递路由与目录
`,
      },
      update: {
        flags: ['title', 'at', 'after', 'prompt', 'prompt-file', 'reason', 'mention', 'cc'],
        help: `用法：workmate reminder update <reminderId> [--at "<YYYY-MM-DD HH:mm>" | --after <秒>] [--title "..."] [--prompt "..." | --prompt-file <路径>] [--reason "..."] [--mention <openId:姓名>] [--cc <openId:姓名>]

说明：
  --at 与 --after 不可同时指定；对已归档（archived）提醒重新指定 --at 或 --after 会自动恢复为 scheduled。
`,
      },
      approve: {
        flags: [],
        help: `用法：workmate reminder approve <reminderId>`,
      },
      cancel: {
        flags: [],
        help: `用法：workmate reminder cancel <reminderId>`,
      },
      run: {
        flags: [],
        help: `用法：workmate reminder run <reminderId>`,
      },
      delete: {
        flags: [],
        help: `用法：workmate reminder delete <reminderId>`,
      },
    },
  },

  schedule: {
    summary: '周期性定时自动化任务管理（列表、创建、更新、绑定群聊、运行与清理）',
    help: `用法：workmate schedule <list|create|update|delete|bind|unbind|run|history|clear-ended> [选项]

子命令：
  list         列出所有定时任务及飞书绑定
  create       创建周期性或延时定时任务
  update       修改定时规则、标题、指令或暂停/恢复（--pause / --resume）
  delete       删除定时任务
  bind         将定时任务绑定到指定数字伙伴与群聊
  unbind       解绑飞书投递目标
  run          立即手动执行一次定时任务
  history      查看任务历史执行记录
  clear-ended  清理已结束的定时任务（支持 --bot <botId> 仅清理指定伙伴的任务）

运行 \`workmate schedule <子命令> --help\` 查看完整选项。
`,
    flags: ['admin'],
    subcommands: {
      list: {
        flags: ['admin'],
        help: `用法：workmate schedule list`,
      },
      create: {
        flags: [
          'title',
          'prompt',
          'prompt-file',
          'cron',
          'daily',
          'weekly',
          'every',
          'after',
          'tz',
          'once',
          'cwd',
          'preset',
          'bot',
          'chat',
          'mode',
          'notify',
          'intermediate',
          'skip-non-workdays',
          'run-as',
          'admin',
        ],
        help: `用法：workmate schedule create --title "<标题>" (--daily <HH:MM> | --weekly "<1..7>@<HH:MM>" | --cron "<表达式>" | --every <秒> | --after <秒>) (--prompt "<指令>" | --prompt-file <路径>) [选项]

选项：
  --tz <时区>            默认 Asia/Shanghai
  --skip-non-workdays    自动跳过中国法定节假日与周末
  --bot/--chat           指定投递数字伙伴与群聊
  --mode chat|thread     投递方式
  --notify non_empty|always|error_only  通知条件
  --cwd/--preset/--once/--run-as/--intermediate
`,
      },
      update: {
        flags: [
          'title',
          'prompt',
          'prompt-file',
          'cron',
          'daily',
          'weekly',
          'every',
          'after',
          'tz',
          'cwd',
          'preset',
          'pause',
          'resume',
          'admin',
        ],
        help: `用法：workmate schedule update <scheduleId> [--title "..."] [--prompt "..." | --prompt-file <路径>] [--daily|--weekly|--cron|--every|--after ...] [--tz <时区>] [--cwd <目录>] [--preset <id>] [--pause | --resume]`,
      },
      delete: {
        flags: ['admin'],
        help: `用法：workmate schedule delete <scheduleId> [--admin]`,
      },
      bind: {
        flags: ['bot', 'chat', 'mode', 'notify', 'intermediate', 'skip-non-workdays', 'run-as', 'admin'],
        help: `用法：workmate schedule bind <scheduleId> --bot <botId> --chat <chatId> [--mode chat|thread] [--notify non_empty|always|error_only] [--skip-non-workdays] [--run-as <unionId|slug|auto>]`,
      },
      unbind: {
        flags: ['admin'],
        help: `用法：workmate schedule unbind <scheduleId>`,
      },
      run: {
        flags: ['admin'],
        help: `用法：workmate schedule run <scheduleId>`,
      },
      history: {
        flags: ['limit', 'before', 'admin'],
        help: `用法：workmate schedule history <scheduleId> [--limit <n>] [--before <cursor>]`,
      },
      'clear-ended': {
        flags: ['bot', 'admin'],
        help: `用法：workmate schedule clear-ended [--bot <botId>]

选项：
  --bot <botId>   仅清理明确归属于指定数字伙伴的已结束任务（不误清其他伙伴的任务）
`,
      },
    },
  },

  approval: {
    summary: '高危操作飞书交互审批卡片（发起审批请求、查看待审批、宿主机裁决）',
    help: `用法：workmate approval <request|list|decide> [选项]

子命令：
  request  向当前飞书会话发送高危操作审批卡片并阻塞等待（通过返回 0，拒绝/超时返回 2）
  list     查看挂起中与最近的审批记录
  decide   审批指定审批单（仅宿主机终端/Web 控制台可用，会话内 LLM 严禁代批）

选项：
  --tool <工具名>     （request 必填）高危工具/操作名称
  --reason <说明>     （request）操作原因说明
  --timeout <秒>      （request）等待超时秒数
  --id / --decision   （decide）审批单 ID 与决策（allow_once | allow_session | reject）
`,
    flags: ['tool', 'reason', 'timeout', 'id', 'decision'],
    subcommands: {
      list: { flags: [], help: `用法：workmate approval list` },
      request: {
        flags: ['tool', 'reason', 'timeout'],
        help: `用法：workmate approval request --tool <名称> [--reason "<说明>"] [--timeout <秒>] [--session <id>]`,
      },
      decide: {
        flags: ['id', 'decision'],
        help: `用法：workmate approval decide <approvalId> <allow_once|allow_session|reject>
（注：会话内 LLM 禁止代批任何审批单，仅宿主机终端或 Web 控制台可执行）`,
      },
    },
  },

  ask: {
    summary: '向飞书会话发送结构化交互提问卡片（支持多题、单选/多选、必填与自定义新选项）',
    help: `用法：
  workmate ask --question "<问题>" [--option "<选项>[::说明]"] [--header "<标题>"] [--detail "<补充说明>"] [--multi-select] [--required] [--timeout <秒>]
  workmate ask --questions-json '<JSON>' | --questions-file <路径|-> [--timeout <秒>]
  workmate ask list
  workmate ask answer <questionId> (--skip | --answers-json '<JSON>' | --answers-file <路径>)

选项：
  --question <文本>          单个问题内容
  --option <选项[::说明]>     候选项（可重复，支持 "::" 分隔补充说明）
  --header <标题>            问题分组标题
  --detail <说明>            问题补充说明
  --multi-select             允许多选
  --required                 标记为必选/必填项
  --questions-json <JSON>    多问题 JSON 数组
  --questions-file <路径|->  从 JSON 文件或标准输入（传 "-" 配合 <<'EOF'）读取多问题配置
  --timeout <秒>             普通提问默认等待 3600 秒，范围 5 至 43200 秒
                             超时返回 pending（退出码 3），原卡仍可回答。审批和方案确认不适用。
  --id / --skip / --answers-json / --answers-file  用于 answer 子命令
`,
    flags: [
      'id',
      'skip',
      'answers-file',
      'answers-json',
      'questions-file',
      'questions-json',
      'question',
      'option',
      'header',
      'detail',
      'multi-select',
      'required',
      'timeout',
    ],
    subcommands: {
      list: { flags: [], help: `用法：workmate ask list` },
      answer: {
        flags: ['id', 'skip', 'answers-file', 'answers-json'],
        help: `用法：workmate ask answer <questionId> (--skip | --answers-json '<JSON>' | --answers-file <路径>)`,
      },
    },
  },

  worktree: {
    summary: '在目标仓库 <workingDir>/.worktrees/<slug> 创建或列出隔离 Git Worktree',
    help: `用法：
  workmate worktree list [--cwd <仓库目录>]
  workmate worktree create <slug> [--prefix agent/] [--base HEAD] [--cwd <仓库目录>]

选项：
  --cwd <目录>      目标 Git 仓库目录（默认当前工作目录）
  --prefix <前缀>   分支名前缀（默认 agent/）
  --base <引用>     基准 commit/分支（默认 HEAD）
`,
    flags: ['cwd', 'prefix', 'base'],
    subcommands: {
      list: { flags: ['cwd'], help: `用法：workmate worktree list [--cwd <仓库目录>]` },
      create: {
        flags: ['cwd', 'prefix', 'base'],
        help: `用法：workmate worktree create <slug> [--prefix agent/] [--base HEAD] [--cwd <仓库目录>]`,
      },
    },
  },

  apps: {
    summary: '离线预检 WorkMate Apps 源码',
    help: `用法：workmate apps check < app.html
从标准输入读取单个 UTF-8 HTML 片段，最多 48 KiB。不要包含正文或 Markdown 围栏。
仅在本地检查格式、隐私、安全和交互线索，不执行脚本、写文件、发布或回显输入。
通过时返回 repairs（发布前可自动纠正的项目）。失败时返回 reason 和修正建议，退出码为 1。
通过预检仍需在浏览器确认首屏和操作。`,
    subcommands: { check: { flags: [] } },
  },

  workday: {
    summary: '确定性中国工作日与法定节假日核对（含调休补班）',
    help: `用法：workmate workday [YYYY-MM-DD] [--date YYYY-MM-DD] [--next]

选项：
  --date <YYYY-MM-DD>  指定查询日期（也可直接作为位置参数）
  --next               若当日为非工作日则附带下一工作日 targetWorkday
`,
    flags: ['date', 'next'],
  },

  db: {
    summary: 'SQLite 主库状态查询、迁移、校验、备份、导出、回滚与压缩',
    help: `用法：workmate db <status|migrate|verify|backup|export|rollback|compact> [选项]

选项：
  --data-dir <目录>   指定 WorkMate 数据目录
  --from <路径>       迁移/回滚源路径
  --against <路径>    校验对照路径
  --out <路径>        备份或导出输出路径
  --dry-run           仅预演不落盘
  --force             强制执行
  --redact            导出时脱敏敏感字段
  --to-json           回滚导出为 JSON
`,
    flags: ['force', 'dry-run', 'from', 'against', 'out', 'redact', 'to-json'],
  },

  doctor: {
    summary: '离线 + 在线运行健康自检与诊断',
    help: `用法：workmate doctor [--data-dir <目录>] [--json]

选项：
  --data-dir <目录>   指定 WorkMate 数据目录
  --json              输出结构化 JSON（默认即为 JSON）
`,
    flags: ['json'],
  },

  lifecycle: {
    summary: '服务入站生命周期与优雅排空控制（status / drain / resume-intake）',
    help: `用法：workmate lifecycle <status|drain|resume-intake> [选项]

选项：
  --wait            （drain）阻塞等待所有在途任务排空完成
  --timeout <秒>    （drain）排空等待超时秒数
  --reason <说明>   （drain）记录排空原因
`,
    flags: ['timeout', 'wait', 'reason'],
    subcommands: {
      status: { flags: [], help: `用法：workmate lifecycle status` },
      drain: {
        flags: ['timeout', 'wait', 'reason'],
        help: `用法：workmate lifecycle drain [--wait] [--timeout <秒>] [--reason "<原因>"]`,
      },
      'resume-intake': { flags: [], help: `用法：workmate lifecycle resume-intake` },
    },
  },

  plugin: {
    summary: 'WorkMate 插件版本检查与免重启热更新',
    help: `用法：workmate plugin <status|check|update|force-drain> [选项]

选项：
  --check                  （status）顺带联网检查 GitHub 最新 Release
  --force                  强制刷新检查或更新
  --version <vX.Y.Z>       指定更新到特定版本
  --target <workmate|all>  更新目标
  --detached               脱离当前进程组异步更新（活跃会话内更新必传）
  --no-wait                不等待更新完成即返回
  --delay <秒>             后台延迟执行秒数
  --timeout <秒>           等待排空或更新超时秒数
  --allow-migrate-local    允许本地开发挂载迁移至 Release 安装
  --allow-restart-required 允许触发需重启宿主的更新
  --allow-in-session       允许在会话内执行
  --notify-bot <botId> / --notify-chat <chatId>  完成后飞书通知目标
  --operation-id <id>      指定更新操作 ID（force-drain）
`,
    flags: [
      'delay',
      'version',
      'timeout',
      'force',
      'allow-migrate-local',
      'allow-restart-required',
      'allow-in-session',
      'notify-bot',
      'notify-chat',
      'check',
      'target',
      'detached',
      'no-wait',
      'operation-id',
      'operation',
    ],
  },

  // ── Domain commands (existing dedicated help handlers + flag allowlists) ──

  session: {
    summary: '活跃会话、预览、协作任务、Dreaming 与分流记录管理',
    flags: ['bot', 'include-internal', 'compact', 'max-events', 'team', 'chat', 'status', 'window', 'q', 'limit'],
    subcommands: {
      list: {
        flags: ['bot', 'include-internal', 'compact'],
        help: `用法：workmate session list [--bot <botId>] [--include-internal] [--compact]

选项：
  --bot <botId>       按数字伙伴过滤
  --include-internal  包含内部 dreamSessions 与 triageSessions（默认省略以精简输出）
  --compact           单行紧凑摘要格式（sessionId | botId | chatName | trigger | lastActivity | routeKey）
`,
      },
      preview: {
        flags: ['max-events'],
        help: `用法：workmate session preview <sessionId> [--max-events <n>]`,
      },
      collab: {
        flags: ['team', 'chat', 'bot', 'status', 'window', 'q', 'limit'],
        help: `用法：
  workmate session collab list [--team <id>] [--chat <id>] [--bot <id>] [--status active|all] [--window 24h|7d|30d|90d] [--q <关键词>] [--limit <n>]
  workmate session collab show <taskKey>
`,
      },
      unbind: { flags: [], help: `用法：workmate session unbind <routeKey>` },
      sweep: { flags: [], help: `用法：workmate session sweep` },
      dream: {
        flags: ['bot'],
        help: `用法：workmate session dream <list [--bot <botId>] | delete <sessionId>>`,
      },
      triage: {
        flags: ['bot'],
        help: `用法：workmate session triage <list [--bot <botId>] | delete <sessionId> | clear [--bot <botId>]>`,
      },
    },
  },

  bot: {
    summary: '数字伙伴全生命周期与配置管理',
    flags: [
      'bot',
      'id',
      'dry-run',
      'patch-json',
      'patch-file',
      'app-id',
      'secret',
      'secret-env',
      'secret-stdin',
      'name',
      'desc',
      'cwd',
      'workspace',
      'enable',
      'disable',
      'runtime',
      'profile',
      'model',
      'effort',
      'mode',
      'wait',
      'qr-out',
      'timeout',
      'sync-events',
      'no-sync-events',
      'file',
      'image',
      'callbacks-only',
      'cancel',
      'force',
      'no-force',
      'rule-reflection',
      'no-rule-reflection',
      'reply-mode',
      'session-mode',
      'trigger-mode',
      'auto-steer',
      'no-auto-steer',
      'group-access',
      'auto-enable-new-group',
      'no-auto-enable-new-group',
      'greeting',
      'no-greeting',
      'greeting-message',
      'greeting-message-file',
      'idle-close',
      'reaction',
      'card',
      'no-card',
      'cot',
      'no-cot',
      'cot-tool-result',
      'no-cot-tool-result',
      'intermediate',
      'no-intermediate',
      'session-link',
      'no-session-link',
      'guest-readonly',
      'no-guest-readonly',
      'footer-model',
      'no-footer-model',
      'footer-topic-title',
      'no-footer-topic-title',
      'topic-status-reaction',
      'no-topic-status-reaction',
      'topic-board',
      'no-topic-board',
      'topic-chat-tab',
      'no-topic-chat-tab',
      'signature',
      'p2p',
      'no-p2p',
      'p2p-session-mode',
      'allowed-users',
      'admin-users',
      'admin-cli',
      'no-admin-cli',
      'role-on',
      'role-off',
      'role-name',
      'role-prompt',
      'role-prompt-file',
      'role-preset',
      'triage-on',
      'triage-off',
      'triage-scope',
      'triage-provider',
      'triage-model',
      'triage-prompt',
      'triage-prompt-file',
      'dream-on',
      'dream-off',
      'dream-time',
      'dream-model',
      'dream-effort',
      'proactive-reminders',
      'no-proactive-reminders',
      'proactive-auto-code',
      'no-proactive-auto-code',
      'branch-prefix',
    ],
  },

  group: {
    summary: '群聊路由、监听规则与多智能体协作配置',
    flags: [
      'bot',
      'chat',
      'dry-run',
      'patch-json',
      'patch-file',
      'enable',
      'disable',
      'name',
      'desc',
      'cwd',
      'workspace',
      'runtime-mode',
      'runtime',
      'profile',
      'model',
      'effort',
      'reply-mode',
      'session-mode',
      'trigger-mode',
      'auto-steer-mode',
      'idle-close',
      'reaction',
      'reply-format',
      'cot-mode',
      'cot-tool-result-mode',
      'intermediate-mode',
      'session-link-mode',
      'guest-readonly-mode',
      'footer-model-mode',
      'footer-topic-title-mode',
      'topic-status-reaction-mode',
      'topic-board',
      'topic-board-mode',
      'topic-chat-tab',
      'topic-chat-tab-mode',
      'signature-mode',
      'signature',
      'triage-mode',
      'triage-scope',
      'triage-provider',
      'triage-model',
      'triage-prompt',
      'triage-prompt-file',
      'role-mode',
      'role-name',
      'role-prompt',
      'role-prompt-file',
      'role-preset',
      'listener-on',
      'listener-off',
      'listener-template',
      'listener-name',
      'listener-prompt',
      'listener-prompt-file',
      'listener-scope',
      'listener-mention-filter',
      'listener-sender-types',
      'listener-msg-types',
      'listener-reply-mode',
      'listener-session-mode',
      'listener-silent-empty',
      'no-listener-silent-empty',
      'listener-auto-close',
      'no-listener-auto-close',
      'listener-debounce',
      'listener-include-keywords',
      'listener-exclude-keywords',
      'collab-on',
      'collab-off',
      'auto-local-peers',
      'no-auto-local-peers',
      'collab-max-hops',
      'collab-wait-sec',
      'collab-peer',
      'collab-coordinator',
      'sync-local-peers',
      'no-sync-local-peers',
    ],
  },

  team: {
    summary: '持久化多智能体协作小队管理',
    flags: [
      'name',
      'desc',
      'cwd',
      'workspace',
      'shared-prompt',
      'shared-prompt-file',
      'coordinator',
      'max-hops',
      'wait-sec',
      'member',
      'enable',
      'disable',
      'reply-mode',
      'session-mode',
      'id',
      'patch-json',
      'patch-file',
      'dry-run',
      'team',
      'chat',
      'force-replace',
      'bot',
    ],
  },

  auth: {
    summary: '飞书开放平台与用户 OAuth 认证管理',
    flags: ['refresh', 'wait', 'qr-out', 'timeout', 'bot'],
  },

  identity: {
    summary: '成员身份沙箱工具、成员凭证与审计管理',
    flags: [
      'split-batch',
      'allow-service',
      'service-union-id',
      'enabled',
      'name',
      'mode',
      'disabled',
      'description',
      'isolate-home',
      'require-auth',
      'profile-env',
      'profile-prefix',
      'target-env',
      'exchange-source-tool',
      'exchange-command',
      'exchange-args',
      'exchange-json-path',
      'exchange-ttl',
      'env',
      'strip-env',
      'prepend-args',
      'auth-begin-args',
      'auth-complete-args',
      'auth-status-args',
      'credential-helper',
      'plugin',
      'plugin-args',
      'plugin-timeout',
      'plugin-config',
      'depends-on',
      'service-env',
      'tool',
      'union-id',
      'slug',
      'git-name',
      'git-email',
      'status',
      'member',
      'id',
      'dir',
      'remote',
      'all',
      'bot',
      'force',
      'token',
      'account',
      'outcome',
      'limit',
    ],
  },

  runtime: {
    summary: '外部运行时、模型目录、并发上限与 Profile 管理',
    flags: [
      'id',
      'name',
      'desc',
      'cli-profile',
      'config-file',
      'env',
      'remove-env',
      'args',
      'args-mode',
      'auth-method',
      'model',
      'effort',
      'expose-preset',
      'no-expose-preset',
      'runtime',
      'profile',
      'refresh',
      'max',
      'patch-json',
      'patch-file',
      'dry-run',
    ],
  },

  template: {
    summary: '旁听监听模板管理',
    flags: [],
  },

  prompt: {
    summary: 'AI 辅助生成角色与监听 Prompt',
    flags: [
      'kind',
      'desc',
      'runtime',
      'profile',
      'model',
      'effort',
      'provider',
      'patch-json',
      'patch-file',
      'bot',
      'chat',
    ],
  },

  fs: {
    summary: '宿主机工作目录浏览与新建',
    flags: ['path', 'parent', 'name'],
  },

  ops: {
    summary: '控制台驾驶舱、观测枢指标、事件流与运维工具',
    flags: ['trace', 'limit', 'window', 'bot', 'chat', 'sender', 'refresh-storage', 'name', 'compact'],
    subcommands: {
      observability: {
        flags: ['window', 'bot', 'chat', 'sender', 'refresh-storage', 'compact'],
        help: `用法：workmate ops observability [--window 24h|7d|30d|90d] [--bot <botId>] [--chat <chatId>] [--sender <openId>] [--refresh-storage] [--compact]`,
      },
    },
  },
})

function levenshteinDistance(a, b) {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  const prev = new Array(b.length + 1)
  const curr = new Array(b.length + 1)
  for (let j = 0; j <= b.length; j += 1) prev[j] = j
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = curr[j]
  }
  return prev[b.length]
}

function resolveAllowedFlagsForCommand(cmd, positionals) {
  const spec = CLI_COMMAND_SPECS[cmd]
  if (!spec) return null
  const allowed = new Set([...CLI_GLOBAL_FLAGS, ...(spec.flags || [])])
  const sub = positionals[1]
  if (spec.subcommands) {
    if (sub && spec.subcommands[sub]) {
      for (const f of spec.subcommands[sub].flags || []) {
        allowed.add(f)
      }
    } else if (!sub) {
      // Commands with default subcommand (e.g. `reminder` -> `list`, `memory` -> `list`)
      const defaultSub =
        spec.subcommands.list || spec.subcommands.status || spec.subcommands.ls
      if (defaultSub) {
        for (const f of defaultSub.flags || []) {
          allowed.add(f)
        }
      }
    }
  }
  return allowed
}

function suggestFlagCorrection(cmd, unknownFlag, allowedFlags) {
  const cmdMap = COMMAND_SPECIFIC_CORRECTIONS[cmd]
  if (cmdMap && cmdMap[unknownFlag]) {
    return cmdMap[unknownFlag]
  }
  if (COMMON_FLAG_CORRECTIONS[unknownFlag]) {
    const mapped = COMMON_FLAG_CORRECTIONS[unknownFlag]
    // Prefer exact hint if it references an allowed flag or a descriptive phrase
    if (!mapped.startsWith('--') || allowedFlags.has(mapped.slice(2))) {
      return mapped
    }
  }
  const normalized = unknownFlag.toLowerCase()
  let best = []
  let bestDist = 4
  for (const candidate of allowedFlags) {
    if (candidate === 'h') continue
    const dist = levenshteinDistance(normalized, candidate.toLowerCase())
    if (dist <= 3 && dist < bestDist) {
      bestDist = dist
      best = [`--${candidate}`]
    } else if (dist === bestDist && dist <= 3 && best.length < 3) {
      best.push(`--${candidate}`)
    }
  }
  return best.length > 0 ? best.join(' / ') : undefined
}

/**
 * Validates all parsed `--flag` keys against the declarative allowlist for `cmd`
 * (and `positionals[1]` subcommand when specified). Throws a clear error with
 * typo/alias suggestions on the first unknown flag so mispelled flags never
 * silently drop and misroute commands (e.g. `--chat-id` vs `--chat`).
 */
export function validateCommandFlags(cmd, positionals, flags) {
  if (!cmd || flags.help || flags.h || positionals[1] === 'help' || positionals[2] === 'help') {
    return
  }
  const allowed = resolveAllowedFlagsForCommand(cmd, positionals)
  if (!allowed) return

  const unknownKeys = Object.keys(flags).filter((key) => !allowed.has(key))
  if (unknownKeys.length === 0) return

  const badKey = unknownKeys[0]
  const sub =
    positionals[1] && CLI_COMMAND_SPECS[cmd]?.subcommands?.[positionals[1]]
      ? positionals[1]
      : undefined
  const cmdLabel = sub ? `${cmd} ${sub}` : cmd
  const suggestion = suggestFlagCorrection(cmd, badKey, allowed)
  const hint = suggestion ? `，你是不是想用 ${suggestion}？` : '。'
  throw new Error(
    `未知参数 "--${badKey}"（命令：workmate ${cmdLabel}）${hint}运行 \`workmate ${cmdLabel} --help\` 查看支持的选项。`,
  )
}

/**
 * Returns focused offline `--help` / `help` text for commands and subcommands
 * without requiring an active backend endpoint. Returns `undefined` when the
 * invocation is not a help request or should delegate to a domain handler's own help.
 */
export function resolveOfflineHelpText(cmd, positionals, flags) {
  if (!cmd) return undefined
  const spec = CLI_COMMAND_SPECS[cmd]
  if (!spec) return undefined

  const sub = positionals[1]
  const third = positionals[2]
  const wantsHelp = Boolean(flags.help || flags.h || sub === 'help' || third === 'help')
  if (!wantsHelp) return undefined

  // Support `workmate <cmd> help <sub>` as well as `workmate <cmd> <sub> --help` / `workmate <cmd> <sub> help`
  const targetSub = sub === 'help' ? third : sub
  if (targetSub && spec.subcommands && spec.subcommands[targetSub]?.help) {
    return `${spec.subcommands[targetSub].help.trimEnd()}\n`
  }

  if (spec.help) {
    return `${spec.help.trimEnd()}\n`
  }

  return undefined
}
