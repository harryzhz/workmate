<div align="center">
  <img src="./icon.svg" width="76" height="76" alt="WorkMate" />
  <h1>WorkMate</h1>
  <p><strong>24/7 驻场团队数字伙伴工作台<br/>零公网暴露 · 懂分寸不刷屏 · 会记事与夜间复盘 · 能主动委派跟进 · 多引擎一体编排</strong></p>
  <p>
    <a href="https://github.com/harryzhz/workmate/releases/latest"><img src="https://img.shields.io/github/v/release/harryzhz/workmate?style=flat-square&color=0ea5e9" alt="Latest Release" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/github/license/harryzhz/workmate?style=flat-square&color=10b981" alt="License: MIT" /></a>
    <a href="https://github.com/harryzhz/workmate/stargazers"><img src="https://img.shields.io/github/stars/harryzhz/workmate?style=flat-square&color=f59e0b" alt="GitHub Stars" /></a>
    <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-64748b?style=flat-square" alt="Platform" />
  </p>
  <p>
    <strong>简体中文</strong> · <a href="./README_EN.md">English</a>
  </p>
  <p>
    <a href="#产品亮点">产品亮点</a> ·
    <a href="#产品演示">产品演示</a> ·
    <a href="#一键安装3-分钟跑起来">3 分钟安装</a> ·
    <a href="#典型场景">典型场景</a> ·
    <a href="./docs/README.md">文档导航</a>
  </p>
</div>

> **WorkMate** 将 **Claude Code、Codex、Antigravity、TRAE CLI** 等本地 Coding Agent 统一组织为常驻团队的**数字伙伴**，提供**控制台、观测枢、自动化、记忆库**独立一级视图，并通过渠道适配器（首发飞书官方 WebSocket 长连接，零公网暴露）自然融入团队日常协作。
>
> 底层会话、插件与工作区内核基于 MIT 开源的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 构建（详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)），MIT 协议开源。

---

## 产品亮点

1. **零公网暴露，扫码 3 分钟跑起来**
   基于飞书官方 WebSocket 长连接，无需云服务器、公网域名或内网穿透。一行命令装齐环境，控制台扫码自动创建飞书应用、配齐权限并拉起长连接，拉进群自动启用并打招呼。
2. **多引擎一体编排，一个群一套配置**
   开箱内置 **Claude Code / Codex / Antigravity / TRAE CLI** 等主流 Coding Agent 运行时，无需额外拼装多插件。研发群、告警群、发布群可各自绑定代码仓库、引擎、模型与并发上限，支持 AI 一键生成定制角色和监听规则。
3. **懂分寸、不刷屏的智能分流与主动监听**
   轻量前置**智能分流** + **逐成员/应用主动监听开关**：同事日常沟通彻底静默；线上告警卡片一到秒开话题查本地代码库，按「止损 → 根因 → 后续行动」回复。支持**飞书原生思考过程气泡**与卡片底部一键跳回 WorkMate 接管同一会话，话题内追问免 `@`。
4. **越用越懂团队的跨引擎长期记忆 + Auto-Dream**
   独立 **「记忆库」** 一级视图，不依赖单一 Agent 的私有文件，所有运行时共享同一座可视化记忆库（**关系图谱 / 三栏列表 / 双时态演进**），按全局 / 工作区 / 协作空间三级隔离防串味。每晚 **Auto-Dream** 自动低优先级复盘增量对话、对照最新代码验真并纠偏过时规则。
5. **说到做到的主动提醒、委派跟进与隔离修补**
   静默识别群内 `A @ B` 的明确指派与承诺，到期先核查群历史 / MR / CI 真实状态——**已闭环静默归档，未闭环才精准 `@负责人 cc 发起人`**，夜间免打扰自动顺延至白天。开启主动代码优化后，可在 `.worktrees/` 隔离分支改代码、跑单测并提审 PR/MR，绝不污染主工作分支。
