<div align="center">
  <img src="./icon.svg" width="76" height="76" alt="WorkMate" />
  <h1>WorkMate</h1>
  <p><strong>24/7 驻场团队数字伙伴控制台<br/>团队记忆与夜间复盘 · 懂分寸主动值守 · 委派闭环跟进 · 多引擎一体化编排</strong></p>
</div>

> **WorkMate** 将 **Claude Code、Codex、Antigravity、TRAE CLI** 等本地 Coding Agent 统一组织为常驻团队的**数字伙伴**，提供**驾驶舱、控制台、记忆库**三大独立一级视图，并通过渠道适配器（首发飞书长连接，零公网暴露）自然融入团队日常协作。
>
> 底层会话、插件与工作区内核基于 MIT 开源的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 构建（详见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)）。

## 核心能力

1. **驾驶舱（默认首屏）**：一屏掌握数字伙伴在线状态、Token 结构与缓存命中率、分流减负漏斗、P50/P95 延迟与 SQLite 存储健康度，支持一键检查更新。
2. **控制台（一级入口）**：集中管理**数字伙伴 / 协作空间 / 自动化 / 会话**，内置 Codex / Antigravity / Claude Code / TRAE CLI 外部运行时，无需单独拼装多插件。
3. **记忆库（一级入口）**：跨运行时的团队共享长期记忆（SQLite + FTS5 混合检索 + 关系图谱），支持全局 / 工作区 / 协作空间三级隔离与每晚 Auto-Dream 验真纠偏。
4. **零公网暴露渠道接入（首发飞书）**：基于 WebSocket 长连接与扫码自动建应用，日常闲聊彻底静默、告警秒开话题排障、承诺到期核查进展后精准跟进。

## 一键安装

### macOS / Linux

```bash
curl -fsSL https://raw.githubusercontent.com/harryzhz/workmate/main/scripts/install.sh | bash
```

### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/harryzhz/workmate/main/scripts/install.ps1 | iex
```

## 独立 CLI 服务管理与数据迁移

```bash
# 后台启动 / 重启 / 停止 / 查看状态与日志
workmate start -d --port 3980 --host auto
workmate status --show-token
workmate logs --tail 80
workmate restart
workmate stop

# 从旧版 DSH (~/.dsh/lark-bridge) 无损迁移数据（只读快照，不改动源目录）
workmate migrate --from ~/.dsh --dry-run
workmate migrate --from ~/.dsh
```

## 开发、打包与校验

```bash
pnpm install
pnpm build && pnpm typecheck && pnpm test && pnpm run check:privacy

# 打包发布产物（.local/releases/workmate.tgz + SHA256SUMS.txt）
pnpm run pack:bundle
```
