# Taskpilot: boards owned by a device, the device app replaces the runner

Date: 2026-12-05
Status: approved 2026-12-08
Builds on: `2026-12-04-multi-device-runners-design.md` (hub + device runners, already built)

## Intent

The hub + runner split works, but setting it up is clumsy. Each device needs a runner started from `start-runner.cmd`, a pairing code typed into a terminal, and a separate auto-start script. The owner wants something that would also work for public users later:

- A board **belongs to one device**, the PC or the laptop: the device it was created on. Tasks on that board always run on that device.
- **Boards and folders can only be created and managed from the device itself.** The phone, or any browser opening the hub, is a **remote**. It can see the boards, create tasks on them and work with those tasks. It cannot add a board.
- **When a board's device is off, the board still shows in the list, greyed out, and cannot be opened.**
- **No `.cmd` files and no terminal for the owner.** On each PC/laptop there is one thing to install, and after that it starts and stays connected on its own.

## Goals

1. Board ownership: `board.deviceId`, set at creation from the creating device. Every folder on a board belongs to the same device.
2. Two roles in the UI:
   - **Device**: the UI opened from the device app on that machine. It can create, rename and delete boards owned by that device, and connect or disconnect that device's folders. It can also do everything a remote can.
   - **Remote**: the phone, or a browser on the hub URL. It can view boards, create tasks on boards whose device is online, and use the task actions (start, answer, nudge, requeue, approve, ask for changes, retry, resume, delete task).
3. Boards whose device is offline show in the board list as disabled (not clickable), with the reason. Their tasks stay where they are.
4. A **device app** replaces the runner from the user's point of view:
   - one install step;
   - starts by itself at log-on;
   - pairs from a web page instead of a terminal prompt;
   - opens the Taskpilot UI in device mode from a Start Menu shortcut.
5. The hub enforces the roles. The UI only hides controls; it is not the security boundary.

## Non-goals

- Cloud execution of agents, GitHub Actions, or any "agent runs without the device" mode.
- Moving board data off the hub, which was Approach 2 in the discussion. That is noted as a later step for public use.
- A native tray icon or a packaged installer (.exe/.msi). Native code is needed for a tray, and the project has no dependencies. See "Later".
- Public multi-user accounts and Google Authenticator 2FA. They were discussed and deferred.

## Anti-goals

- A remote (the phone) able to create a board or connect a folder by calling the API directly.
- A board that silently runs its tasks on a device other than its owner.
- The owner needing a terminal or a `.cmd` file for normal use.
- Losing any of the existing hardening: runner path, branch and key validation, pause on limit, and restart recovery.

## Decided by the owner

- Approach 1: the hub stays in the middle (Docker on the PC today, cloud later). The runner becomes the "device app".
- A board belongs to the device it was created on, and its tasks run only there.
- Only the device can add boards. The phone can create tasks and use the existing boards.
- A board whose device is off is shown disabled and cannot be clicked.

## Calls made by Claude (correct me if wrong)

- **What the phone can do:** everything on tasks (create, answer questions, review and approve, ask for changes, retry, nudge, delete). Boards and folders are read-only on the phone. The owner said the phone "only creates tasks and accesses boards". Answering the agent and approving are part of working on a task, and the earlier design made the phone the place to do that.
- **How the hub knows a request comes "from the device":**
  - The device app runs a small local web server on `http://127.0.0.1:4320`, on that machine only.
  - That server serves the same `web/` UI and forwards `/api/*` to the hub.
  - It adds the device's token to every forwarded request (`X-Taskpilot-Device: <token>`).
  - The hub treats a request carrying a valid device token as the **device** role for that device. Every other request with a valid login session is the **remote** role.
  - Device-only routes require the device role, and can only touch that device's own boards and folders.
