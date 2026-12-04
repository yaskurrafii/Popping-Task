# Taskpilot: hub + device runners, phone as remote

Date: 2026-12-04
Status: approved 2026-12-04

## Intent

Today Taskpilot is one process on one machine. It holds the board and also runs `claude -p` on folders of that same machine, and it only listens on `127.0.0.1`.

The owner works on several devices (a PC that stays on, a laptop, a phone). Folders live on the device where they were created, and each device may push to a different GitHub account. They want:

- one board they can reach from anywhere, including from their phone, to send tasks, watch agents live, answer agent questions and review results;
- every task to run **on the device that owns the folder**, with that device's Claude login and git/GitHub credentials, never on the hub;
- the hub to come back by itself after a power cut, and work that was cut off to continue.

Why the "never on the hub" rule: the owner may open Taskpilot to other people later. A hub that only coordinates, and never runs code or keeps copies of repos, is what that future needs. It also removes the "two copies of the same repo" conflict problem.

## Goals

1. **Hub** (on the PC): board, queue, task history, live logs, agent questions, review. Reachable from the phone and laptop from anywhere. Never runs `claude`, never clones repos.
2. **Runner**: a small program on each device (PC and laptop, more later). Connects out to the hub, owns that device's folders, runs tasks for them only.
3. **Phone as remote**: the existing web UI works well on a phone screen, with no app to install.
4. **Survives restarts**: hub and PC runner start at boot. A task interrupted by a power cut or reboot resumes on its own when its runner is back.
5. **Several GitHub accounts**: each runner pushes and opens PRs with its own device's credentials. The hub stores no GitHub tokens.

## Non-goals (for this version)

- Public multi-user access (accounts, per-user boards, hosting the hub online). Design must not block it, but it is not built now.
- Running a task on a device other than the folder's owner (no fallback to the PC when the laptop is off).
- The phone as a runner, or a native phone app.
- A database other than the current JSON file store.

## Anti-goals (would make this a failure even if it works)

- The hub executing agent work or holding copies of user code.
- The hub reachable from the internet without a password.
- An agent committing to or changing the default branch directly.
- A power cut leaving tasks marked "failed" when they could have resumed.

## Decided by the owner

- Architecture A: the hub lives on the PC. Each device runs its own runner. The PC also gets a runner, as a separate process, which only serves folders that are on the PC.
- A task for a laptop folder runs only on the laptop.
- The hub starts automatically when the PC boots.

## Calls made by Claude (the owner can correct these)

