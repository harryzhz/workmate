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

## 典型场景

| 场景 | 推荐配置 | 实际效果 |
| --- | --- | --- |
| **研发群驻群搭档** | 协作空间绑定服务仓库；开启话题内回复、按话题复用与原生思考气泡 | `@Atlas` 查提交、定位根因、改代码跑单测并收进话题；同话题免 `@` 追问，点卡片一键回 WorkMate 接管。 |
| **告警群自动值班** | 「主动监听」选 **告警排查** 模板（或 AI 一键生成），仅监听告警应用 | 同事日常沟通零打扰；P0/P1 告警卡片一到秒开话题给止损、根因与核查命令。 |
| **群任务看板** | 群内发送 `/tasks pin` 或 `/board`，机器人需有操作 Pin 的权限 | 在群 Pin 查看动态看板。重复执行会刷新原卡并恢复 Pin。用 `/tasks unpin` 停止更新并取消消息 Pin。若群置顶仍是看板，请管理员手动取消。 |
| **群顶栏内嵌看板** | 群内发送 `/tasks tab`，移除用 `/tasks untab` | 在飞书内按进行中、待确认、已完成查看任务，按标题或负责人搜索，点击标题回到原话题。 |
| **群内委派防遗漏** | 开启 **主动创建提醒 + 委派事项跟进 + 夜间免打扰** | 同事间 `A @ B` 认领的任务自动静默跟进；到期查真实进展，已闭环静默归档，未闭环精准 `@` 提醒。 |
| **团队知识越用越准** | 开启 **Dreaming 与长期记忆**，在 **记忆库** 置顶核心规范 | 群内一句话「记住…」即刻生效；每晚 Auto-Dream 复盘验真并纠偏过时经验，换模型也不失忆。 |
| **每日巡检静默播报** | 在一级菜单 **「自动化」** 新建定时任务并绑定目标群，推送时机选 **有内容或异常时** | 一切正常零消息打扰；发现阻塞 MR 或指标异常自动发图文卡片并精准 `@` 处理人。 |
| **负责人繁忙期代答** | 「权限与代答」添加目标负责人并开启话题续跟 | 群内 `@负责人` 问代码或接口细节时，数字伙伴先查证作答并承接追问，高风险决策留给本人确认。 |

已有外跳标签页的群，升级后发送一次 `/tasks tab` 即可原位更新。机器人需在群内并有管理标签页的权限，飞书应用需开通 `im:chat.tabs:read` 和 `im:chat.tabs:write_only`。群成员须能访问 WorkMate 配置的服务地址（`publicBaseUrl`），本机回环地址无法挂载。命令会回读飞书配置，页面能否加载还取决于客户端网络。

WorkMate 会记住已确认标签的群、维护伙伴、飞书应用、标签 ID 和完整地址。同步、续签或删除前都会核对原目标。列表暂空时不会重建，应用或 ID 变更、地址被改用或存在多个候选时会停止操作。请恢复原应用或原标签后重试。换域或续签中断后，只认原 ID、本次更新的起止地址及仍可能迟到的未决请求地址。旧版记录可按唯一的原地址原位升级。

**更换维护伙伴**时，先关闭其他伙伴在本群的标签页设置，再用原伙伴关闭并清理原标签，最后由新伙伴开启。其他伙伴仍启用时，不能直接解绑或删除原维护伙伴。

**自动续签**由话题变更触发。链接剩余不足 7 天、签名失效或服务地址变更时，即使只开了标签页，或卡片更新失败，原维护伙伴仍会尝试续签。没有原标签时不会自动创建。卡片和标签页分别记录错误，一方成功不会清除另一方的错误。同一张卡片恢复更新后，只清除可归因于该次更新的错误，未解决的 Pin 错误会保留。

**更新超时后迟到生效**时，重试 `/tasks tab` 或下一次话题变更可恢复当前有效链接。只有原群、维护伙伴、应用、标签 ID 和曾发出的完整地址唯一匹配时才会原位更新并回读。旧签名不会直接复用。每个标签最多保留 16 次未核实更新的摘要，达到上限后停止新增写入，不覆盖旧依据。可等待原请求生效后重试，或核实原标签后关闭。清理完成后，重新挂载不会继承旧依据。

换址后，若原标签 ID 唯一匹配已发出的完整新地址，即可结清一笔换址请求。即使标签后来改名、改为外跳或列表暂缺内嵌标记，也可继续原位修复。只有回读确认原 ID、当前地址、名称和内嵌标记全部符合要求，才报告同步成功。

