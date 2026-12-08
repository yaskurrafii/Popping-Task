# Device-Owned Boards Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A board belongs to the device it was created on, the phone works as a remote that cannot create boards, and each PC/laptop gets a background device app that is set up from a web page instead of a terminal.

**Architecture:** The hub gives every `/api/*` request a role. A valid device token in `X-Taskpilot-Device` means **device**; a login session means **remote**. Board and folder changes need the device role. The existing runner process also serves a local page on `127.0.0.1:4320`, which shows the same `web/` UI and forwards `/api/*` to the hub with its token added.

**Tech Stack:** Node.js >= 20.3 built-ins only, `node:test`, plain HTML/CSS/JS, PowerShell and Task Scheduler.

**Spec:** `docs/superpowers/specs/2026-12-05-device-owned-boards-design.md`

## Global Constraints

- No npm dependencies.
- Windows 10 is the main platform. The project path contains spaces.
- The local page listens on `127.0.0.1` only, default port `4320`.
- The device token never reaches the browser. The hub password is never written to disk on the device.
- The hub enforces the roles. Hiding a control in the UI is not enough.
- Keep all existing hardening: runner path, branch, key and PR checks, pause on limit, restart recovery.
- Tests never touch the real `data/`, `runner/config.json`, `runner/data/`, Task Scheduler or Start Menu. Use temp folders, free ports and `-DryRun`.
- UI copy, verbatim (`<device>` is the device name):
  - `Boards can only be changed from the device that owns them`
  - `<device> is offline`
  - `Device removed`
  - `Create boards from Taskpilot on your PC or laptop.`
  - `No folders yet. Connect one from <device>.`
  - `Connect a folder to this board first`
  - `Set HUB_PASSWORD on the hub first`

## Review Focus

1. **Taskpilot is opened right after boot, before Docker has started the hub.** The page says the hub cannot be reached and recovers by itself. It does not show setup or a login. Tests: Tasks 3 and 5.
2. **The laptop goes offline while a task is being typed on the phone.** Sending is refused with `<device> is offline`, and the typed text is still there. Tests: Tasks 2 and 5.
3. **The hub address is typed loosely** (`localhost:4321`, `pc.tail1234.ts.net/`, with spaces). It is accepted and normalized. Test: Task 3.
4. **A removed device is set up again on the same PC.** It gets its old boards back. Test: Task 4.
5. **`install-device.cmd` is run a second time.** The device stays paired and only one copy runs. Test: Task 6.

## File structure

```
server/auth.js        + verify(password), shared by login and pair-login
server/devices.js     + byToken(), register(); moveTo() also moves boards
server/boards.js      NEW: owner rules, migration, what clients see of a board
server/index.js       viewer per request, role checks on routes, POST /runner/pair-login
runner/localui.js     NEW: local page: static files, setup, /api proxy
runner/ui/setup.html  NEW: setup page (uses web/app.css)
runner/device.js      NEW: ties localui and the runner together (setup <-> running)
runner/index.js       main() starts the device app; --pair keeps the terminal prompt
web/*                 role-aware controls, disabled boards
install-device.cmd, scripts/install-autostart.ps1, README.md
```

---

### Task 1: The hub knows which device is calling

**Files:**
- Modify: `server/auth.js`, `server/devices.js`, `server/index.js`, `test/helpers.js`
- Test: `test/roles.test.js`

**Interfaces:**
- Produces:
  - `auth.verify(password)`: returns nothing on success and throws the existing 401/429 errors. `login` uses it, so both share one rate limit.
  - `devices.byToken(token) -> device | null`. It ignores removed devices and does not touch `lastSeenAt`. `authRunner` uses it, then sets `lastSeenAt`.
  - `devices.register(name, deviceId) -> {deviceId, token}`: the part of `pair()` after the code check. `pair()` uses it.
  - `req.viewer = {role:'device', deviceId} | {role:'remote', deviceId:null}`, set before any `/api/*` route runs.
  - `publicState(viewer)` adds `viewer`. `/api/events` remembers each client's viewer, so every push carries the right one.
  - `GET /api/me -> {authed, passwordSet, role, deviceId}`.
  - `POST /runner/pair-login {password, name, deviceId?} -> {deviceId, token}`. It also runs `scheduler.migrateOnPair`.
  - Test helper: `fetchJson(path, {…, device: token})` sends the header. `pairDevice(name) -> {deviceId, token}` uses a pairing code.