6. **生产级观测枢遥测 + 免重启无损热更新**
   独立 **「观测枢（概览 / 洞察 / 监控）」** 一级视图，一屏掌握数字伙伴在线状态、24 小时消息吞吐、Token 结构与缓存命中率、分流减负漏斗、P50/P95 延迟与健康度；支持从 GitHub Release **一键原地免重启无损热更新**，不打断在途长任务。

---

## 产品演示

<div align="center">
  <a href="https://github.com/harryzhz/workmate/releases/download/media/workmate-demo.mp4">
    <img src="./docs/assets/demo-cover.png" alt="点击观看 WorkMate 产品实景演示视频" />
  </a>
  <p>
    ▶️ <a href="https://github.com/harryzhz/workmate/releases/download/media/workmate-demo.mp4"><strong>点击观看完整产品实景演示视频（1080p · 2 分 33 秒）</strong></a>
  </p>
  <p><sub>涵盖：观测枢全景 · 扫码一键建数字伙伴 · 群内 <code>@</code> 排障与 WorkMate 接管 · 告警群免 <code>@</code> 主动值守 · 定时巡检图文卡片 · <code>A @ B</code> 委派跟进与夜间盘点 · 长期记忆关系图谱 · 洞察与监控</sub></p>
</div>

<table>
  <tr>
    <td width="50%">
      <img src="./docs/assets/feishu-alert-triage.png" alt="告警群免 @ 主动值守" />
      <p align="center"><sub><strong>零打扰主动监听</strong>：同事闲聊静默跳过，P1 告警秒开话题给止损与根因</sub></p>
    </td>
    <td width="50%">
      <img src="./docs/assets/feishu-reminder-nudge.png" alt="Auto-Dream 夜间盘点与精准催办" />
      <p align="center"><sub><strong>委派跟进与夜间盘点</strong>：核查真实进展，未闭环承诺白天精准 <code>@负责人 cc 发起人</code></sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="./docs/assets/memory-graph.png" alt="长期记忆关系图谱" />
      <p align="center"><sub><strong>记忆库 · 关系图谱</strong>：跨引擎团队记忆成网，支持演进生长回放与三栏精读</sub></p>
    </td>
    <td width="50%">
      <img src="./docs/assets/cockpit-overview.png" alt="观测枢概览" />
      <p align="center"><sub><strong>观测枢 · 概览 / 洞察 / 监控</strong>：一屏掌握吞吐、Token 缓存、分流减负与 SLA</sub></p>
    </td>
  </tr>
</table>

---

## 一键安装（3 分钟跑起来）

支持 macOS / Windows / Linux（需 `Node.js >= 24.22.3` 或 `>= 26.13.1`，macOS / Linux 脚本会自动检测并准备运行环境）：

#### macOS / Linux

```bash
curl -fsSL https://raw.githubusercontent.com/harryzhz/workmate/main/scripts/install.sh | bash
```

#### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/harryzhz/workmate/main/scripts/install.ps1 | iex
```

### 扫码接入只需 3 步

1. **启动服务**：执行 `workmate start -d --port 3980 --host auto` 后台常驻，运行 `workmate status --show-token` 获取登录链接并在浏览器打开 WorkMate。
2. **扫码一键建数字伙伴**：右上角点 **渠道认证** 扫码登录飞书开放平台 → 进入 **控制台 → 新增数字伙伴**，填名字、工作目录与运行时（Codex / Antigravity / Claude Code / TRAE），扫码自动创建应用、配齐权限并拉起长连接（也支持接入已有应用）。
3. **拉进群直接用**：在飞书里把数字伙伴拉进群，自动启用并打招呼（或到 **控制台 → 协作空间** 精细配置角色设定、分流与主动监听规则）。

<details>
<summary>展开查看：CLI 服务管理、安装脚本参数、旧版 DSH 无损迁移与免重启热更新</summary>

#### 独立 CLI 服务管理

```bash
# 后台启动 / 查看状态与登录链接 / 查看日志 / 重启 / 停止
workmate start -d --port 3980 --host auto
workmate status --show-token
workmate logs --tail 80
workmate restart
workmate stop
```

#### 一键脚本常用可选参数

| 参数（`install.sh` / `install.ps1`） | 环境变量 | 说明 |
| --- | --- | --- |
| `--version <latest\|vX.Y.Z>` / `-Version` | `WORKMATE_VERSION` | 安装指定 Release 版本（默认 `latest`） |
| `--home <目录>` / `-HomeDir` | `WORKMATE_HOME` | 指定 WorkMate 数据目录（默认 `~/.workmate`） |
| `--install-dir <目录>` / `-InstallDir` | `WORKMATE_INSTALL_DIR` | 指定运行安装目录 |
| `--bin-dir <目录>` / `-BinDir` | `WORKMATE_BIN_DIR` | 指定 `workmate` 命令入口目录（默认 `~/.local/bin`） |
| `--port <端口>` / `-Port` | `WORKMATE_PORT` | 服务端口（默认 `3980`） |
| `--host <auto\|loopback\|IP>` / `-HostAddr` | `WORKMATE_HOST` | 监听地址：默认 `auto`（自动绑定局域网 IPv4，离线回退 `127.0.0.1`） |
| `--github-proxy <url>` / `-GithubProxy` | `GITHUB_PROXY` | 为 GitHub Release 下载添加镜像前缀 |
| `--dry-run` / `-DryRun` | `WORKMATE_DRY_RUN=1` | 仅检测环境并打印安装计划，不做实际修改 |
| `-y, --yes` | `WORKMATE_YES=1` | 非交互模式，自动确认全部提示 |

#### 从旧版 DSH (`~/.dsh/lark-bridge`) 无损迁移

```bash
# 只读预演迁移计划（不改动源目录）
workmate migrate --from ~/.dsh --dry-run