地址不变、只改名称或内嵌方式时，写入前须能确认原配置有差异。回读到原 ID、完整地址、目标名称和内嵌标记全部匹配后，只结清一次未决更新。即使首次回读前已换域或换签，也先核实再检查 16 次上限。如果换址请求也超时，原地址上的升级仍可在迟到生效后核实。重复回读和已经结清的成功回执不会再释放名额。只更新了部分字段或旧记录缺少差异依据时，仍保留未决记录。

**更换主控或 Pin 发布者**不会移交标签。后台续签和手动同步仍使用原维护伙伴的群绑定、标签开关和飞书应用。请向原伙伴发送 `/tasks tab`，不会修改新主控的开关或重发 Pin 卡片。原伙伴停用、解绑、离群或更换应用后，其他伙伴不能代为续签。

**核对缺失的标签**时，管理员可用本群原维护伙伴运行 `workmate group verify-tab <botId> <chatId>`。请按提示在飞书核实，再在 10 分钟内用同一命令加对应参数复查。

- 创建请求超时且没有成功证据，确认从未创建后加 `--confirm-absent <确认码>`。飞书返回成功码后，即使回执解析失败或有多个候选，也不能确认未创建。
- WorkMate 发出删除请求但未收到可靠回执，确认已删除后加 `--confirm-deleted <确认码>`。原标签仍可见时直接重试清理。
- 在飞书手动删除已同步的标签后，确认删除请加 `--confirm-deleted <确认码>`。若更新超时，必须能核实原应用、原 ID 和上次确认的地址。连续换址时，每次都要读到同一标签，且地址与已核实的目标唯一匹配。管理员复查时会同时核对原确认地址、本次起止地址和未决请求。更新回执丢失不会被记作同步成功。原标签重现或地址冲突时停止清理，请先核实并重试同步。
- 旧版记录没有保存原应用，不能根据 Pin 发布者推断归属。只有同时保留原 ID 和本群看板地址时，管理员才能用本群有效绑定核对。请在飞书确认旧标签已手动删除，再用同一伙伴和应用加 `--confirm-deleted <确认码>` 复查。只有地址时不提供删除确认。

核对过程只读取飞书。第二次仍查不到原标签且身份、操作和目标均一致时，才清除本地标签记录。确认码限本次操作和目标使用一次，重新核对、同步或清理会使旧码失效。完成后可重试关闭、解绑、删除伙伴或重新开启。

看板仅供查看。每列独立翻页，窄屏可切换状态。链接持有者在签名有效期内可访问本群看板，请勿外传。仅在允许访客只读查看的会话上提供会话入口。关闭标签页和 Pin 看板后，原看板链接无法继续使用。完成的话题仅在收到新的真人追问或显式重开时恢复。仍有审批或提问未结束时，话题保持待确认。

解绑群聊或删除数字伙伴时，如果看板还在同步，请等同步完成后重试。没有其他伙伴接替时，若取消 Pin 或移除群标签页失败，WorkMate 会保留绑定和待清理目标，恢复权限后可重试原操作。单独在群设置中关闭标签页时，配置会先保存。若提示远端清理失败，恢复权限后再次保存即可重试。

`/tasks unpin` 会关闭本群所有现有绑定的看板开关，包括继承全局开启设置的绑定。即使取消消息 Pin 失败，自动刷新也会停止。恢复权限后可再次取消。用 `/board` 或 `/tasks pin` 重新开启。其他群、全局默认和群标签页不受影响。

只关闭或解绑一个数字伙伴时，群内仍启用看板的成员可以接替。自动刷新和显式补 Pin 都优先选择仍在群内的有效主控。接替者首次同步时用自己的身份发卡，新 Pin 确认后才取消旧 Pin。新 Pin 失败可用 `/tasks pin` 重试，无需重复发卡。

群列表同步会逐页读取，只有当前连接最近一次查询完整成功后才更新在群状态。同一飞书应用重连或同步失败时保留上次结果。更换应用并保存成功后，旧应用的群名单立即失效，新应用首次同步成功前按已有群配置判断。完整名单中已没有该群时，该数字伙伴不再参与看板更新或 Pin 操作。

切换飞书应用或重连时，如果看板操作使用的连接已失效，WorkMate 会停止后续写入并提示重试。已发出的消息 Pin 即使超时也会保留清理记录。连接就绪后，用 `/tasks pin` 恢复看板，或用 `/tasks unpin` 继续清理。

升级后的旧卡会先尝试原位更新。若旧卡的发送应用尚未核实且飞书拒绝更新（230027），可用 `/tasks pin` 或 `/board` 换卡。更新超时或已确认同一应用但权限不足时会保留原卡并提示重试。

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
