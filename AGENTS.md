# WorkMate 仓库开发规范

WorkMate 是基于 DeepSeek Harness (MIT) 内核构建的独立「数字同事工作台」产品，一体化打包白标外壳、驾驶舱 / 工作台 / 记忆库一级视图、渠道适配器（首发飞书）与外部 Coding Agent 运行时（Codex / Antigravity / Claude Code / TRAE CLI）。

## 目录结构

| 目录 | 包名 | 职责 |
| --- | --- | --- |
| `packages/brand` | `@workmate/brand` | 白标外壳（品牌 Logo / 字标 / 首页画布 / HTML 标题与 Favicon / 默认首屏路由） |
| `packages/channel-lark` | `@workmate/channel-lark` | 飞书渠道协议核心（零宿主依赖：WebSocket 长连接、卡片、思维链、记忆/分流/主动跟进算法） |
| `packages/runtimes/*` | `@workmate/runtimes` | 外部 Coding Agent 运行时（Codex / Antigravity / Claude Code / TRAE CLI） |
| `packages/workbench` | `@workmate/workbench` | 数字同事核心服务（SQLite 状态与记忆库、Auto-Dream、分流、委派跟进、驾驶舱指标、HTTP/RPC） |
| `packages/ui` | `@workmate/ui` | 一级导航页面（驾驶舱 / 工作台 / 记忆库）与配置交互弹窗 |
| `packages/cli` | `@workmate/cli` | 统一对外 CLI `workmate`（服务托管 `up/web` + 全部数字同事辅助命令） |

## 验证门禁

```bash
pnpm build && pnpm typecheck && pnpm test && pnpm run check:privacy
```

## 开源与隐私红线

- 严禁提交真实凭据、Token、运行期状态文件、真实飞书 ID（`cli_*`/`ou_*`/`oc_*`/`on_*`/`om_*`）、真实群名或宿主机个人路径。
- 临时调试、截图与隔离运行目录统一放在 `.local/`。
