# WorkMate 仓库开发规范

WorkMate 是基于 DeepSeek Harness (MIT) 内核构建的独立「数字伙伴工作台」产品，一体化打包白标外壳、控制台 / 观测枢 / 自动化 / 记忆库一级视图、渠道适配器（首发飞书）与外部 Coding Agent 运行时（Codex / Antigravity / Claude Code / TRAE CLI）。

## 目录结构

| 目录 | 包名 | 职责 |
| --- | --- | --- |
| `packages/brand` | `@workmate/brand` | 白标外壳（品牌 Logo / 字标 / 新会话首页标语 / HTML 标题与 Favicon / 工作区树默认偏好） |
| `packages/channels/lark` | `@workmate/channel-lark` | 飞书渠道协议核心（零宿主依赖：WebSocket 长连接、卡片、思维链、记忆/分流/主动跟进算法） |
| `packages/runtimes/*` | `@workmate/runtimes` | 外部 Coding Agent 运行时（Codex / Antigravity / Claude Code / TRAE CLI） |
| `packages/workbench` | `@workmate/workbench` | 数字伙伴核心服务（SQLite 状态与记忆库、Auto-Dream、分流、委派跟进、观测枢指标、数据迁移、HTTP/RPC） |
| `packages/ui` | `@workmate/ui` | 一级导航页面（控制台 / 观测枢 / 自动化 / 记忆库）与配置交互弹窗 |
| `packages/cli` | `@workmate/cli` | 统一对外 CLI `workmate`（服务托管 `start/stop/restart/status/migrate` + 全部数字伙伴辅助命令） |

## 开发工作流（默认规则）

- **Worktree + 分支 + PR**：新需求或修复默认基于最新 `origin/main` 在 `.worktrees/<slug>` 新建独立 worktree 与功能分支（如 `feat/<slug>`、`fix/<slug>`、`docs/<slug>`）开发，**禁止直接在 `main` 分支提交**（除非用户明确要求）。完成后推送分支并向 `main` 发起 GitHub PR；自动化门禁、CI 与隔离 E2E 验证全部通过后合入 `main` 并清理 worktree 与已合并分支（详见 [docs/guidelines/development.md](./docs/guidelines/development.md)）。
- **产物目录边界**：本仓库研发临时产物、截图与 E2E 控制脚本统一放 `.local/`（已 gitignore）；产品运行产物放 `$WORKMATE_HOME/workmate/`、`<workingDir>/.workmate/` 与 `<workingDir>/.worktrees/`，**严禁将产品运行产物写入目标工作区的 `.local/`**。
- **合并前门禁**：提交与发起 PR 前必须全部通过：
  ```bash
  pnpm build && pnpm typecheck && pnpm test && pnpm run check:privacy
  ```