Rules:
- A request with `X-Taskpilot-Device` is judged by that header alone. An unknown or removed token gets 401 `Unknown or removed device`, even when a session cookie is present.
- A `Bearer` token does not grant `/api/*` access.

- [ ] **Step 1: Write the failing tests** in `test/roles.test.js`:
  - `device header: /api/state answers without a cookie, viewer is {role:'device', deviceId}`
  - `session cookie: viewer is {role:'remote', deviceId:null}`
  - `unknown or removed token gets 401 even with a valid cookie`
  - `Authorization: Bearer <device token> does not open /api/state`
  - `device header does not change lastSeenAt`
  - `two /api/events clients with different roles each get their own viewer after a change`
  - `pair-login: right password returns a token that works; wrong password 401`
  - `pair-login and /api/login share the limit: 10 wrong passwords, then 429 on both`
  - `pair-login on a hub without a password: 400 "Set HUB_PASSWORD on the hub first"`
  - `pair-login with a known deviceId keeps the id and replaces the token`
- [ ] **Step 2: Run `node --test test/roles.test.js`.** Expect FAIL.
- [ ] **Step 3: Implement the interfaces above.**
- [ ] **Step 4: Run `node --test test/`.** Expect PASS.
- [ ] **Step 5: Commit** `feat(hub): device role from the device token, pairing with the hub password`.

### Task 2: Boards belong to a device

**Files:**
- Create: `server/boards.js`
- Modify: `server/index.js`, `server/devices.js` (`moveTo`), `server/scheduler.js` (`migrateOnPair`)
- Test: `test/boards.test.js`. Update the board and folder setup in `test/agent.test.js`, `test/folders-hub.test.js`, `test/hardening.test.js` and `test/scheduler.test.js` to use `device:`.

**Interfaces:**
- Consumes: `req.viewer`, `pairDevice`, `fetchJson({device})` (Task 1).
- Produces in `server/boards.js`:
  - `requireOwner(viewer, deviceId)`: throws 403 `Boards can only be changed from the device that owns them` unless the viewer is that device.
  - `view(board) -> board + {deviceName, online, deviceRemoved}`, used by `publicState`.
  - `assignOwners()`: the migration. It runs after `store.load` and at the end of `migrateOnPair`, and changes nothing on a second run.
  - `foreignTask(t) -> string | null`: `"This task's folder belongs to <device>. Create it again on a board there"` when `t.deviceId` differs from its board's `deviceId`.

Route rules:

| Route | Rule |
|---|---|
| `POST /api/boards` | Device role. `deviceId` comes from the viewer; one in the body is ignored. Every folder must belong to the viewer, else 400 `Pick folders from this device`. At least one folder, as today. |
| `PATCH /api/boards/:id` | Owner only, same folder rule. An empty `folderIds` is allowed. |
| `DELETE /api/boards/:id` | Owner, or anyone logged in when the board's device is removed. |
| `POST /api/folders` | Device role. The folder is added to the viewer's device; `deviceId` in the body is ignored. |
| `PATCH`/`DELETE /api/folders/:id` | The folder's device only. |
| `POST /api/tasks` | Both roles. 400 `Device removed`, 400 `Connect a folder to this board first`, 409 `<device> is offline`. `task.deviceId = board.deviceId`. |
| `start`, `retry` | As today, plus 400 with `foreignTask(t)` when it is set. |

Migration, in `assignOwners()`:
- A board without `deviceId` gets the device of its first folder that has one. With no such folder, it gets the first device that is not removed. With no device at all, it waits for the first pairing.
- Folders of another device are taken off the board. They stay registered to their device.
- Each affected task stays on the board and gets the log line `Folder <name> belongs to <device> and was taken off this board`. A queued one becomes `failed` with the `foreignTask` text. Running ones finish where they are.

`moveTo` also sets `deviceId` on the boards of the old device and returns `{boards, folders, tasks}`.