# 执行无损快照迁移（保留全部数字伙伴、群配置、长期记忆与提醒记录）
workmate migrate --from ~/.dsh
```

#### 日常升级（免重启无损热更新）

- 点击 **控制台** 右上角版本按钮即可原地无损热更新，或运行：
  ```bash
  workmate plugin update --detached
  ```

</details>

---

## WorkMate Live（实验性，默认关闭）

在 **控制台 → 数字伙伴 → 配置 → 实验性** 开启 WorkMate Live。私聊使用伙伴设置。在 **群配置 → 实验性** 中，可按伙伴和群选择「跟随数字伙伴」（默认，显示当前状态）、「开启」或「关闭」。群设置不会改变群接入和会话权限。关闭后旧链接和 Web 交互暂停，已送达的文字仍然可见。重新开启后，仍有效且绑定未变的回答可以继续打开。

直接发送 `/live 带我练习二分查找` 或 `交互演示：改变齿轮的齿数，观察传动比`。自然提问也能触发。伙伴会先给出完整正文，末尾附上「打开 Live 交互」。超长回答按段发送，入口只在最后一段。点击后，支持的飞书桌面客户端在聊天右侧打开页面，移动端打开同一回答。部署地址须能从客户端访问。程序无效时保留文字说明。

有会话操作权限的 Owner 在 WorkMate Web 对话中会自动看到相应的交互，历史题仍可独立操作。每个页面独立操作。拖动滑块、选择预设或逐步演示，只影响当前页面。点击「重置页面」从头开始，WorkMate Web 还可导出当前结果。模型按问题选择图示、指标、色样和控件。生成的程序在独立进程的 QuickJS 沙箱运行，浏览器只渲染校验过的数据。

**仅本题**的链接只打开该题。旧链接、私聊、回环地址和无法核实话题的消息保留单题模式。链接最长有效 7 天，实例最多保留 1000 份回答。

**限时跟随本话题**仅适用于允许群成员只读查看会话、显示会话链接且按话题复用的群。首次点击后，在入口发出后的 30 分钟内，侧栏可跟随打开后同一提问人在同一话题、同一会话中新发布的演示，不回放历史或推送新题正文。操作中或暂停时会保留当前题，点击「查看新题」切换。关闭页面、服务重启或丢失授权后结束跟随。

**转发原消息入口也会转发剩余时限内的跟随权限。** 只想分享当前演示时，在「跟随范围与分享」中选择「复制本题链接」。页面操作状态临时保留，刷新或长时间未操作后从初始结果开始。停止投递或撤回提问、回复会使相应交互失效。

**旧版积压推演**保留本地回放和交接单。历史群推演和私聊推演会核对原提问的应用、伙伴、会话、聊天类型和聊天来源。原提问未加载或来源不符时，只显示文字回答。向伙伴提问时给出起点、积压、每组处理速率、流入和清空目标，例如「14:24 积压 180 万条，流入每秒 3,000 条，单组每秒处理 500 条，无写入上限，15 分钟清空至少需要几组？」飞书收到文字结论，按原有链接设置打开对应会话。只有具备会话操作权限的 Owner 能在回答下推演。

- 拖动目标会在可行时选用最少组数。也可以直接改组数、流入、上限，或输入「目标15分钟，12组，流入3600，上限4800」。计算假设速率恒定，净消化等于组数乘单组速率、再受写入上限约束后减去流入。此例净消化为每秒 1,200 条，14:39 仍余 72 万条，预计 14:49 清空。
- 回放和交接只引用与本轮问题逐项吻合的同日采样，最多 48 个。建议另起一行写「今天实测 14:10 告警，积压 540000 条、流入 3000 条/秒、写入 1500 条/秒」。多条用分号或换行分隔。积压按总量，速率按每秒条数。模拟、跨日、来源待核或单位不符的记录不作引用。如果前文指定其他单位或口径不明，请另起一组写明「今天实测」，并分别标明流入和写入的每秒单位。系统不自动换算。可核对的值标为用户提供。同一条提问里，可另起一句写「只撤回 14:10 的采样」「前两组作废」「仅最后一组作废」或「以上全部作废」。分组按原文顺序计算，每次另写「今天实测」开始一组，一组可以有多个时刻。定点撤回仅移除此前的同刻记录，不拆组，也不改变组末声明的单位。同刻重报按新值核对。更正范围不清时不引用存疑记录。全撤后重新提供采样，请写明同日实测和每秒速率。撤回只影响本轮的回放和交接引用，已下载的图片不变。没有可核对的采样时仍可推演。选择采样会更新交接单引用，预测起点不变。可改交接对象、口径和备注，复制文字或保存图片。草稿仅保留在当前页面的内存里，重试会另起草稿，刷新前请导出。
- 本地试算不执行变更。点击「引用到输入框」后仍需自行发送。普通回答、只读会话、关闭开关或模型未生成有效描述时，保留文字回答。

## 典型场景

| 场景 | 推荐配置 | 实际效果 |
| --- | --- | --- |
| **研发群驻群搭档** | 协作空间绑定服务仓库；开启话题内回复、按话题复用与原生思考气泡 | `@Atlas` 查提交、定位根因、改代码跑单测并收进话题；同话题免 `@` 追问，点卡片一键回 WorkMate 接管。 |
| **告警群自动值班** | 「主动监听」选 **告警排查** 模板（或 AI 一键生成），仅监听告警应用 | 同事日常沟通零打扰；P0/P1 告警卡片一到秒开话题给止损、根因与核查命令。 |
| **群任务看板** | 群内发送 `/tasks pin` 或 `/board`，机器人需有操作 Pin 的权限 | 在群 Pin 查看动态看板。重复执行会刷新原卡并恢复 Pin。用 `/tasks unpin` 停止更新并取消消息 Pin。若群置顶仍是看板，请管理员手动取消。 |
| **群内委派防遗漏** | 开启 **主动创建提醒 + 委派事项跟进 + 夜间免打扰** | 同事间 `A @ B` 认领的任务自动静默跟进；到期查真实进展，已闭环静默归档，未闭环精准 `@` 提醒。 |
| **团队知识越用越准** | 开启 **Dreaming 与长期记忆**，在 **记忆库** 置顶核心规范 | 群内一句话「记住…」即刻生效；每晚 Auto-Dream 复盘验真并纠偏过时经验，换模型也不失忆。 |
| **每日巡检静默播报** | 在一级菜单 **「自动化」** 新建定时任务并绑定目标群，推送时机选 **有内容或异常时** | 一切正常零消息打扰；发现阻塞 MR 或指标异常自动发图文卡片并精准 `@` 处理人。 |
| **负责人繁忙期代答** | 「权限与代答」添加目标负责人并开启话题续跟 | 群内 `@负责人` 问代码或接口细节时，数字伙伴先查证作答并承接追问，高风险决策留给本人确认。 |

解绑群聊或删除数字伙伴时，如果看板还在同步，请等同步完成后重试。取消 Pin 失败时，WorkMate 会保留绑定和待清理消息，恢复权限后可重试原操作。

`/tasks unpin` 会关闭本群所有现有绑定的看板开关，包括继承全局开启设置的绑定。即使取消消息 Pin 失败，自动刷新也会停止。恢复权限后可再次取消。用 `/board` 或 `/tasks pin` 重新开启。其他群、全局默认和群标签页不受影响。

只关闭或解绑一个数字伙伴时，群内仍启用看板的成员可以接替。自动刷新和显式补 Pin 都优先选择仍在群内的有效主控。接替者首次同步时用自己的身份发卡，新 Pin 确认后才取消旧 Pin。新 Pin 失败可用 `/tasks pin` 重试，无需重复发卡。

群列表同步会逐页读取，只有当前连接最近一次查询完整成功后才更新在群状态。同一飞书应用重连或同步失败时保留上次结果。更换应用并保存成功后，旧应用的群名单立即失效，新应用首次同步成功前按已有群配置判断。完整名单中已没有该群时，该数字伙伴不再参与看板更新或 Pin 操作。

切换飞书应用或重连时，如果看板操作使用的连接已失效，WorkMate 会停止后续写入并提示重试。已发出的消息 Pin 即使超时也会保留清理记录。连接就绪后，用 `/tasks pin` 恢复看板，或用 `/tasks unpin` 继续清理。

升级后的旧卡会先尝试原位更新。若旧卡的发送应用尚未核实且飞书拒绝更新（230027），可用 `/tasks pin` 或 `/board` 换卡。更新超时或已确认同一应用但权限不足时会保留原卡并提示重试。原卡恢复刷新后，尚未解决的 Pin 错误仍会显示。用 `/tasks pin` 重试，确认成功后才清除。

群看板只提供能确认属于本群的会话链接。外跳只读看板还要求看板和会话所属伙伴都允许群成员只读查看。展示文本会隐藏链接、票据、用户目录路径和飞书标识。

---

## 文档导航与开发

完整架构设计、会话路由、记忆与 Auto-Dream 机制、UI 规范与开发指引见 **[docs/README.md](./docs/README.md)**（[系统架构](./docs/architecture/overview.md) · [会话与路由](./docs/architecture/session-management.md) · [长期记忆与 Auto-Dream](./docs/architecture/memory-and-dreaming.md) · [安全策略](./SECURITY.md)）。

```bash
pnpm install
pnpm build && pnpm typecheck && pnpm test && pnpm run check:privacy

# 打包发布产物（.local/releases/workmate.tgz + SHA256SUMS.txt）
pnpm run pack:bundle
```

## License

[MIT](./LICENSE)
