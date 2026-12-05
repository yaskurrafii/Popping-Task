# Taskpilot

A task board for AI coding agents. You write a task, Claude Code (`claude -p`) does it in your git repos, and you follow every step live on the board.

- **Boards** group folders. A **folder** is a local git repo (or a GitHub URL that Taskpilot clones). The same folder can be on several boards.
- Each task runs in its own **git worktree** on a new branch (`taskpilot/t-12-...`), so your own checkout is never touched.
- When the agent finishes, Taskpilot **commits and pushes the branch to each folder's own repo**, and opens a pull request if you set a GitHub token.
- The task popup shows what the agent is doing right now, its plan, the files it changed, and the full activity log.
- If the agent goes quiet for 3 minutes, the task is flagged **may be stuck**, with **Nudge** and **Move back to queue**.
- If the agent needs a decision, it asks you through an `ask_user` tool. The task turns **purple**, and the agent waits until you answer in the popup.

## Hub and runners

Taskpilot has two parts:

- **The hub** (`server/` + `web/`) holds the boards, tasks and activity log and serves the web UI. It never touches your repos. Run one hub, usually on your PC.
- **Runners** (`runner/`) run on each machine that has repos. A runner connects out to the hub, receives tasks, runs `claude -p` in git worktrees, pushes branches and opens pull requests. Every folder you connect belongs to one device, and a task runs on the device that owns its folders.

You can run the hub and a runner on the same PC, and add a runner on a laptop later.

## Requirements

- Node.js 20.3 or newer
- Git
- [Claude Code](https://docs.claude.com/en/docs/claude-code) installed **and logged in** on every machine that runs a runner. Run `claude` once in a terminal and log in. Check with `claude auth status`.

## Run it

```bash
git clone https://github.com/yaskurrafii/Popping-Task.git
cd Popping-Task
npm run hub        # terminal 1: the hub, http://localhost:4321
npm run runner     # terminal 2: a runner on this machine
```

On Windows you can also double-click `start-hub.cmd` and `start-runner.cmd`. Use them (or `npm.cmd run hub`, or `node server/index.js`) if PowerShell says "running scripts is disabled on this system" when you type `npm`.

There are no npm dependencies. Hub settings go in `.env` (copy `.env.example`): `PORT` (default 4321), `HOST` (default `127.0.0.1`), `HUB_PASSWORD` (required if `HOST` is anything else, and recommended for phone access) and `STUCK_AFTER_SEC` (seconds without activity before a task is flagged as stuck, default 180).

## Run the hub with Docker

The hub can also run in Docker as two containers: `api` (the hub, Node) and `web` (nginx serving the UI and forwarding `/api` and `/runner` to `api`). Runners stay outside Docker, because they work in your repos with your `claude` and git logins.

1. Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) and turn on **Start Docker Desktop when you sign in**.
2. Create `.env` in the project folder (copy `.env.example`) and set `HUB_PASSWORD`. It is required here: inside Docker the hub listens on all interfaces.
3. Start it:

```powershell
docker compose up -d --build
```

Open http://localhost:4321 and log in. The port is bound to `127.0.0.1` only; phones and other devices reach it through `tailscale serve --bg 4321` as below. Runners on this PC use `http://localhost:4321` as their hub URL.

- `docker compose logs -f api` follows the hub log. `docker compose down` stops it; boards and tasks stay in the `taskpilot-data` volume. After `git pull`, run `docker compose up -d --build` again.
- Both containers restart by themselves (`restart: unless-stopped`), so after a power cut they come back when Docker Desktop starts, which is when you log in to Windows. With Docker you don't need `install-autostart.ps1 -Role hub`; keep `-Role runner`.
- Data from an earlier native hub (`data/db.json`) is not copied in automatically. To move it: `docker compose cp data/db.json api:/app/data/db.json`, then `docker compose restart api`.

## Pair a device

**Pair the PC's runner first.** The first device to pair takes over your existing folders and tasks (see below).

1. Open the hub in your browser, go to **Devices** and click **Add device**. You get a one-time pairing code that expires in 10 minutes.
2. On the machine you want to add, start the runner (`start-runner.cmd` or `npm run runner`). The first time, it asks for the hub URL (for example `http://localhost:4321`, or the phone address below), the pairing code and a device name.
3. The runner saves a token in `runner/config.json` (git-ignored) and connects. The device shows as online. Run `node runner/index.js --pair` to pair again: the device keeps its id, so its folders and tasks stay with it (this also brings back a device that was removed by mistake).

If you already used Taskpilot before the hub/runner split, the first device you pair takes over your existing folders and tasks, so pair the PC first. Its runner keeps using the old worktrees: tasks in review can still be approved, given changes or deleted. The old runner settings in `.env` (`GITHUB_TOKEN`, `MAX_CONCURRENT`, `CLAUDE_BIN`, `CLAUDE_ALLOWED_TOOLS`) are copied into `runner/config.json` when it is first created.

If a device's folders ended up on the wrong device (for example you reinstalled a runner and paired it as a new device), an offline device's row in **Devices** has a **Move to…** menu that hands all its folders and tasks to another device. For a removed device, call the API: `POST /api/devices/<old device id>/move-to` with the JSON body `{"targetDeviceId": "<new device id>"}` (ids are in `GET /api/devices`; send `Content-Type: application/json`). Tasks that were running on the old device stop; **Retry** runs them on the new one.

