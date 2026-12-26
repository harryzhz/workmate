<div align="center">
  <img src="./icon.svg" width="76" height="76" alt="WorkMate" />
  <h1>WorkMate</h1>
  <p><strong>24/7 Embedded Team Digital Partner Workbench<br/>Zero public server · Smart triage (zero spam) · Nightly Auto-Dream memory · Proactive follow-ups · Multi-engine orchestration</strong></p>
  <p>
    <a href="https://github.com/harryzhz/workmate/releases/latest"><img src="https://img.shields.io/github/v/release/harryzhz/workmate?style=flat-square&color=0ea5e9" alt="Latest Release" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/github/license/harryzhz/workmate?style=flat-square&color=10b981" alt="License: MIT" /></a>
    <a href="https://github.com/harryzhz/workmate/stargazers"><img src="https://img.shields.io/github/stars/harryzhz/workmate?style=flat-square&color=f59e0b" alt="GitHub Stars" /></a>
    <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Windows%20%7C%20Linux-64748b?style=flat-square" alt="Platform" />
  </p>
  <p>
    <a href="./README.md">简体中文</a> · <strong>English</strong>
  </p>
  <p>
    <a href="#key-highlights">Highlights</a> ·
    <a href="#demo">Demo</a> ·
    <a href="#quick-start-3-minutes">3-Min Setup</a> ·
    <a href="#real-world-use-cases">Use Cases</a> ·
    <a href="./docs/README.md">Docs</a>
  </p>
</div>

> **WorkMate** turns local coding agents (**Claude Code, Codex, Antigravity, TRAE CLI**) into 24/7 embedded **digital partners** for your team, unified under dedicated top-level views (**Console, Observatory, Automation, Memory**) and connected to team chat via zero-public-server channel adapters (starting with official Feishu/Lark WebSocket long connections).
>
> Built on the MIT-licensed [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) session and workspace kernel (see [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)). Open-sourced under **MIT**.

---

## Key Highlights

1. **Zero Public Server — Ready in 3 Minutes**
   Powered by official Feishu/Lark WebSocket long connections — no cloud VM, public domain, or webhook tunnel needed. One command installs everything; scan a QR code in the Console to auto-create the app, grant permissions, and connect.
2. **All-in-One Multi-Engine Orchestration, Per-Group Config**
   Ships with built-in **Claude Code, Codex, Antigravity, and TRAE CLI** runtimes out of the box — no separate plugin wiring required. Bind each workspace group to its own repo, engine, model, concurrency cap, and role prompt, with AI-assisted role and listener rule generation.
3. **Zero-Spam Smart Triage & Active Listening**
   Lightweight pre-triage + per-member/app listening toggles keep the partner 100% quiet during human banter, while waking up immediately on alert cards to inspect local repos and reply in a clean thread with mitigation and root cause. Supports **native Feishu thinking bubbles**, mention-free thread follow-ups, and 1-click handoff back to WorkMate.
4. **Cross-Engine Long-Term Memory + Nightly Auto-Dream**
   Dedicated top-level **Memory** view shared across every runtime via SQLite + FTS5 hybrid search and an interactive **Knowledge Graph**, isolated across global / workspace / chat scopes. Every night, **Auto-Dream** reviews new conversations, verifies memories against the latest codebase, and supersedes stale rules.
5. **Proactive Delegation Follow-Ups & Isolated `.worktrees/` Fixes**
   Quietly tracks peer `A @ B` commitments and checks actual chat/MR/CI state when due — **archives silently if already done, nudges `@owner cc initiator` only if still open**, respecting quiet hours. Optional isolated Git worktree fixes let the partner patch code, run tests, and open PRs without touching your main branch.
6. **Observatory Telemetry & Zero-Restart Lossless Updates**
   Dedicated **Observatory (Overview / Insights / Monitor)** view tracks partner availability, throughput, token & cache economics, triage savings, P50/P95 latency, and storage health. Supports one-click **zero-restart lossless updates** from GitHub Releases without dropping active turns.

---

## Demo

<div align="center">
  <a href="https://github.com/harryzhz/workmate/releases/download/media/workmate-demo.mp4">
    <img src="./docs/assets/demo-cover.png" alt="Watch WorkMate Product Demo Video" />
  </a>
  <p>
    ▶️ <a href="https://github.com/harryzhz/workmate/releases/download/media/workmate-demo.mp4"><strong>Watch Full Product Demo Video (1080p · 2m 33s)</strong></a>
  </p>
  <p><sub>Covers: Observatory overview · QR one-click partner setup · <code>@mention</code> repo debugging & WorkMate handoff · Zero-mention alert triage · Scheduled patrol cards · <code>A @ B</code> delegation & Auto-Dream audits · Memory Knowledge Graph · Insights & Monitor</sub></p>
