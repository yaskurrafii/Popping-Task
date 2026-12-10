# Taskpilot

A task board for AI coding agents. You write a task, Claude Code (`claude -p`) does it in your git repos, and you follow every step live on the board.

- A **board** belongs to one PC or laptop and groups folders on it. A **folder** is a local git repo (or a GitHub URL that Taskpilot clones). The same folder can be on several boards of that device.
- Each task runs in its own **git worktree** on a new branch (`taskpilot/t-12-...`), so your own checkout is never touched.
- When the agent finishes, Taskpilot **commits and pushes the branch to each folder's own repo**, and opens a pull request if you set a GitHub token.
- The task popup shows what the agent is doing right now, its plan, the files it changed, and the full activity log.
- If the agent goes quiet for 3 minutes, the task is flagged **may be stuck**, with **Nudge** and **Move back to queue**.
- If the agent needs a decision, it asks you through an `ask_user` tool. The task turns **purple**, and the agent waits until you answer in the popup.

## The hub and your devices

- **The hub** (`server/` + `web/`) holds the boards, tasks and activity log. It never touches your repos. Run one hub, usually on your PC.
- **A device** is a PC or laptop with your repos on it. Taskpilot runs there in the background, connects to the hub, and runs the tasks of that device's boards with that device's Claude Code and git logins.
- **Your phone** (or any browser that opens the hub address) is a remote control. It runs nothing itself.

The PC with the hub is usually also your first device.

## Requirements