- **隔离 E2E 测试环境与端到端实测**：
  - 本机部署与正式环境（`WORKMATE_HOME=~/.workmate`）完全隔离的**常驻 E2E 测试服务**（`WORKMATE_HOME=~/.workmate-e2e`、独立端口与专用测试数字伙伴/验收群，LaunchAgent `com.harryzhz.workmate-e2e`），统一通过 `.local/e2e/workmate-e2e.mjs` 的原子租约锁 `~/.workmate-e2e/e2e.lock` 串行占用（所有真实飞书 ID、群名与凭据仅存放于本机 `~/.workmate-e2e/`，严禁写入任何 Git 文件或 PR 描述）。
  - 除纯文档修改外，**所有 PR（含人工需求开发、缺陷修复、架构重构与定时巡检/Agent 自动生成的 PR）在提单交付与合入 `main` 前均必须自动先在隔离 E2E 环境完成真实端到端验收（零例外）**：
    1. 在 PR worktree 通过 `pnpm build && pnpm typecheck && pnpm test && pnpm run check:privacy`；
    2. 自动执行一体化 RAII 验收命令（自动排队抢锁 → 挂载 PR 产物重启 E2E 服务 → 执行浏览器与飞书双机器人验收并校验交互卡片回复对应 `audit_events` 为 `reply` 且无 `error` → 无活跃等待者自动回切 `main` 并释放锁）：
       `node .local/e2e/workmate-e2e.mjs run --worktree <worktreeSlug|main> --browser-smoke --feishu-smoke`
    3. 涉及前端页面、图表、弹窗或样式改动时，对照 [docs/guidelines/ui.md](./docs/guidelines/ui.md#8-交付前-ui-验收标准四维硬性门禁) 完成四维 UI 验收并截屏复核亮暗主题与宽屏观感。
  - **正式服务更新策略**：PR 合入 `main` 后仅清理 worktree，**禁止自动替换或重启本地正式 WorkMate 服务**；正式环境仅在低峰自动检查发现新 Release 或用户明确要求时更新，且在飞书会话内发起重启/更新必须使用脱离进程组（`--detached`）方式避免自中断。

## 核心红线（每次必守）

- **目录组织约定**：同类多实现模块统一采用子目录分组（`packages/<类别>/<实现>`，如 `packages/channels/lark`、`packages/runtimes/*`），禁止使用连字符平铺（如 `channel-xxx`）。
- **防腐层与能力驱动**：`packages/channels/lark` 不得依赖任何 `@deepseek-ai/*` 包；工作台与前端统一经 `RuntimeCatalog` / `/api/workmate/runtimes` 动态发现运行时能力，禁止硬编码引擎分支或各 Agent 私有记忆路径。
- **整洁架构与代码设计红线**：新增或重构代码必须遵守 [docs/guidelines/code-design.md](./docs/guidelines/code-design.md)（单一职责高内聚拆分、源码文件 > 2,000 行评估拆分 / > 3,000 行禁继续堆砌且避免机械拆散、函数简洁低嵌套、SSOT 零复制粘贴、零死代码、SQLite 聚合下推与内存/定时器有界可回收、宿主兼容隔离与异常显式传播）。
- **鉴权与会话安全**：`/api/workmate/*` 与 `/api/workmate-rpc` 必须显式执行 `ctx.connection.admit(req)` 或受限 CLI Bearer Token 的 fail-closed 鉴权；敏感端点严格限定 Owner，绝不向群聊消息泄露主 `launchToken`。
- **UI 规范与验收标准一致**：修改 `packages/ui` 与 `packages/brand` 必须遵守 [docs/guidelines/ui.md](./docs/guidelines/ui.md)（简洁美观、信息减法优先、复用 `--dsw-*` 令牌零硬编码颜色、所有页面共用统一自适应 `.fb-container`、局部交互不扰全局、配置控件右对齐与原位下钻防双弹框）。
- **开源与隐私红线**：仓库面向 GitHub 公开，严禁提交真实凭据、Token、运行期状态文件、真实飞书 ID（`cli_*`/`ou_*`/`oc_*`/`on_*`/`om_*`）、真实群名、宿主机真实路径或未脱敏媒体资源，提交前必过 `pnpm run check:privacy`（详见 [SECURITY.md](./SECURITY.md)）。

## 文档索引（按任务按需阅读）

> 完整目录拓扑、长期活文档与阶段性产物的分类/放置规范见 [docs/README.md](./docs/README.md)。

| 涉及场景 | 文档 | 内容摘要 |
| --- | --- | --- |
| 新建 worktree / 提 PR / E2E 验收 / 发版与隐私自检 | [docs/guidelines/development.md](./docs/guidelines/development.md) | Worktree + 分支 + PR 标准流程、隔离 E2E 实测规范、Commit 约定与脱敏清单 |
| 编写新模块 / 架构重构 / 性能优化 / PR Review（**必读**） | [docs/guidelines/code-design.md](./docs/guidelines/code-design.md) | 整洁架构依赖方向、文件/函数体积红线、SSOT 零脏代码、SQLite 下推与有界资源治理 |
| 修改前端界面、弹窗、表单或样式（**必读**） | [docs/guidelines/ui.md](./docs/guidelines/ui.md) | 审美基线（简洁/美观/克制）、设计令牌、布局对齐、交互边界与四维 UI 验收门禁 |
| 改动包分层 / 鉴权路由 / 会话接管 / 目录边界 | [docs/architecture/overview.md](./docs/architecture/overview.md) | 一体化模块分层、能力驱动边界、产物目录、HTTP/RPC 与会话接管约束 |
| 改动消息路由、话题复用、代答/监听或自动归档 | [docs/architecture/session-management.md](./docs/architecture/session-management.md) | 五级入站路由、多路由别名索引、`SessionActor` 状态机与典型配置场景 |
| 改动 Memory、Dreaming 整理或记忆产物组织 | [docs/architecture/memory-and-dreaming.md](./docs/architecture/memory-and-dreaming.md) | 跨运行时 Memory 模型、SQLite v3/FTS5 与 `MEMORY.md` 产物组织、两层渐进披露与 Auto-Dream 机制 |
| 改动多智能体协作、同机直通、跨机退让或协作观测 | [docs/architecture/multi-agent-collaboration.md](./docs/architecture/multi-agent-collaboration.md) | 双模协作路由、Step 0 防循环护栏、Turn-End 交棒、`peer ask`、跨机多 `@` 仲裁与 `peer_collab_events` 观测 |
| 涉及凭据、权限边界、脱敏示例或漏洞响应 | [SECURITY.md](./SECURITY.md) | 运行期安全架构、开源防泄露基线与漏洞披露流程 |
| 新增文档与目录维护 | [docs/README.md](./docs/README.md) | 长期活文档与阶段性产物分类及目录放置约定 |