</div>

<table>
  <tr>
    <td width="50%">
      <img src="./docs/assets/feishu-alert-triage.png" alt="Zero-Mention Alert Triage" />
      <p align="center"><sub><strong>Zero-Spam Active Listening</strong>: Skips human banter; immediately triages P1 alert cards in a thread</sub></p>
    </td>
    <td width="50%">
      <img src="./docs/assets/feishu-reminder-nudge.png" alt="Auto-Dream Audit & Proactive Nudge" />
      <p align="center"><sub><strong>Delegation & Nightly Audits</strong>: Checks real status and nudges open commitments during work hours</sub></p>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="./docs/assets/memory-graph.png" alt="Long-Term Memory Knowledge Graph" />
      <p align="center"><sub><strong>Memory · Knowledge Graph</strong>: Cross-engine team memory network with evolution playback</sub></p>
    </td>
    <td width="50%">
      <img src="./docs/assets/cockpit-overview.png" alt="Observatory Overview" />
      <p align="center"><sub><strong>Observatory · Overview / Insights / Monitor</strong>: Throughput, token cache, triage savings & SLA</sub></p>
    </td>
  </tr>
</table>

---

## Quick Start (3 Minutes)

Supports macOS, Windows, and Linux (requires `Node.js >= 24.22.3` or `>= 26.13.1`):

#### macOS / Linux

```bash
curl -fsSL https://raw.githubusercontent.com/harryzhz/workmate/main/scripts/install.sh | bash
```

#### Windows (PowerShell)

```powershell
irm https://raw.githubusercontent.com/harryzhz/workmate/main/scripts/install.ps1 | iex
```

### Connect to Feishu / Lark in 3 Steps

1. **Start WorkMate**: Run `workmate start -d --port 3980 --host auto`, then `workmate status --show-token` to open the web workbench in your browser.
2. **QR One-Click Partner Setup**: Click **Channel Auth** to sign in with mobile Feishu/Lark → **Console → Add Partner** → enter name, local workspace directory, and runtime (Codex / Antigravity / Claude Code / TRAE) → scan to auto-create the app and connect WebSocket.
3. **Invite to a Group**: Add the partner to any group — it auto-enables and greets the team, ready for immediate use.

<details>
<summary>Expand: CLI service management, installer options, legacy DSH migration & hot updates</summary>

#### Standalone CLI Service Management

```bash
workmate start -d --port 3980 --host auto
workmate status --show-token
workmate logs --tail 80
workmate restart
workmate stop
```

#### Lossless Migration from Legacy DSH (`~/.dsh/lark-bridge`)

```bash
workmate migrate --from ~/.dsh --dry-run
workmate migrate --from ~/.dsh
```

#### Zero-Restart Lossless Updates

- Click the version button in the top-right corner of the **Observatory**, or run:
  ```bash
  workmate plugin update --detached
  ```

</details>

---

## WorkMate Live (experimental, off by default)

Enable **WorkMate Live** in the partner’s experimental settings. Direct chats use the partner default. Under **Group settings → Experimental**, choose **Follow partner** (the default, showing its current value), **On** or **Off** for each partner and group. Group admission and session permissions still apply. Disabling Live suspends links and Web interactions while keeping delivered text visible. Re-enabling restores unexpired answers with unchanged bindings.

Start a direct question with `/live` or `交互演示：`, or ask naturally. Feishu receives the full answer and an **打开 Live 交互** (Open Live interaction) link. Long answers are split into posts with one link at the end. Supported desktop clients open the chat sidebar. Mobile clients open the same answer. The deployment must be reachable from the client. Invalid programs fall back to text.

WorkMate Web automatically shows each interaction inline for Owners with session control. Earlier answers remain independently usable. Each page starts independently. Sliders, presets and step controls affect only that page. Use **Reset page** to start over or export the current result from WorkMate Web. The model chooses diagrams, metrics, swatches and controls for each answer. Generated programs run in a process-isolated QuickJS sandbox. The browser renders validated data only.

Single-answer links open one demo. Older links, direct messages, loopback deployments and unverified topics keep this behavior. Links expire within seven days, with up to 1,000 answers per instance.

