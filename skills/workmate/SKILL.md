---
name: workmate
description: WorkMate 数字伙伴控制台辅助技能与 CLI。用于在协作会话或自动化任务中查询当前绑定的数字伙伴与群上下文、获取真实群成员 OpenID、主动发送图片/文件附件/自定义飞书卡片/进度播报、读取群聊或话题历史消息与被引用消息附件、读写跨运行时团队长期记忆（memory）、管理一次性智能跟进提醒事项（reminder）、创建隔离 Git Worktree 分支（worktree），以及管理周期性定时任务（schedule）。
---

# WorkMate CLI 技能

在 WorkMate 管理的协作会话中，通过 `workmate` CLI 访问团队记忆、协作空间历史、主动提醒、隔离 Worktree 和定时任务能力（零密钥暴露，自动感知当前会话上下文）。

## 常用命令

- **服务管理**：
  - `workmate start [--port 3980] [--host auto|127.0.0.1|<IP>] [-d|--daemon]`
  - `workmate stop | restart | status | logs [--tail 80] | open`
  - `workmate migrate [--from ~/.dsh] [--to ~/.workmate] [--dry-run] [--force]`
- **上下文与群成员**：
  - `workmate context`
  - `workmate members [--query <关键词>]`
  - `workmate history [--thread <id|none>] [--limit <n>]`
  - `workmate message <messageId>`
- **主动发送与静默**：
  - `workmate send [text] [--file <路径>] [--image <路径>] [--card-file <json>]`
  - `workmate silence --reason "<原因>"`
- **团队记忆（Memory）**：
  - `workmate memory list|search|get|upsert|supersede|forget`
- **跟进提醒（Reminder）**：
  - `workmate reminder list|create|update|cancel|run`
- **隔离修补（Worktree）**：
  - `workmate worktree create <slug> --prefix "agent/"`
  - `workmate worktree list`
- **定时巡检（Schedule）**：
  - `workmate schedule list|create|update|delete|bind|run`
- **运维与自检**：
  - `workmate doctor`
  - `workmate db status|backup|verify`
  - `workmate plugin status|check|update`
