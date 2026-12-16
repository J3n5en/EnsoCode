<p align="center">
  <img src="build/icons/256x256.png" width="120" alt="EnsoCode" />
</p>

<h1 align="center">EnsoCode</h1>

<p align="center">
  <b>One Developer. An Entire Fleet of Autonomous Coding Agents.</b>
</p>

<p align="center">
  <a href="https://github.com/J3n5en/EnsoCode/releases/latest"><b>Download</b></a>
  ·
  <a href="https://enso.j3.do/">Website</a>
  ·
  <a href="https://t.me/EnsoAI_news">News</a>
  ·
  <a href="https://t.me/EnsoCode_Official">Community</a>
  ·
  <a href="README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="https://github.com/J3n5en/EnsoCode/releases/latest"><img src="https://img.shields.io/github/v/release/J3n5en/EnsoCode?label=release" alt="Latest release" /></a>
  <a href="https://github.com/J3n5en/EnsoCode/releases"><img src="https://img.shields.io/github/downloads/J3n5en/EnsoCode/total?label=downloads" alt="Downloads" /></a>
  <a href="https://github.com/J3n5en/EnsoCode/stargazers"><img src="https://img.shields.io/github/stars/J3n5en/EnsoCode?style=flat&label=stars" alt="Stars" /></a>
  <img src="https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-555?style=flat-square" alt="macOS, Windows, Linux" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0--only-blue" alt="AGPL-3.0-only" /></a>
</p>

<p align="center">
  <img src="docs/readme/chat.jpg" alt="EnsoCode desktop workspace and mobile companion" width="920" />
</p>
<p align="center"><sub>Same session on two screens: desktop workbench and phone companion.</sub></p>

> Cart discounts need an urgent change, slow-query alerts are firing, and the design-system buttons still need padding. Pin three repos in the sidebar, give each task its own session, and let agents work in parallel. Diffs, terminals, and milestones land on the timeline while you review.
> Step away without losing the thread: approvals and turns stream to your phone over an end-to-end encrypted link.

---

## Why EnsoCode

