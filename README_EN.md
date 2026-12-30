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

> **WorkMate** turns local coding agents (**Claude Code, Codex, Antigravity, TRAE CLI**) into 24/7 embedded **digital partners** for your team, unified under dedicated top-level views (**Console, Observatory, Automation, Memory, Tasks**) and connected to team chat via zero-public-server channel adapters (starting with official Feishu/Lark WebSocket long connections).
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

## WorkMate Pages (experimental, off by default)

Enable **WorkMate Pages** in the partner’s experimental settings. Direct chats use the partner default. Under **Group settings → Experimental**, choose **Follow partner** (the default), **On** or **Off** for each partner and group. Group admission and session permissions still apply. Disabling Pages suspends links and Web interactions while keeping delivered text visible. Re-enabling restores unexpired answers with unchanged bindings.

Send `/page Help me practice binary search`, start with `交互页：` or `交互演示：`, or ask naturally. When an answer combining multiple questions includes interactive content, WorkMate sends the full text and footer without publishing a page or linking to the session. Feishu receives the full answer as a card or rich-text post, with the configured footer. Only the last part of a long answer includes **打开交互页** (Open interactive page) and the footer. Supported desktop clients open the chat sidebar. Mobile clients open the same answer. Configure a root URL reachable from the client. If generation fails or the URL is unusable, the text remains available.

**Preflight** checks for incomplete or duplicate pages, private content, unsafe code, obvious blank pages and missing interactions. WorkMate can remove a redundant SVG namespace or a simple CSS comment, or rename an unambiguous local `top` constant. It checks the result again after one repair pass. A rejected page leaves the text and a short explanation. An uncertain receipt never triggers a duplicate send.

Run `workmate page check < reply.md` offline with public text followed by a single final `workmate-page` fence. The command reports repairs or actionable errors without executing the script. It follows common startup calls to check initial canvas drawing and event bindings, and matches CSS controls to their targets. Dynamic calls and complex selectors may go unrecognized. Verify the initial view and interactions in a browser.

**Try finished parts while the page is still being written.** Once all choices and their results are ready, select an option to compare outcomes. Supported sliders update a number and a linear proportion. Incomplete radio groups, script-dependent dropdowns and sliders without valid preview settings wait for the final page. Complex calculations and script-dependent readings wait for the final page. If styles exceed the preview check budget, the last verified frame stays visible until another frame passes or the final page is ready. Drafts run no generated scripts and send no input back. After your first input, the preview stops reporting size changes. Scroll inside the frame to see longer content.

**Feishu sidebar previews** require a separate **生成时实时预览** (Live preview) setting. It defaults to off. Direct chats use the partner setting, and groups can override it under **Experimental**. Turning it on shares work in progress with the recipients of that answer. Previews require Pages and card replies, a single question from a person in a new session, and a confirmed source and audience. Existing sessions, combined questions, quotes, images and private memories use the usual reply flow.

- Send `/page` with a question to open the sidebar early. For natural questions, WorkMate waits for the first validated frame. Text-only answers to natural questions get no preview card.
- The preview card disables forwarding, and the sidebar offers no copy or export actions. When the preview clears, return to the original chat. WorkMate updates the card with the answer or the first part of a long reply. Open the final page from the last part. It requires separate authorization and starts with the default values. The preview link and inputs do not carry over.
- Previews last up to two minutes. Hiding the sidebar or losing the connection clears the preview. Reconnecting requires a fresh access check. When any partner in the group receives a recall for the question, reply target or preview card, the preview ends immediately. A late receipt or a restart cannot cause the withdrawn page or its accompanying reply to be sent again. Direct chat recalls apply only to the original partner and chat.

**Web chat previews** work independently of the Feishu preview setting. With Pages enabled, owners who can send prompts can try the draft. Read-only visitors receive no drafts. The final page runs its script only after delivery of the last segment and a fresh access check. Valid inputs carry over only if the preview stayed open during the same generation attempt. Retrying, interrupting the answer or losing access clears the preview. Once the turn ends, reconnecting or retrying requires fresh authorization. No old draft appears while access is pending.

**Final links share only one answer.** Anyone with the link can open and forward that page. It grants no access to the session, drafts or future answers. Existing follow links retain their original permissions and expiration. Single-answer links expire within seven days, with up to 1,000 answers per instance. If any partner in the group receives a recall for the question, the reply target or any part of the answer, delivery stops and the page expires. When a quote is recalled before submission, WorkMate removes the quoted text and images and keeps your question. Each submission or mid-turn update can include up to 10 images. Your own images take priority over quoted and recent context images.

Scripts on the final page run locally in a network-isolated browser frame. Inputs stay on your device. Switching between light and dark themes preserves the current state. Reload or use the corner menu to reset the page. The sidebar can copy the final link to this answer. WorkMate checks access periodically and clears the page on revocation or expiry. Legacy pages show saved, read-only snapshots.

Legacy backlog forecasts appear only under completed answers. Owners with permission to use the original session can view the original forecast and verified samples when the conversation scope matches. These values are read-only. Losing access leaves only the text answer.

## Real-World Use Cases

| Use Case | Recommended Setup | Outcome |
| --- | --- | --- |
| **Engineering Group Partner** | Bind repo per group · Thread replies + topic reuse · Native thinking bubbles | `@Atlas` traces commits, debugs issues, runs tests in a clean thread; 1-click link opens the session in WorkMate. |
| **24/7 On-Call Alert Triage** | Enable **Active Listening → Alert Triage** for alert bots only | Zero noise during human discussion; P0/P1 alerts trigger a thread with mitigation & root cause. |
| **Zero-Drop Delegation Follow-Up** | Enable **Proactive Reminders + Delegation Tracking + Quiet Hours** | Quietly tracks `A @ B` commitments; checks real MR/CI/chat state and nudges only if still open. |
| **Tasks** | Open **Tasks** below **Memory** | View tasks by status or switch to a list ordered by last update. Open a task to handle questions and approvals that previously appeared in the Observatory. Answering a question does not close the thread. |
| **Group task tab** | Enable the group tab with a non-loopback service URL | Existing tabs switch to the read-only group view. Members can search tasks and open authorized links. The tab omits question and approval content and leaves the pinned card in place. |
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