- [ ] **Step 1: Write the failing tests** in `test/boards.test.js`:
  - `remote gets 403 on POST/PATCH/DELETE of boards and folders` (six calls, exact message)
  - `a device creates a board: deviceId is its own even when the body names another`
  - `a device cannot change another device's board or folder, or add another device's folder to its board`
  - `remote can create a task on an online board; task.deviceId is the board's`
  - `device offline: POST /api/tasks gives 409 "Laptop is offline" and stores no task`
  - `board without folders: 400 "Connect a folder to this board first"`
  - `state shows online:false, deviceName and deviceRemoved on boards`
  - `remote may delete a board only after its device was removed`
  - `moveTo moves boards with folders and tasks`
  - `mixed board: owner is the first folder's device, the other folder is dropped, its queued task failed with the reason, a doing task untouched`
  - `start and retry are refused for a task whose device is not the board's`
  - `assignOwners twice changes nothing the second time`
  - `old board without devices gets its owner at the first pairing`
- [ ] **Step 2: Run `node --test test/boards.test.js`.** Expect FAIL.
- [ ] **Step 3: Implement `server/boards.js`, the route rules, `moveTo` and the migration.** Remove the `Pick folders from one device` check: board ownership replaces it.
- [ ] **Step 4: Update the four existing test files and run `node --test test/`.** Expect PASS. Keep what each old test checks; change only how it sets up boards and folders, and go offline after creating the task where a test needs a waiting task.
- [ ] **Step 5: Commit** `feat(hub): boards belong to one device, remotes cannot change them`.

### Task 3: The local page

**Files:**
- Create: `runner/localui.js`, `runner/ui/setup.html`
- Modify: `runner/config.js` (`uiPort: 4320`)
- Test: `test/localui.test.js`

**Interfaces:**
- Consumes: the device header and `POST /runner/pair-login` (Task 1).
- Produces:
  - `localui.create({port, webDir, getConfig, onPair, onRejected}) -> Promise<{url, port, close()}>`
    - `getConfig()` returns the live runner config. "Paired" means it has a `token`.
    - `onPair({hubUrl, password, name}) -> Promise<void>` throws an `Error` whose message is shown on the setup page.
    - `onRejected()` is called when the hub answers 401 to the device token.
  - `localui.normalizeHubUrl(text) -> string`. It trims, and drops path and trailing slashes. Without a scheme it adds `http://` for `localhost` and `127.0.0.1`, else `https://`. It throws `Enter the hub address, for example http://localhost:4321` for anything that is not http(s).

Routes of the local server:

| Request | Answer |
|---|---|
| `GET /` | Unpaired: 302 to `/setup`. Paired: `web/index.html`. |
| `GET /setup` | Paired: 302 to `/`. Unpaired: `runner/ui/setup.html`. |
| `GET /local/status` | `{paired, hubUrl, deviceName}`. The defaults are `http://localhost:4321` and the computer name. Never the token. |
| `POST /local/pair {hubUrl, password, name}` | Calls `onPair`, answers `{ok:true}`, or 400 `{error}`. 409 `Already set up` when paired. |
| `/api/*` | Forwarded to the hub. |
| other `GET` | Files from `web/` only. |

Checks on every request:
- `Host` must be `127.0.0.1:<port>` or `localhost:<port>`, else 403.
- POST, PATCH, PUT and DELETE need `Content-Type: application/json` (415), and an `Origin` that is absent or one of those two hosts (403).

Forwarding:
- Use `http`/`https` requests and pipe both ways, so `/api/events` streams. When the browser disconnects, abort the hub request.
- Drop `cookie`, `authorization`, `origin`, `host` and any incoming `x-taskpilot-device`. Add the device's own token. Drop `set-cookie` from answers.
- Hub unreachable: 502 `{error: 'Cannot reach the hub at <hubUrl>'}`.
- Hub answers 401: call `onRejected()` and pass the 401 on with the header `X-Taskpilot-Setup: 1`.

- [ ] **Step 1: Write the failing tests** in `test/localui.test.js`, against a real `startHub({password})`:
  - `unpaired: / redirects to /setup; paired: /setup redirects to /`
  - `/api/state through the proxy has viewer.role device, and a board can be created`
  - `a token, cookie or Bearer header sent by the browser is replaced, and no answer contains the token or a Set-Cookie`
  - `/api/events delivers a second state event within 2 s of a change`
  - `closing the browser connection ends the hub's stream`
  - `Host evil.example gets 403; Origin https://evil.example on POST gets 403; text/plain POST gets 415`
  - `/..%2f..%2frunner%2fconfig.json and /%2e%2e/runner/config.json do not return the file`
  - `hub down: 502 with the hub address; after the hub starts on the same port the next call works` (Review Focus 1)
  - `removed device: 401 with X-Taskpilot-Setup, onRejected called`
  - `normalizeHubUrl`: `localhost:4321` → `http://localhost:4321`; ` pc.tail1234.ts.net/ ` → `https://pc.tail1234.ts.net`; `http://10.0.0.5:4321/board` → `http://10.0.0.5:4321`; `ftp://x` and an empty string throw (Review Focus 3)
