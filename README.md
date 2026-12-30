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

> **WorkMate** 将 **Claude Code、Codex、Antigravity、TRAE CLI** 等本地 Coding Agent 统一组织为常驻团队的**数字伙伴**，提供**控制台、观测枢、自动化、记忆库、任务**独立一级视图，并通过渠道适配器（首发飞书官方 WebSocket 长连接，零公网暴露）自然融入团队日常协作。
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

## WorkMate 交互页（WorkMate Pages，实验性，默认关闭）

在 **控制台 → 数字伙伴 → 配置 → 实验性** 开启「WorkMate 交互页」。私聊使用伙伴设置。在 **群配置 → 实验性** 中，可按伙伴和群选择「跟随数字伙伴」（默认）、「开启」或「关闭」。群接入和会话权限仍然有效。关闭后，已送达的文字保留，链接和 Web 交互暂停。重新开启后，绑定未变的有效回答可以继续打开。

发送 `/page 带我练习二分查找`，也可用「交互页：」或「交互演示：」开头。自然提问时，伙伴会按需生成交互页。多条提问合并回答时，若生成了交互内容，伙伴只发送完整文字和底栏，不发布单题或附带会话链接。飞书按配置发送卡片或富文本，保留完整答案和底栏。长文只在末段附「打开交互页」和底栏。支持的飞书桌面客户端在聊天侧栏打开页面，移动端打开同一题。部署须使用客户端能访问的根地址。生成失败或地址不可用时保留文字。

**发布前检查**会拦截残缺或重复页面、敏感内容、危险代码、明显空白或缺少操作的页面。系统只对可确定的格式问题做一次修正，例如去除冗余的 SVG 标准命名空间、简单样式注释或重命名无歧义的局部常量 `top`，随后重新检查。未通过时保留正文并说明原因。渠道回执不明时不会重复发送。

可用 `workmate page check < reply.md` 离线预检。文件包含可公开的正文和末尾唯一的 `workmate-page` 代码块。命令只输出检查结果、修正项或失败建议，不执行页面脚本。预检会沿常见启动调用检查画布首绘和事件绑定，并核对 CSS 联动的控件与目标。动态调用和复杂选择器可能无法识别，首屏和操作结果仍需在浏览器中核对。

**生成途中就能试用已完成的部分。** 选项和对应结果齐全后，可以切换单选项做对比。支持预览的滑杆能同步更新数值和线性比例。未写完的单选组、依赖脚本的下拉框，以及缺少有效联动声明的滑杆会等到终稿再启用。复杂计算和依赖脚本的读数等终稿就绪后再显示。如果样式过于复杂，预览会保留最近一次通过检查的画面，直到后续画面通过检查或终稿就绪。草稿不运行生成的脚本，也不回传输入。首次操作后，预览框不再上报尺寸变化，长内容可在框内滚动。

**飞书侧栏预览**需要额外开启「生成时实时预览」。它默认关闭，私聊沿用伙伴设置，群聊可在「实验性」中单独覆盖。开启后，本题卡片的接收者可以看到生成中的内容。预览需要同时开启交互页和卡片回复，仅适用于新会话中来源和接收范围明确的单条真人提问。沿用旧会话、合并提问、引用消息、附图或使用私有记忆时，伙伴仍按原方式回复。

- 发送 `/page 问题` 后可提前打开侧栏。自然提问时，伙伴等首个画面通过检查才发预览卡，纯文字回答不会多发卡片。
- 侧栏在加载脚本前就会清除地址中的临时凭据。加载中切换卡片只打开最后一题。刷新或后退不会恢复预览，请从原会话的本题回复重新打开。刚收到卡片时若暂时无法预览，请稍后从原卡重开，无需重新提问。
- 预览卡禁转发，侧栏不提供复制或导出。回答完成后预览清空，短文直接更新原卡，长文从原卡开始分段发送。请回到原会话，从最后一段的「打开交互页」进入终稿。终稿单独授权，从初始值开始，预览链接和输入均不沿用。
- 预览最长持续 2 分钟。断线或隐藏侧栏会清屏，重连时重新核验权限。同群任一伙伴收到原题、回复目标或早卡的撤回时，旧预览立即失效。即使迟到的回执随后返回，或服务重启后继续处理本题，也不会补发已撤回的交互页及其正文。私聊撤回只影响原伙伴和原会话。

**Web 会话预览**不受飞书预览开关影响。开启交互页后，有操作权限的会话所有者可在 Web 聊天中试用草稿，只读访客看不到草稿。末段送达并通过授权后，终稿才会启用页面脚本。只有同一次生成中一直打开的预览能原位保留有效输入。重试、中断或失权会清屏。回合结束后，重连或重试需重新获取本题授权，等待时不显示旧草稿。

**正式链接只分享本题。** 持有链接的人可以查看和转发本题，无法通过该入口查看会话、草稿或后续题目。旧跟随链接仍受原权限与期限约束。单题链接最长有效 7 天，每个实例最多保留 1000 份回答。撤回问题、实际回复的目标消息或任一段回复后，伙伴会停止发送后续段落，本题立即失效。同群任一伙伴收到的撤回都有效。若引用在提交前被撤回，伙伴会移除引用图文，保留你的提问。每次提交或插话最多附带 10 张图片，优先保留本轮自带的图片，剩余名额再用于引用图和上下文图片。

终稿的交互脚本在浏览器的断网沙箱内运行，不回传操作或输入。切换亮暗主题会保留当前状态。刷新或从角落菜单重置页面可恢复初始状态，飞书侧栏可复制本题正式链接。交互页定期复核授权，撤回或到期后清屏。旧版页面仅可查看已保存的快照。

**旧版积压推演**仅在已完成的回答下显示原方案的预测图和经核对的历史采样。只有具备会话操作权限且来源匹配的 Owner 可以查看。参数、采样和结果均为只读，权限失效时仅保留文字。

## 典型场景

| 场景 | 推荐配置 | 实际效果 |
| --- | --- | --- |
| **研发群驻群搭档** | 协作空间绑定服务仓库；开启话题内回复、按话题复用与原生思考气泡 | `@Atlas` 查提交、定位根因、改代码跑单测并收进话题；同话题免 `@` 追问，点卡片一键回 WorkMate 接管。 |
| **告警群自动值班** | 「主动监听」选 **告警排查** 模板（或 AI 一键生成），仅监听告警应用 | 同事日常沟通零打扰；P0/P1 告警卡片一到秒开话题给止损、根因与核查命令。 |
| **处理任务** | 打开「记忆库」下方的「任务」，点击任务查看详情 | 看板分为待确认、进行中、已完成。点开详情逐项回答或审批。最终答复送达且没有后续工作时自动完成，原话题追问会重开。点「异常」或「待核实」可在列表里查看其他记录。 |
| **群顶栏任务页** | 开启群顶栏任务看板标签页，需配置非本机访问地址 | 现有标签页自动换链，群成员可搜索本群任务、切换视图、返回原话题或获准查看的会话。群页只读，不显示提问和审批内容。 |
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