**Limited topic following** requires an eligible group with session links, guest read access and per-topic sessions enabled. For up to 30 minutes from issuance, an open sidebar can follow new demos from the same asker in that topic and session. It skips earlier demos and later message text. Pausing or interacting keeps your work in place until you select the new demo. Closing the page, restarting the service or losing access ends following.

**Forwarding the original entry shares its remaining follow access.** Choose **复制本题链接** (Copy this demo link) under the sharing disclosure to share only the current demo. Page state is temporary and resets on reload or after extended inactivity. Cancelling delivery or recalling the question or reply invalidates the interaction.

The original backlog simulator remains available for replay and handover. Historical group forecasts and private forecasts require the original question to match the current app, partner, session, chat type and chat ID. Only the text answer appears while the question is unavailable or the origin differs. Ask when a backlog will clear and include the starting time, backlog size, throughput per group, arrival rate, deadline and any write limit. Feishu keeps the readable answer and the existing session link policy. In an authorized Owner session, a supported answer adds a local forecast, optional sample playback and an editable handover in the same conversation.

The forecast assumes constant rates. Playback accepts up to 48 same-day samples matched against the current question, such as “今天实测 14:10 告警，积压 540000 条、流入 3000 条/秒、写入 1500 条/秒”. Separate records with semicolons or newlines. Backlog is a count. Inflow and writes are rates per second. Simulations, other days, uncertain sources and incompatible units are excluded. After an unclear or conflicting unit declaration, start a new measured group with “今天实测” and mark both rates explicitly per second. There is no automatic unit conversion. Selecting a user-provided sample changes the citation in the handover and keeps the forecast origin fixed. In the same question, use a separate sentence to withdraw a time (“只撤回 14:10 的采样”), the first two groups (“前两组作废”), the last group (“仅最后一组作废”) or all earlier groups (“以上全部作废”). Groups follow the order in the question. Each “今天实测” starts a new group, which can contain several times. Withdrawing a time removes earlier readings at that time only. The group stays open for subsequent readings and a trailing unit declaration. A new reading at the same time is checked independently. Unclear corrections exclude questionable records. After a full withdrawal, label any new readings as measured today and include both per-second units. Withdrawals affect playback and handover citations for that turn. Previously downloaded images stay unchanged. Forecasting still works without samples. Copy the text or download a PNG before refreshing. Drafts stay in page memory and start fresh on retry. Quoting a scenario only places it in the composer. Sending a question or applying a real change requires a separate user action.

## Real-World Use Cases

| Use Case | Recommended Setup | Outcome |
| --- | --- | --- |
| **Engineering Group Partner** | Bind repo per group · Thread replies + topic reuse · Native thinking bubbles | `@Atlas` traces commits, debugs issues, runs tests in a clean thread; 1-click link opens the session in WorkMate. |
| **24/7 On-Call Alert Triage** | Enable **Active Listening → Alert Triage** for alert bots only | Zero noise during human discussion; P0/P1 alerts trigger a thread with mitigation & root cause. |
| **Zero-Drop Delegation Follow-Up** | Enable **Proactive Reminders + Delegation Tracking + Quiet Hours** | Quietly tracks `A @ B` commitments; checks real MR/CI/chat state and nudges only if still open. |
| **Self-Updating Team Memory** | Enable **Dreaming & Long-Term Memory** + pin key conventions | Say "remember…" once; nightly Auto-Dream consolidates lessons and verifies facts against code. |
| **Silent Daily Patrols** | Bind scheduled tasks with **Notify only on findings/errors** | Silent when healthy; sends rich cards with `@mentions` only when blockers or anomalies appear. |
| **Busy Lead Proxy Replies** | Configure **Permissions & Proxy** for a tech lead with thread continuation | Answers `@Lead` code/API questions with verified repo evidence while leaving high-risk calls to the lead. |

---

## Documentation & Development

For full system architecture, routing internals, memory/Auto-Dream design, UI guidelines, and contributor docs, see **[docs/README.md](./docs/README.md)** ([Architecture](./docs/architecture/overview.md) · [Sessions & Routing](./docs/architecture/session-management.md) · [Memory & Auto-Dream](./docs/architecture/memory-and-dreaming.md) · [Security](./SECURITY.md)).

```bash
pnpm install
pnpm build && pnpm typecheck && pnpm test && pnpm run check:privacy
```

## License

[MIT](./LICENSE)