EnsoCode is a local-first desktop agent workbench on Electron, powered by the [pi](https://github.com/earendil-works/pi) coding agent harness. It is built to **orchestrate, supervise, and collaborate with a team of specialized agents** — not to answer one prompt at a time.

- **Task isolation**: Repos stay in the sidebar. One conversation per task. Same-repo parallelism can opt into Git worktrees (`enso/*`) so working trees do not collide.
- **Hierarchical dispatch**: Short, self-contained work goes to **Subagents** (isolated context, report, then exit). Multi-step collaboration goes to **Coworkers** (own tab, lasting memory, you can jump in anytime).
- **Review in the stream**: Diffs sit in the timeline. Four approval modes (Supervised, Auto-accept edits, Full access, Assistant approval), plus Git checkpoints with one-click rewind.
- **Desk-free continuity**: Pair a PWA phone companion with a QR code. End-to-end encryption; the relay forwards ciphertext only.
- **Remote work**: Native SSH projects, or pair another EnsoCode desktop as a remote node.
- **Bring what you already have**: Import local Claude Code, Codex, and Cursor configs, keys, MCP servers, and session history.

---

## From install to first review

1. **Download** the latest build from [GitHub Releases](https://github.com/J3n5en/EnsoCode/releases/latest).
2. **Connect a model** in Settings — or import providers from Claude Code, Codex, or Cursor.
3. **Pin a project** in the sidebar.
4. **Start a session.** Dispatch Subagents for one-shot work, or hire a Coworker for a longer thread.
5. **Review the result.** Inspect diffs, change the approval level, rewind a checkpoint if needed.

No EnsoCode account. Model traffic goes to the provider you configured.

### Connect Qoder

Choose **Qoder-CN** (China) or **Qoder** (global) in the provider wizard in Settings, then sign in to your subscription account.
For China, create a Personal Access Token (PAT) on the [Qoder-CN integrations page](https://qoder.com.cn/account/integrations).
For global accounts, use a PAT from the [Qoder integrations page](https://qoder.com/account/integrations), or leave the token prompt empty to sign in through your browser.
The two regions manage accounts separately and can fetch their respective model catalogs after login.

---

## Core capabilities

### 1. Multi-task orchestration

| Mode | What it does |
| :--- | :--- |
| **Projects & sessions** | Several local repos in the sidebar. Each conversation has its own timeline, model, preset, pin, and archive state. |
| **Git worktree isolation** | Work on the main copy by default, or switch to an `enso/*` worktree for parallel branches. A [`.worktreeinclude`](docs/worktree-include.md) file brings ignored local files such as `.env` along. |
| **Subagents** | One-shot workers (`scout`, `tester`, `reviewer`, `worker`, …) in isolated context. They return a report and exit. |
| **Coworkers** | Long-lived peers in their own tabs. Watch, steer, or chat without stuffing the parent context. |
| **Background processes** | Dev servers, watchers, and long builds sit as live capsules above the composer. |

### 2. Review, safety, checkpoints

| Feature | What it does |
| :--- | :--- |
| **Embedded diffs** | Reads, patches, and edits expand in the stream or the side panel. |
| **Four approval modes** | Supervised, Auto-accept edits, Full access, or Assistant approval, where a model you set in Settings reviews each action first. Switchable while a session runs. |
| **Git checkpoints** | Lightweight snapshots in `refs/enso-checkpoints` (up to 50 per session) before destructive writes. |

### 3. Plan mode and plan review

Plan mode switches the agent to read-only research. It reads the code, hands you a written plan through the `submit_plan` tool, and waits for your review. While it plans, EnsoCode rejects editing tools such as `edit`, `write`, and `apply_patch`. Shell commands and MCP tools still follow the session's approval mode. The agent is told not to change anything with them, but EnsoCode does not block them.

Turn it on with the **Plan** toggle in the composer toolbar. By default the toggle sits in the **More toolbar buttons** (⋯) menu, where you can pin it to the toolbar. You can also type `/plan` to turn plan mode on, `/plan <task>` to turn it on and send the task, or `/plan off` to turn it off. The toggle and `/plan` need the **Plan mode** built-in tool. It is on by default, under Settings → Built-in tools → Collaboration & planning → Plan mode. There is no keyboard shortcut.

A **Plan awaiting approval** bar appears above the composer while a plan waits, with the plan text inline.

| Control | What it does |
| :--- | :--- |
| **Request changes** | Opens a text box under the plan. Write what should change, then press **Send feedback**, or press ⌘+Enter (Ctrl+Enter on Windows and Linux). Repeat as often as needed. The agent stays in plan mode and is told to submit a complete revised plan, not a patch. |
| **Approve and execute** | Accepts the plan, turns plan mode off, and starts the work. The arrow beside it approves with an approval mode you pick. That pick becomes the session's approval mode and stays after the plan ends. |
| **Discard and exit plan mode** | Drops the plan and leaves plan mode. |

Keep these limits in mind.

- Feedback cannot be recalled. Sending it closes the review bar, and the agent starts revising at once.
- The plan body is read-only, so there is no line-by-line editing. Ask for changes instead.
- Feedback must be non-empty and at most 8,192 characters. The limit counts characters, not bytes. Past the limit, **Send feedback** is disabled and a hint under the box states the limit.
- A normal message sent while a plan waits discards that plan, with no warning in the UI. The agent keeps planning with your message and submits a new plan. Use **Request changes** when you mean to revise.

Approval ends the review. While the agent works, an **Executing plan** bar above the composer shows the plan title, and its only control is ✕ (**Finish plan**). ✕ marks the plan finished and closes the bar. It does not stop the agent. Messages you send now are ordinary follow-ups and do not start a new plan. To get a fresh plan, turn plan mode back on with the **Plan** toggle or `/plan` and say what should change.

### 4. Keep a long task moving

| Feature | What it does |
| :--- | :--- |
| **Goal tracking (`/goal`)** | Pin the outcome. The agent drives up to 25 auto-turns; pause or resume anytime. |
| **Steer & queue** | Queue follow-ups while it runs; edit or drop them, or interrupt immediately. |
| **Transient retries** | Network blips and provider 5xx retry with a visible countdown. |
| **Dockable side panel** | Files, session changes, split terminals, and an embedded browser. |

<p align="center">
  <img src="docs/readme/split-workbench.png" alt="Side panel showing session changes next to the conversation" width="920" />
</p>
<p align="center"><sub>Files, Changes, Terminal, and Browser stay next to the conversation.</sub></p>

### 5. Phone companion and remote nodes

- **Phone companion**: Scan a QR code. Review history, approve, answer questions, steer. Relay sees ciphertext only.
- **Desktop remote node**: Pair two EnsoCode machines and operate sessions that live on the other desk.
- **SSH projects**: Run against a remote tree over SSH without mirroring the repo locally.
- **Self-hosted server**: Run the host on your own Linux or macOS box. Queued messages and goals keep running after every client is closed; pair a phone or browser to use it. See [Headless server](#headless-server).

<p align="center">
  <img src="docs/readme/phone.png" alt="QR pairing for the phone companion" width="920" />
</p>
<p align="center"><sub>Pair in seconds. Encryption keys stay on the devices.</sub></p>

### 6. Extensibility

| Feature | What it does |
| :--- | :--- |
| **Skills, MCP, slash, `@`** | `/skill:` pills, `@` file and session autocomplete, multi-server MCP. |
| **Runtime presets** | Bundle model policy, skills, MCP, and system prompt. |
| **Import** | Scan local Claude Code, Codex, and Cursor setups; import keys, skills, MCP, instructions, and history. |
| **Appearance** | Built-in and plugin themes, accent color, user.css, Ghostty terminal palettes, light/dark, background image, glass opacity. |
| **Status line** | Tokens, cost, elapsed time, context use, coworker count, approval mode. |

<p align="center">
  <img src="docs/readme/appearance.png" alt="Appearance settings: theme gallery and personalization" width="920" />
</p>
<p align="center"><sub>Built-in and plugin themes, accent color, and user.css.</sub></p>

---

## Local-first, precisely

Local-first does not mean “never touches the network.”

| Data | Where it goes |
| :--- | :--- |
| Conversations | Local JSONL on this machine |
| Settings | Local app data |
| API keys | Local settings (Main process). Not sent to the phone catalog |
| Pairing secrets | OS encrypted storage when available |
| SSH passwords | System keychain |
| EnsoCode telemetry | None |
| Model requests | Direct to the provider or endpoint you configure |
| Phone / remote node | Optional. Default relay forwards **ciphertext only**; same LAN can connect directly |
| Self-hosted server | Optional. Conversations and settings stay on that machine (default `~/.enso-server`) |

There is no EnsoCode account and no Enso-hosted model proxy. If you use a remote model, that provider receives the context for the request under its own policy. The phone companion is optional; skip pairing and nothing leaves the desktop except model calls you make.

---

## Download

**[Download the latest release →](https://github.com/J3n5en/EnsoCode/releases/latest)**

| Platform | Package |
| :--- | :--- |
| macOS | `.dmg` (Apple Silicon / Intel) |
| Windows | `EnsoCode-Setup-<version>.exe` |
| Linux | `.AppImage` / `.deb` |

### Headless server

[`@ensocode/server`](https://www.npmjs.com/package/@ensocode/server) is the EnsoCode host without a UI. It runs the agents itself; it is not the phone relay, which only forwards ciphertext. Requires Node.js 22+.

```bash
npm i -g @ensocode/server
enso-server config   # optional: choose how clients connect
enso-server start
enso-server pair     # in another terminal: scan the QR code or open the link
```

`enso-server service install` registers a systemd service (Linux only: starts on boot, restarts on crash). Full command list: [scripts/server-package/README.md](scripts/server-package/README.md).

Beta builds: `npm i -g @ensocode/server@beta`; or switch the update channel in the web settings / `enso-server update --channel beta`.

- On a fresh install, projects and the model catalog appear once the full (browser) desk connects and pushes them. After that the phone works on its own; after a restart the host uses the last pushed snapshot.
- No desktop control, built-in browser, tray, or system notifications on the server.
- The browser desk needs https or localhost.
- Data stays on that machine (default `~/.enso-server`). No EnsoCode account.

---

## Development

<details>
<summary><strong>Run EnsoCode from source</strong></summary>

<br />

**Requirements:** Node.js `>= 22`, [pnpm](https://pnpm.io) `>= 10`.

```bash
pnpm install
pnpm dev
```

```bash
pnpm build:mac    # .dmg / .zip
pnpm build:win    # .exe
pnpm build:linux  # .AppImage / .deb
```

```bash
pnpm typecheck
pnpm lint
pnpm test
```

Headless one-shot runs (eval containers, no window) are documented in [docs/enso-server-run.md](docs/enso-server-run.md):

```bash
pnpm build:server:bundle
node out/server/index.js run --prompt "..." --cwd . --output-format json
```

</details>

<details>
<summary><strong>Self-host the phone relay</strong></summary>

<br />

The public default is `https://enso-relay.j3.do`. To run your own, see [packages/relay/README.md](packages/relay/README.md):

- **Cloudflare Worker** (recommended): `pnpm --filter @enso/relay release`.
- **Docker**: `docker run -d -p 8787:8787 -v enso-relay:/data ghcr.io/j3n5en/enso-relay:latest` — public image, no login needed, `linux/amd64` and `linux/arm64`.
- **Go binary**: download `enso-relay-linux-amd64` / `enso-relay-linux-arm64` from the GitHub Release, `chmod +x`, run it.

Point **Settings → Devices → Relay URL** at your instance.

iOS app push (APNs), QUIC, and why self-signed builds get no push: [docs/self-host-relay.md](docs/self-host-relay.md) (Chinese).

</details>

---

## Links

- Website: [enso.j3.do](https://enso.j3.do/)
- Releases: [github.com/J3n5en/EnsoCode/releases](https://github.com/J3n5en/EnsoCode/releases/latest)
- News: [t.me/EnsoAI_news](https://t.me/EnsoAI_news)
- Community: [t.me/EnsoCode_Official](https://t.me/EnsoCode_Official)

---

## Community

- [Linux.Do](https://linux.do/) — Share, discuss, and follow development with the community.

---

## License

GNU AGPL-3.0-only, with an additional permission for separately distributed plugins, extensions and skills. See [LICENSE](LICENSE).