- **Pairing without a terminal:**
  - The first time the device app runs, `http://127.0.0.1:4320` shows a setup page asking for:
    - the hub URL;
    - the hub password (for now; an account login later);
    - a device name (default: the computer name).
  - The device app sends the password to the hub once, receives a device token, saves only the token, and shows the board.
  - Pairing codes stay as a fallback, but are no longer the main path.
- **Device app process (no new dependencies):**
  - It is the existing `runner/` code, plus the local web server (`runner/localui.js`).
  - One PowerShell install script registers it to start hidden at log-on (Task Scheduler, the existing `install-autostart.ps1 -Role runner` logic). The same script adds a Start Menu shortcut "Taskpilot" that opens `http://127.0.0.1:4320`, and opens the setup page once.
  - The script is run once. A double-clickable `install-device.cmd` wraps it, because the owner never types in a terminal. That is the only file they touch, and only once.
- **Moving, removing and re-pairing devices:**
  - **Move to…** (the existing admin action) moves the device's **boards** together with its folders and tasks, so a board and its folders always share a device.
  - **Re-pairing** keeps the device id, so the device keeps its boards.
  - **Removing** a device leaves its boards in the list, disabled, with "Device removed". These orphaned boards are the one case a remote may delete, so a lost laptop never leaves undeletable boards.
- **Securing the local device page (`127.0.0.1:4320`):**
  - The local server answers only requests whose `Host` is `127.0.0.1:4320` or `localhost:4320`, which blocks DNS rebinding.
  - State-changing requests must also have a matching `Origin` (or none), plus `Content-Type: application/json`, the same rule the hub uses. This blocks other websites from posting to it.
  - It listens on loopback only.
  - Other Windows users on the same PC are out of scope. The owner is the only user.
- **No password is stored on the device:**
  - The device token is what proves "this is the device". The hub accepts `X-Taskpilot-Device: <token>` on `/api/*` as an authenticated **device** session for that device. No hub login cookie is needed for the local page.
  - Only the local proxy knows the token. It is read from `runner/config.json` and never sent to the browser.
  - The hub password is used once at setup to obtain the token, then discarded. The config file holds the token only, as it does today.
  - Remote browsers still log in with the password. A device token without the header path (`/runner/*`) keeps its current meaning.
- **The device app requires `HUB_PASSWORD` on the hub.** The Docker hub always has one. A native hub without a password still works for remote use on localhost, but `pair-login` refuses with "Set HUB_PASSWORD on the hub first". There, pairing codes remain the way to pair.
- **A board with no folders** (new, or emptied by migration) shows "No folders yet. Connect one from <device>." Remotes cannot create tasks on it (400 "Connect a folder to this board first", as today). The owning device can connect folders.
- **Board disabled when its device is offline:**
  - The board stays in the list with the device name and "Laptop is offline", and cannot be selected.
  - If it was the open board, the main area shows the same message instead of the columns.
  - Its tasks keep their state. Queued ones wait, as today.
- **Existing data:** today's boards may mix folders from different devices.
  - On upgrade each board gets `deviceId` from its first folder's device.
  - Folders from another device are dropped from that board. Their tasks are kept, with a log line saying the folder moved.
  - Boards with no folders get the first paired device.
  - The owner's current data is empty, so this is mostly for safety.
- **The PC as a device:**
  - The hub runs in Docker on the PC, and the PC also runs the device app (same as the runner today).
  - On the PC, the owner opens "Taskpilot" from the Start Menu (device mode, `:4320`) to create boards.
  - `http://localhost:4321` (the hub directly) stays a remote view.

## Design

### Data