Only one runner can run per install folder: a second one exits with "Another Taskpilot runner is already running on this device".

### Runner settings

`runner/config.json` is created by pairing. These keys can be edited by hand (restart the runner afterwards):

| Key | What it does |
|---|---|
| `hubUrl`, `deviceName`, `token`, `deviceId` | Set by pairing. Keep `token` private. |
| `maxConcurrent` | How many agents run at once on this device (default 2). |
| `allowedRoots` | Folders the hub may connect or clone into on this device (default: your user home folder). |
| `githubToken` | Optional. Opens and merges pull requests. Fine-grained token with **Pull requests** and **Contents** read/write on your repos. Without it, branches are still pushed and you get a "Create pull request" link. |
| `claude` | `{ "bin": "claude", "prefixArgs": [] }`. Set `bin` to the full path if `claude` is not on your PATH. |
| `allowedTools` | Tools the agent may use without asking. `null` means the default: file tools, Bash, TodoWrite and `ask_user`. git commit/push are always blocked. |

## Use it from your phone

The hub listens on `127.0.0.1` only. [Tailscale](https://tailscale.com) gives your phone a private HTTPS address to it without opening your PC to the internet.

1. Install Tailscale on the PC and on the phone and sign in to the same account.
2. Set `HUB_PASSWORD` in `.env` and restart the hub. Do this **before** `tailscale serve`: without a password the hub answers only requests addressed to `localhost`, and refuses requests that come through Tailscale.
3. On the PC run `tailscale serve --bg 4321`.
4. On the phone open `https://<pc>.<tailnet>.ts.net` and log in.
5. Use the browser's **Add to Home Screen** to install it as an app.

Runners on other machines use that same `https://...ts.net` address as their hub URL, so those machines need Tailscale installed and signed in to the same account.

## Start automatically

Two scripts, run from PowerShell in the project folder (add `-Remove` to undo, `-DryRun` to only print what would be registered). Running a script again replaces the existing task. `-Role hub` must be run in PowerShell **as administrator** (right-click PowerShell, Run as administrator); `-Role runner` does not need it.

```powershell
.\scripts\install-autostart.ps1 -Role hub      # task "Taskpilot Hub": starts at boot, asks once for your Windows password
.\scripts\install-autostart.ps1 -Role runner   # task "Taskpilot Runner": starts when you log in
```

Both restart the process up to 3 times, a minute apart, if it crashes. If PowerShell blocks the script, run it with `powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Role hub`. Pair the runner once with `start-runner.cmd` before installing its task, because a scheduled task cannot answer the pairing prompt.

To bring everything back after a power cut, also set the PC's BIOS/UEFI option **Restore on AC power loss = On** (the name varies: "AC Back", "After Power Loss"). The hub is then up at boot, so the board is reachable from your phone. The runner starts when you log in, and until then tasks for that device wait ("Waiting for <device> to come online"). Once you log in, they start and tasks that were running resume from their saved session.

## When Claude hits its limit or the network drops

- **Usage limit:** the runner pauses, the UI shows the device as paused, and the waiting tasks resume by themselves when the limit resets. Nothing is lost.
- **Network drop:** agents pause until the internet is back. If only the hub is unreachable, the runner keeps working and stores events locally, then sends them when the connection returns so the board catches up.
- **Runner or PC restarts:** tasks that were running are resumed from their saved session.
- **Device offline:** its cards show "Waiting for <device>". You can still delete a task; the cleanup waits for the device.

## How a task runs

1. **Send to agent** puts the task in **Queued**. It starts when an agent slot is free, or when you click **Start now**.
2. Taskpilot creates a worktree for each repo the task touches and runs:
   `claude -p --output-format stream-json --permission-mode acceptEdits ...`
   The agent may only change files in the task's folders. It cannot commit, push, or switch branches itself.
3. Every tool call (read, edit, command, plan update) becomes a line in the activity log.
4. When the agent is done, Taskpilot commits, pushes, and opens a PR, and the task moves to **Needs your review**.
5. Review the PR. Then click **Approve**: if the device has a `githubToken` in `runner/config.json`, the runner merges the pull request. Otherwise the task is marked done, and the log and the pull request link remind you to merge it on GitHub yourself. To send the agent back to work on the same branch, write in **Ask for changes** and click **Send to agent**.

## Project layout

```
server/   Hub: API, live updates, devices and pairing, scheduling
runner/   Runner: runs claude -p, git and GitHub on each device
web/      Frontend: index.html, app.css, app.js (served by the hub)
```

## Safety notes

- The agent runs on your machine with your Claude Code login, and may run shell commands (`Bash`) inside the task worktree. Only give it repos you are fine with an agent changing. To limit this, set `allowedTools` in `runner/config.json`.
- The hub listens on `127.0.0.1` only unless you set `HOST`, which then requires `HUB_PASSWORD`.
- **Anyone with the hub password can make agents run commands on every paired device.** Treat it like the password of those machines, and use a long one.
- Without a password, the hub answers only requests addressed to `localhost` (other web pages cannot reach it through your browser), and every change must be sent as JSON.
- The hub stores data in `data/db.json`. Each runner keeps its state in `runner/data/`, cloned repos in `runner/workspace/` and worktrees in `runner/.taskpilot/`. All are git-ignored.