- [ ] **Step 2: Run `node --test test/localui.test.js`.** Expect FAIL.
- [ ] **Step 3: Implement `runner/localui.js`.**
- [ ] **Step 4: Write `runner/ui/setup.html`.** One card in the style of the login card: title `Set up this device`, labelled fields `Hub address`, `Hub password` and `Device name` prefilled from `/local/status`, the button `Connect this device`, a busy state, and an error line with `role="alert"`. On success it goes to `/`.
- [ ] **Step 5: Run `node --test test/`.** Expect PASS.
- [ ] **Step 6: Commit** `feat(device): local page that forwards to the hub as this device`.

### Task 4: One device app instead of a terminal runner

**Files:**
- Create: `runner/device.js`
- Modify: `runner/index.js` (`main`)
- Test: `test/device.test.js`

**Interfaces:**
- Consumes: `localui.create` (Task 3), `startRunner({cfg, dir, onRemoved, …})`, `config.load/save`.
- Produces: `device.start({dir, webDir, port, ...runnerOpts}) -> Promise<{url, state(): 'setup'|'running', stop()}>`.

Behaviour:
- Without a token it only serves the setup page. With a token it starts the runner too.
- Pairing calls `/runner/pair-login` with the password, the name and the saved `deviceId` if there is one. It saves `hubUrl`, `deviceName`, `token` and `deviceId`, then starts the runner. The password is not saved. An unreachable hub gives `Cannot reach the hub at <hubUrl>`.
- When the device was removed (the runner's `onRemoved` or `onRejected`), it stops the agents, clears only the token, and shows setup again. Both signals together do this once. The process keeps running.
- If the port is taken it fails with `Taskpilot is already running on this device, or port <port> is in use`.
- `node runner/index.js` starts the device app and prints its address. `--pair` still asks in the terminal first. `SIGINT` stops everything.

- [ ] **Step 1: Write the failing tests** in `test/device.test.js`, with a real hub, temp folders and the fake claude:
  - `fresh folder: state is setup and the hub has no device; after POST /local/pair state is running and the hub shows the device online`
  - `the saved config has the token and not the password`
  - `wrong password: the page gets "Wrong password" and state stays setup`
  - `restart with a saved config goes straight to running`
  - `removed on the hub: state becomes setup, the token is gone, deviceId is kept; pairing again gives the same device and its boards` (Review Focus 4)
  - `a board created on the local page runs its task on this device and reaches review`
  - `a second start on the same port fails with the message above`
- [ ] **Step 2: Run `node --test test/device.test.js`.** Expect FAIL.
- [ ] **Step 3: Implement `runner/device.js` and the new `main()`.**
- [ ] **Step 4: Run `node --test test/`.** Expect PASS.
- [ ] **Step 5: Commit** `feat(device): device app with web setup replaces the terminal runner`.

### Task 5: The UI follows the role

**Files:**
- Modify: `web/index.html`, `web/app.js`, `web/app.css`

**Interfaces:**
- Consumes: `S.viewer`, `board.{deviceId, deviceName, online, deviceRemoved}`, and the `X-Taskpilot-Setup` header.

Behaviour:
- `canManage(board)` is true when the viewer is the device that owns the board. Rename, Connect folder, folder remove and Delete board show only then.
- New board shows only in the device role. In the remote role its place holds `Create boards from Taskpilot on your PC or laptop.`, and the empty state says the same.
- The New board modal and the Connect folder panel lose their device select. The modal lists this device's folders only.
- The board list shows the device name under each board. A board that is not online is greyed, has `aria-disabled="true"`, does not react to click or Enter, and shows `<device> is offline` or `Device removed`. Grey text keeps 4.5:1 contrast.
- A removed device's board has a Delete button in the list for everyone, with the existing confirmation.
- When the open board goes offline, its header stays and the columns and composer are replaced by `<device> is offline` with one line: `This board opens again when <device> is back.` Text typed in the composer is kept and is there again when the device returns.
- On load, a remembered board that is offline is not opened. The first online board is. With none online, the main area says which devices are offline.
- A board without folders shows `No folders yet. Connect one from <device>.` instead of the composer.
- In the device role there is no Log out. A 401 with `X-Taskpilot-Setup` goes to `/setup`.
- While the hub cannot be reached, the page shows `Cannot reach the hub. Trying again…`, keeps retrying, and never shows the login screen for a 502.
- Devices panel, Add device: the main text is `On that PC or laptop, double-click install-device.cmd and follow the page that opens.` The pairing code moves under a `Use a pairing code instead` disclosure.

- [ ] **Step 1: Implement the changes.**
- [ ] **Step 2: Check in the browser** with a throwaway hub with a password, and two device apps (`PC`, `Laptop`) on free ports in temp folders with the fake claude. Check each line:
  - `PC` local page: create a board with a folder, run a task to review.
  - Hub page (remote): no board controls, the hint is there, and a task created there runs on `PC`.
  - `PC` page: `Laptop`'s board opens, but has no board controls.
  - Stop `Laptop` with its board open in the remote page and text in the composer: the offline message appears without a reload; start it again: the text is still there (Review Focus 2).
  - The offline board cannot be opened by mouse or keyboard.
  - Stop the hub: the local page shows the message, and recovers when the hub is back (Review Focus 1).
  - Remove `Laptop`: its board says `Device removed` and can be deleted from the remote page.
  - Repeat the remote checks at 375 px: no sideways scroll, controls at least 44 px.
- [ ] **Step 3: Run `node --test test/`.** Expect PASS.
- [ ] **Step 4: Commit** `feat(web): board controls only on the owning device, offline boards disabled`.

### Task 6: One-time install and docs

**Files:**
- Create: `install-device.cmd`
- Modify: `scripts/install-autostart.ps1`, `README.md`, `start-runner.cmd` (comment only)

**Interfaces:**
- Consumes: `node runner/index.js` (Task 4), `uiPort`.
- Produces:
  - `install-autostart.ps1 -Role runner`:
    - The log-on task runs without a console window, through `conhost.exe --headless "<node>" runner\index.js`, with the project folder as working directory.
    - It writes a Start Menu entry `Taskpilot.url` that opens `http://127.0.0.1:4320`, or the `uiPort` in `runner/config.json`.
    - It stops a running copy of the task before replacing it, then starts the task.
    - `-Remove` stops and removes the task and the Start Menu entry.
    - `-DryRun` prints all of this and changes nothing.
    - `-StartMenuDir <path>` overrides the folder, for tests.
  - `install-device.cmd`: checks Node >= 20.3, Git and `claude`, with a one-line fix for each that is missing. It runs the script with `-ExecutionPolicy Bypass`, waits up to 20 s for `/local/status`, and opens the page. It is safe to run again.

- [ ] **Step 1: Write the scripts.**
- [ ] **Step 2: Verify without changing the system:**
  - `[System.Management.Automation.Language.Parser]::ParseFile` reports 0 errors.
  - `-Role runner -DryRun` prints the conhost action, the working directory with spaces, and the Start Menu entry. `-Role runner -Remove -DryRun` prints both removals. `-Role hub -DryRun` prints what it did before.
  - Run the same `conhost.exe --headless` command by hand against a copy of the project in a temp folder whose name has a space. The page answers, no window appears, and ending the process leaves no `node` behind.
  - Run it a second time while the first is up: the second exits, and the first is still paired (Review Focus 5).
- [ ] **Step 3: Update the README.** Cover: what a device is, `install-device.cmd` once per PC or laptop, opening Taskpilot from the Start Menu to create boards, what the phone can do, disabled boards, and the laptop's hub address over Tailscale. Move `start-runner.cmd`, `--pair` and pairing codes to a troubleshooting section.
- [ ] **Step 4: Run `node --test test/`.** Expect PASS.
- [ ] **Step 5: Commit** `feat: install-device.cmd, hidden auto-start, Start Menu entry`.

Registering the real task and Start Menu entry is left to the owner, who runs `install-device.cmd` on their PC.