- `board.deviceId`: required for new boards. Set by the hub from the device role, never from the request body.
- `folder.deviceId`: already exists. A folder can only be attached to boards with the same `deviceId`.
- `publicState()` adds `board.online` (the owning device's online flag) and `viewer: { role: 'device'|'remote', deviceId }`. The UI uses these to show or hide controls.

### Hub roles and route rules

| Route | Remote | Device (own boards/folders only) |
|---|---|---|
| GET state, events, devices | yes | yes |
| POST/PATCH/DELETE `/api/boards` | **403 "Boards can only be changed from the device that owns them"** | yes, `deviceId` = caller |
| POST/PATCH/DELETE `/api/folders` | **403** | yes, the folder is added to the caller's device |
| POST `/api/tasks` | yes, if the board's device is online, else 409 `<device> is offline` | yes |
| task actions, DELETE task | yes (existing offline rules stay) | yes |
| device management (pair code, remove, move-to) | yes (owner's admin screen) | yes |

- The device role is granted by a valid, non-removed device token in `X-Taskpilot-Device` on an `/api/*` request. Only the local proxy sends this header.
- Every other `/api/*` request needs the normal login session and gets the remote role.
- The device app's local server only listens on `127.0.0.1`, checks `Host`/`Origin`, and is never exposed through Tailscale.
- Remote exception: DELETE `/api/boards/:id` is allowed when the board's device is removed (orphaned board).
- Move-to also moves boards (see Calls).

### Device app (`runner/`)

- New `runner/localui.js`, listening on `127.0.0.1:4320` (configurable):
  - serves `web/` (the same UI files as the hub, read from the repo);
  - forwards `/api/*` to `cfg.hubUrl`, adding `X-Taskpilot-Device` and the device app's hub session cookie;
  - streams `/api/events` through without buffering;
  - serves `/setup` (the pairing page) while the device is unpaired, and redirects `/` there.
- Pairing by password: new hub route `POST /runner/pair-login {password, name, deviceId?}` returns `{deviceId, token}`. It takes the hub password instead of a code (the same login rate limit applies), and re-pairs an existing `deviceId` the same way `--pair` does today.
- The local UI needs no hub login: the proxy authenticates every forwarded `/api/*` call with the device token. If the token is rejected because the device was removed, the local UI shows the setup page again.
- The terminal pairing prompt in `runner/index.js` is kept for headless use.

### UI (`web/`)

- In **remote** role:
  - Hide **New board**, **Connect folder**, **Delete board**, folder remove buttons and rename.
  - Show a one-line hint where New board was: "Create boards from Taskpilot on your PC or laptop."
- In **device** role:
  - Show the board controls only for boards owned by this device.
  - Boards of other devices behave as in remote role.
  - The New board modal no longer has a device picker. Its folder list is this device's folders only.
- Board list:
  - each board shows its device name;
  - an offline board is `aria-disabled`, not clickable, with "<device> is offline".
- The composer's folder pills only list the board's folders (unchanged). The device picker in "Connect folder" goes away.

### Install

- `install-device.cmd` (double-click, one time):
  - checks Node and Git;
  - runs `scripts/install-autostart.ps1 -Role runner`, with the existing log-on task, extended to also create the Start Menu shortcut;
  - starts the device app hidden;
  - opens `http://127.0.0.1:4320/setup`.
- `start-runner.cmd` stays for troubleshooting, but the README no longer tells the owner to use it.
- `start-docker.cmd` stays for the hub. It is optional once Docker Desktop starts at sign-in.

## Left to the builder

- Exact names of the header and the hub route, and the cookie storage format in the device app.
- How the local server finds `web/`: path relative to the repo.
- Setup page layout, which should reuse the login card styles.
- Tests, at least:
  - remote gets 403 on board and folder routes;
  - the device can only manage its own boards;
  - a task on an offline board's device gets 409;
  - `pair-login` works and is rate-limited;
  - the local UI proxy adds the device header and streams SSE;
  - migration of mixed boards;
  - the UI hides board controls in remote role (manual browser check).

## Later (not now)

- A real tray app or installer (.exe), when the project accepts a packaging dependency.
- Approach 2: board data lives on the device, and the hub only relays (for public privacy).
- Accounts and Google Authenticator 2FA, replacing the shared hub password for public use.