- **Remote access: Tailscale, over HTTPS with Tailscale Serve.** Tailscale is a private network between the owner's devices, free, with a phone app, so nothing is exposed to the public internet. The hub keeps listening on `127.0.0.1`, and `tailscale serve` publishes it to the owner's devices only, as `https://<pc-name>.<tailnet>.ts.net`, with a real certificate. HTTPS lets the session cookie be `Secure` and lets the phone install the app to the home screen as a standalone app. A configurable `HOST` stays available for setups without Tailscale.
- **Which folders a runner may connect: allowed roots.** Each runner's config has a list of allowed root folders (default: the user's home folder). Connect folder from any browser, phone included, works for git repos under those roots, and for GitHub URLs (cloned into the runner's own `workspace/`). The runner rejects any other path. That is how "only paths it registered itself" is enforced.
- **Existing tasks go to the PC runner.** Today's folders, tasks, worktrees, branches and session ids all live on the PC, under this same install folder. When the PC runner pairs for the first time, the hub assigns it every existing folder and task, and the runner adopts their worktree records. Review, Failed and Queued tasks keep working as before. Tasks that were Doing resume, following the restart rules below.
- **Hub password as a second lock.** `HUB_PASSWORD` in the hub's `.env`. A login page sets an HttpOnly session cookie. With no password set, the hub refuses to listen on anything but `127.0.0.1`.
- **Transport: plain HTTP, runner connects to hub.** No new npm dependencies (the project has none today). The runner long-polls the hub for commands and POSTs events back in batches. Devices never need an open port.
- **When the laptop is off, its tasks wait.** They stay in Queued with the note "Waiting for Laptop to come online" and start by themselves when the runner reconnects. This is the default for now; see "Notes for later".
- **Interrupted tasks resume with the same Claude session** (`claude -p --resume <sessionId>`), with a short message telling the agent it was interrupted and should check the state of its worktree before continuing.
- **Auto-start on Windows** (the owner chose: no Windows auto-logon). One-time scripts register two Task Scheduler tasks:
  - The **hub** starts **at system startup**, before anyone logs in. After a power cut, the board is reachable from the phone as soon as the PC is up.
  - **Runners** (PC and laptop) start **at user log-on**, so the Claude login and Git Credential Manager work as usual. Until the owner logs in to the PC, the PC device shows "Offline: waiting for you to log in on PC" and its tasks wait. They resume by themselves after log-on.
  - The owner sets "Restore on AC power loss = On" in the BIOS so the PC turns on when power returns.

## Design

### Parts

```
Phone / laptop browser ──HTTPS-less HTTP over Tailscale──► Hub (PC)
                                                             ▲   ▲
                       long-poll commands / POST events      │   │
                                              Runner "PC" ───┘   └─── Runner "Laptop"
                                              (PC folders)            (laptop folders)
```

**Hub** (`server/`): everything in the current `server/index.js` and `store.js`, plus the UI from `web/`. It loses all process, git and GitHub code. `runner.js`, `git.js`, `github.js` and `mcp-ask.js` move to the runner side.

**Runner** (new `runner/` folder, started with `start-runner.cmd` or `node runner/index.js`): keeps the current task-running code (`claude -p` with stream-json, worktrees, commit, push, PR, `ask_user` MCP server, stuck detection data, nudge, requeue, approve/merge) and its own small config file (`runner/config.json`, git-ignored): hub URL, device name, runner token, `MAX_CONCURRENT`, optional `GITHUB_TOKEN`, `CLAUDE_BIN`.

### Devices and pairing

- The hub has a **Devices** list: name, online/offline, last seen, running count, Claude login OK or not.
- **Add device** in the UI creates a one-time pairing code (expires in 10 minutes). The first time a runner starts with no config, it asks for the hub URL and the code, trades the code for a long-lived runner token, and saves it.
- A runner is **online** while it has an open long-poll or posted within the last 30 seconds.
- Removing a device revokes its token. Its folders stay on the board but are marked "device removed" and cannot get new tasks.

### Folders

- Each folder belongs to exactly one device (`folder.deviceId`).
- **Connect folder** now asks which device first (only online devices can be picked). The path or GitHub URL is sent to that runner, which validates it (git repo, has commits) or clones it into its own `workspace/`, and reports back the name, remote, GitHub owner/repo, and default branch. If the runner is offline the hub says so and does not add the folder.
- A board can mix folders from different devices.
- A task whose folders are on **different devices is rejected** with a clear message ("pick folders from one device"), since one agent run happens on one machine.

### Task flow

1. Task created in the hub → status `queue`, with `deviceId` from its folders.
2. The hub hands the task to that device's runner when the runner is online and has a free slot. Offline device → the card shows "Waiting for <device>".
3. The runner runs it exactly as today and streams events (log lines, plan/todos, progress, files changed, question asked, summary, cost, PR/compare URL, status changes) to the hub.
4. The user acts from any browser (answer, nudge, requeue, ask for changes, approve, delete). The hub queues the command for the runner. If the runner is offline, the button is disabled with "Laptop is offline", except **Delete**, which removes the task from the board and leaves a cleanup command queued for the runner.
5. `ask_user` now talks to the local runner, which forwards the question to the hub and the answer back.

The hub is the source of truth for task data. The runner keeps a small local record (task id → session id, worktree paths, branch) so it can resume and clean up on its own after a restart.

### Restarts and power cuts

- **Hub restarts:** tasks stay as they are. Runners keep retrying with backoff, reconnect, and re-send events the hub hasn't acknowledged (events carry a per-task sequence number, so duplicates are dropped).
- **Runner restarts while a task was running:** on start it finds its unfinished tasks and resumes each with `--resume`. If resume is impossible (no session id, worktree gone), the task goes to `failed` with the reason, and Retry works as today.
- **Stuck detection** stays as it is (no activity for `STUCK_AFTER_SEC`). A task whose runner went offline mid-run shows "Laptop went offline" instead of "may be stuck".

### Claude usage limit and lost connections (asked for by the owner)

None of these cases should turn a task into "failed" if it can carry on later. Each gets its own visible state on the card and in the popup, so from the phone the owner can tell "waiting for a reason" apart from "stuck" or "broken".

**Claude usage limit reached** (subscription limit or API rate limit):
- The runner recognizes the limit from the `claude -p` output. That means the `result` event, error text, or exit status saying the usage limit was hit, plus the reset time when one is given. Keep the patterns in one place, with tests built from real captured samples, because the wording can change.
- The task becomes **Paused: usage limit**, not failed. The card shows an amber note: "Claude limit reached on Laptop, resumes at 15:00".
- The limit belongs to that device's Claude login, so the runner **stops starting new tasks** on that device until the reset. Queued tasks show "Waiting for the Claude limit to reset".
- At the reset time (plus a short margin), the runner resumes paused tasks one by one with `--resume`, telling the agent it was paused and should check its worktree. With no reset time given, it tries again every 15 minutes with a cheap check before resuming real work.
- Buttons: **Resume now** (try right away) and **Move back to queue**.
- The hub header shows a device-level banner: "Laptop: Claude limit reached, resumes 15:00".

**Runner loses internet while the agent is working** (cannot reach Claude):
- Short drops are retried inside `claude` itself. If `claude` gives up and exits with a network or server error (connection refused or reset, timeouts, overloaded or 5xx), the task becomes **Reconnecting**, not failed.
- The runner waits until it can reach the Claude API again (cheap check, back-off 30 s → 1 → 2 → 5 min, then every 5 min). Then it resumes with `--resume`, telling the agent the connection dropped.
- After 6 hours, or 5 resumes in a row that each die within 2 minutes, the task goes to **Failed** with the reason. Retry works as today.
- If the connection drops during commit or push, only that step is retried. The agent is not run again.

**Runner loses its connection to the hub** (the agent itself can still reach Claude):
- The agent keeps working. The runner writes events to a small outbox on disk and sends them when the hub is reachable again (see "Restarts and power cuts").
- An `ask_user` question waits until it reaches the hub. The agent keeps waiting as it does today.
- On the board, that device shows "Offline · last seen 2 min ago", and its running tasks show "Laptop went offline, still working locally".
- Commands sent from the phone while the device is offline are refused with a clear message (except Delete, as described above), so nothing gets silently lost.

### Phone UI

Same web app, made comfortable on a narrow screen:

- Header shows the devices with an online dot, plus the "questions waiting" badge.
- Board list in a menu. Columns stack as tabs ("Queued · Working · Review · Done") instead of side-by-side.
- The task popup becomes full-screen with large answer buttons. Answering a question takes one tap plus Send.
- A web-app manifest and a minimal service worker, so the app can be installed to the home screen. This works because the hub is served over HTTPS. No push notifications in this version.

### Security

- The hub checks the session cookie on every UI/API route and the runner token on every runner route.
- A runner only acts on folders and tasks the hub assigned to it, and only on paths it registered itself. It never accepts arbitrary paths or commands from the hub.
- Logs still contain command lines and snippets of output, so the hub does see some code text. That is acceptable for single-owner use and noted for public use.

### Moving existing data

Today's `data/db.json` folders and tasks have no device. Until the PC runner pairs, the new hub shows them as "Needs a device". After it pairs, they are assigned to the PC runner, as described in "Calls made by Claude".

## Left to the builder

- Exact endpoint names, event and command formats, and the long-poll timeout.
- How the runner config is created (prompt in the terminal vs. a small setup page).
- How sessions are stored in the hub (in-memory map vs. the JSON store).
- Scripts for Task Scheduler registration and their exact options.
- Tests: at least the pairing flow, task hand-off when a runner comes online, event replay after a hub restart, resume after a runner restart, usage-limit pause and timed resume, and reconnect after a network drop.

## Notes for later (decided to revisit, not build now)

- **Laptop off:** tasks wait for now. Revisit whether some tasks should run elsewhere when the owning device is off (that would bring back copies of repos and merge conflicts).
- **Public access:** user accounts and per-user boards, hub on a VPS with HTTPS, pairing runners per user, not storing command output on the hub, rate limits.
- **Database:** JSON is fine for one owner. Revisit SQLite (built into Node) if history grows, with storage usage shown in the UI and old logs pruned.