- Node.js 20.3 or newer (a hub in Docker does not need it, a device does)
- On every device: Git, and [Claude Code](https://docs.claude.com/en/docs/claude-code) installed **and logged in**. Run `claude` once in a terminal and log in. Check with `claude auth status`.

There are no npm dependencies.

## 1. Start the hub

```bash
git clone https://github.com/yaskurrafii/Popping-Task.git
cd Popping-Task
```

Copy `.env.example` to `.env` and set `HUB_PASSWORD`. You need it to add devices and to use your phone. Then start the hub in one of two ways:

- **With Docker:** double-click `start-docker.cmd` (see [Run the hub with Docker](#run-the-hub-with-docker)).
- **Without Docker:** double-click `start-hub.cmd`, or run `npm run hub`.

Use only one of them. Do not start the hub without Docker on the port of the Docker hub (4321), not even for a short test: it is a different hub with its own data, it does not know your devices, and a device that reaches it disconnects and asks to be set up again.

The hub is at http://localhost:4321. Other settings in `.env`: `PORT` (default 4321), `HOST` (default `127.0.0.1`) and `STUCK_AFTER_SEC` (seconds without activity before a task is flagged as stuck, default 180).

## 2. Add your PC or laptop

Do this once on each Windows PC or laptop. It needs the project there too: get it with `git clone` as above, not by copying or syncing the folder from the PC with the hub, because your `.env` with the hub password would come along. A device needs no `.env`. The device's own settings, tasks and working copies are kept outside it, in `%LOCALAPPDATA%\Taskpilot`.

1. Double-click `install-device.cmd`. It tells you if Node.js, Git or Claude Code is missing. It does not need administrator rights.
2. A page opens. Enter the hub address, the hub password and a name for this device:
   - on the PC that runs the hub: `http://localhost:4321`
   - on any other device: the `https://<pc>.<tailnet>.ts.net` address from [Use it from your phone](#use-it-from-your-phone). That device needs Tailscale too, signed in to the same account.

From then on Taskpilot starts by itself, without a window, when you log in to Windows. Open it from the Start Menu: **Taskpilot**.

After you update the project folder, double-click `install-device.cmd` again. It replaces the running copy, keeps your settings, and tasks that were running continue.

**Coming from an older version?**

1. Update the hub first: double-click `start-docker.cmd`, or restart `start-hub.cmd` if you do not use Docker. If the setup page says "Update the hub first", this step is missing.
2. Then run `install-device.cmd` on the PC that already has your folders, before any other device. The first device takes over boards, folders and tasks that have no device yet. If a board had folders of several devices, it keeps only those of the device that now owns it.

Settings and tasks that an older version kept in the project's `runner` folder are moved to `%LOCALAPPDATA%\Taskpilot` once. Repos it cloned, and working copies of tasks that are not done yet, stay in the project folder and are still used, so do not delete that folder.

**Moved or cloned the project to another folder?** Double-click `install-device.cmd` in the new folder. It tells you which folder it replaces, and the device keeps its settings and boards.

On macOS or Linux, run `npm run runner` and open http://127.0.0.1:4320. There is no installer for them.

## 3. Create a board and send tasks

| | Taskpilot on the PC or laptop that owns the board | Phone, or another device |
|---|---|---|
| Create a board | Yes | No (another device creates its own boards) |
| Rename or delete the board, connect folders | Yes | No |
| Create tasks, answer questions, approve, ask for changes, retry, delete | Yes | Yes |

"Taskpilot on the PC or laptop" means the page you open from the Start Menu. The hub address (http://localhost:4321) works like the phone, also on the same PC.

### Folders for a board

In **New board**, add the folders the board works in:

- **Type a path or a git URL** and click **Add**.
- **Leave the field empty and click Choose…** to pick a folder in the Windows folder dialog.
- **From GitHub:** click **Login with GitHub**, enter the code on github.com, and pick a repo from the list. A repo you can push to is cloned. A repo you cannot push to (someone else's open source project) is forked to your account first, and the fork is cloned with the original as `upstream`. Before each task the fork is brought up to date with the original.

The login asks GitHub for `repo read:org workflow`: read and push your repos, see your organizations' repos, and push changes to `.github/workflows`. The token stays on that PC, in `%LOCALAPPDATA%\Taskpilot\config.json`. It is used to list, fork and clone your repos, and to push only folders added from GitHub; other folders keep using your own git login. A `GITHUB_TOKEN` in the device's environment works the same way. **Sign out** in the same dialog removes it. Repos of an organization that limits OAuth apps may need an admin to approve Taskpilot first.

Everyone uses the same GitHub OAuth app, whose Client ID is in `shared/github-app.js`. To use your own, create an OAuth App on GitHub with **Enable Device Flow** checked (no client secret is needed), and put its Client ID in `githubClientId` in the device's `config.json`.

A board whose device is off or not connected is **greyed out**: you cannot open it or send it tasks until the device is back. The boards of a removed device can be deleted from anywhere.

## Use it from your phone

The hub listens on `127.0.0.1` only. [Tailscale](https://tailscale.com) gives your phone and your other devices a private HTTPS address to it without opening your PC to the internet.

1. Install Tailscale on the PC with the hub and on the phone or laptop, and sign in to the same account.
2. Set `HUB_PASSWORD` in `.env` and restart the hub, if you have not done so. Without a password the hub refuses requests that come through Tailscale.
3. On the PC run `tailscale serve --bg 4321`.
4. On the phone open `https://<pc>.<tailnet>.ts.net` and log in.
5. Use the browser's **Add to Home Screen** to install it as an app.

Publish only the hub's port, 4321. **Never publish port 4320**: that is the device's own page, and it has no login.

## Run the hub with Docker

The hub can also run in Docker as two containers: `api` (the hub, Node) and `web` (nginx serving the UI and forwarding `/api` and `/runner` to `api`). Devices stay outside Docker, because they work in your repos with your `claude` and git logins.

1. Install [Docker Desktop](https://www.docker.com/products/docker-desktop/) and turn on **Start Docker Desktop when you sign in**.
2. Create `.env` in the project folder (copy `.env.example`) and set `HUB_PASSWORD`. It is required here: inside Docker the hub listens on all interfaces.
3. Double-click `start-docker.cmd`, or run:

```powershell
docker compose up -d --build
```

Open http://localhost:4321 and log in. The port is bound to `127.0.0.1` only; phones and other devices reach it through `tailscale serve --bg 4321` as above.

- `docker compose logs -f api` follows the hub log. `docker compose down` stops it; boards and tasks stay in the `taskpilot-data` volume. After `git pull`, run `docker compose up -d --build` again.
- Both containers restart by themselves (`restart: unless-stopped`), so after a power cut they come back when Docker Desktop starts, which is when you log in to Windows. With Docker you do not need `install-autostart.ps1 -Role hub`.
- Data from an earlier native hub (`data/db.json`) is not copied in automatically. To move it, stop the native hub, start the Docker hub once, and run the lines below in the project folder. They replace what is in the Docker hub. The hub must be stopped while you copy: a running one writes its own data over the file.

```powershell
docker compose stop api
docker compose cp data/db.json api:/app/data/db.json
docker compose start api
```

## Start automatically

- **Devices:** `install-device.cmd` takes care of it. The Windows task "Taskpilot Runner" starts Taskpilot when you log in, and looks every 5 minutes whether it still runs.
- **Hub in Docker:** starts with Docker Desktop.
- **Hub without Docker:** open PowerShell **as administrator** in the project folder and run the line below. The task "Taskpilot Hub" then starts the hub at boot, before anyone logs in. It asks once for your Windows password.

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Role hub
```

Add `-Remove` to undo it, or `-DryRun` to only see what it would do.

To bring everything back after a power cut, also set the PC's BIOS/UEFI option **Restore on AC power loss = On** (the name varies: "AC Back", "After Power Loss"). Devices connect when you log in to Windows. Until then their boards are greyed out. Tasks that were running then resume from their saved session.

## When Claude hits its limit or the network drops

- **Usage limit:** the device pauses, the board shows it, and the waiting tasks resume by themselves when the limit resets. Nothing is lost.
- **Network drop:** agents pause until the internet is back. If only the hub is unreachable, the device keeps working and stores events locally, then sends them when the connection returns so the board catches up.
- **Sign-out, restart or power cut:** tasks that were running are resumed from their saved session when you log in again.

## How a task runs

1. **Send to agent** puts the task in **Queued**. It starts when an agent slot is free, or when you click **Start now**.
2. Taskpilot creates a worktree for each repo the task touches and runs:
   `claude -p --output-format stream-json --permission-mode acceptEdits ...`
   The agent may only change files in the task's folders. It cannot commit, push, or switch branches itself.
3. Every tool call (read, edit, command, plan update) becomes a line in the activity log.
4. When the agent is done, Taskpilot commits, pushes, and opens a PR, and the task moves to **Needs your review**.
5. Review the PR. Then click **Approve**: if the device has a `githubToken` in its settings, the device merges the pull request. Otherwise the task is marked done, and the log and the pull request link remind you to merge it on GitHub yourself. To send the agent back to work on the same branch, write in **Ask for changes** and click **Send to agent**.

## If you lose a laptop

Do this on the hub page, from your phone or PC, as soon as you can:

1. To keep its boards, open **Devices** and use **Move to…** to give them to another device. The menu is there when the laptop is offline. If it is still online, skip this step: its boards can also be moved after it was removed (see "Boards ended up on the wrong device" below).
2. Click **Remove**. The laptop is cut off at once, and open pairing codes stop working.
3. Change `HUB_PASSWORD` in `.env` and restart the hub (`start-docker.cmd`, or restart `start-hub.cmd`). This also logs out every browser, including one on the laptop.
4. Look through the tasks on your other boards and delete any you did not create. Until it was removed, the laptop could send tasks to them.

Never copy or sync `.env` to another device. Whoever has the hub password can connect a device again.

## Device settings

The settings are in `%LOCALAPPDATA%\Taskpilot\config.json` (macOS and Linux: `~/.local/share/taskpilot/config.json`). The file is created when you set up the device. These keys can be edited by hand. Double-click `install-device.cmd` afterwards to restart Taskpilot with them.

| Key | What it does |
|---|---|
| `hubUrl`, `deviceName`, `token`, `deviceId` | Set by the setup page. Keep `token` private. |
| `uiPort` | Port of the device's own page (default 4320). |
| `maxConcurrent` | How many agents run at once on this device (default 2). |
| `allowedRoots` | Folders the hub may connect or clone into on this device (default: your user home folder). |
| `githubToken` | Optional. Opens and merges pull requests. Fine-grained token with **Pull requests** and **Contents** read/write on your repos. Without it, branches are still pushed and you get a "Create pull request" link. |
| `claude` | `{ "bin": "claude", "prefixArgs": [] }`. Set `bin` to the full path if `claude` is not on your PATH. |
| `allowedTools` | Tools the agent may use without asking. `null` means the default: file tools, Bash, TodoWrite and `ask_user`. git commit/push are always blocked. |

To keep these files somewhere else, set the environment variable `TASKPILOT_HOME` to a folder, in the Windows environment variables of your account. Do not use a folder that is synced to another PC: it holds the identity of the device.

When `config.json` is first created, the old settings `GITHUB_TOKEN`, `MAX_CONCURRENT`, `CLAUDE_BIN` and `CLAUDE_ALLOWED_TOOLS` are copied from `.env`, if they are there.

## Troubleshooting

**See what a device is doing.** Its messages are in `%LOCALAPPDATA%\Taskpilot\device.log`, the older ones in `device.old.log` next to it (macOS and Linux: `~/.local/share/taskpilot/`). To watch it live, remove the hidden copy, then double-click `start-runner.cmd`: it runs Taskpilot in a window with its messages. Afterwards close the window and double-click `install-device.cmd` again.

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Role runner -Remove
```

This is also how you uninstall: it stops Taskpilot and removes the Windows task and the Start Menu entry. Your settings and tasks stay in `%LOCALAPPDATA%\Taskpilot`. If Windows refuses it because Taskpilot was installed from an administrator window, run the line once in PowerShell as administrator.

**"Taskpilot is already running on this device, or port 4320 is in use".** Only one copy can run per device. Open the one that runs from the Start Menu. If another program uses the port, set another `uiPort`.

**Connect a device again**, for example after it was removed by mistake. Open Taskpilot on it from the Start Menu and fill in the setup page. It comes back as the same device with its boards and folders. Tasks that were not finished show "Device removed", and **Retry** continues them.

**"The device lost track of this task".** The device's record of the task was damaged, for example by a power cut. **Retry** runs it again in the same working copy.

**Pair with a code instead of the password.** On the hub page (not the page of a device), open **Devices**, click **Add device**, then **Use a pairing code instead**. The code works once and expires in 10 minutes. On the device, remove the hidden copy as above, run `start-runner.cmd --pair` in a terminal and enter the hub address, the code and a name. On a device that was already paired, this too stops unfinished tasks with "Device removed", and **Retry** continues them.

**Boards ended up on the wrong device**, for example after a reinstall that was set up as a new device. In **Devices**, an offline device has a **Move to…** menu that hands its boards, folders and tasks to another device. The folders must exist there at the same path. Tasks that were running stop, and **Retry** runs them on the new device. If the old device is still working on them without a connection, it stops when it is back online and keeps its working copies. For a removed device, call the API: `POST /api/devices/<old device id>/move-to` with the JSON body `{"targetDeviceId": "<new device id>"}`.

**"running scripts is disabled on this system"** when you type `npm` in PowerShell: use the `.cmd` files, or `npm.cmd run hub`.

## Project layout

```
server/   Hub: API, live updates, devices and pairing, scheduling
runner/   Device: local page, runs claude -p, git and GitHub
web/      Frontend: index.html, app.css, app.js (served by the hub and by each device)
shared/   Code that the hub and the devices both use
scripts/  Windows install scripts
```

## Safety notes

- The agent runs on your machine with your Claude Code login, and may run shell commands (`Bash`) inside the task worktree. Only give it repos you are fine with an agent changing. To limit this, set `allowedTools` in the [device settings](#device-settings).
- An agent that may use `Bash` can also reach the device's own page on port 4320, which has no login, and act as this device: change its boards and send tasks to any board, also those of your other devices.
- The hub listens on `127.0.0.1` only unless you set `HOST`, which then requires `HUB_PASSWORD`.
- **Anyone with the hub password can make agents run commands on every paired device.** Treat it like the password of those machines, and use a long one.
- Without a password, the hub answers only requests addressed to `localhost` (other web pages cannot reach it through your browser), and every change must be sent as JSON.
- The hub stores data in `data/db.json` (git-ignored). Each device keeps its settings, its token, cloned repos and worktrees in `%LOCALAPPDATA%\Taskpilot`.
