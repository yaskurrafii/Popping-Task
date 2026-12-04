# Hub + Device Runners Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Split Taskpilot into a hub that only coordinates, plus a runner on each device that runs `claude -p` on that device's folders. The phone works as a remote over Tailscale. Tasks pause instead of failing on a Claude usage limit or a lost connection.

**Architecture:** The hub (`server/`) keeps the board, the JSON store, the web UI, login and device pairing. It sends commands to runners and applies the events they send back. Each runner (`runner/`) connects out to the hub over plain HTTP: it long-polls for commands and POSTs events, with an outbox on disk. It runs today's agent code against a local task record. Shared field names and message types live in `shared/protocol.js`.

**Tech Stack:** Node.js ≥ 20, no npm dependencies, `node:test` for tests, plain HTML/CSS/JS frontend, Windows Task Scheduler, Tailscale Serve.

**Spec:** `docs/superpowers/specs/2026-12-04-multi-device-runners-design.md`

## Global Constraints

- No npm dependencies. Use only Node built-ins (`http`, `crypto`, `child_process`, `fs`, `node:test`, global `fetch`).
- `"engines": { "node": ">=20" }` stays.
- The hub never spawns `claude`, never runs git, and never clones repos. After Task 7, nothing under `server/` may require `child_process`.
- The hub's default `HOST` is `127.0.0.1`. If `HOST` is anything else and `HUB_PASSWORD` is empty, the hub refuses to start.
- The pairing code expires after 10 minutes and works once.
- A device counts as online while it has an open long-poll or has posted within the last 30 seconds.
- Usage limit with no reset time given: retry every 15 minutes.
- Network back-off: 30 s → 1 min → 2 min → 5 min, then every 5 min. Give up after 6 hours, or after 5 resumes in a row that each die within 2 minutes.
- An agent never commits to or changes the default branch. Today's `BLOCKED_TOOLS` and the per-task branch stay.
- UI copy is fixed by the spec. Use these strings exactly, with `<device>` filled in:
  - `Waiting for <device> to come online`
  - `Waiting for the Claude limit to reset`
  - `Paused: usage limit`
  - `Claude limit reached on <device>, resumes at HH:MM`
  - `Reconnecting`
  - `<device> went offline, still working locally`
  - `Offline · last seen N min ago`
  - `<device> is offline`
  - `Pick folders from one device`
  - `Needs a device`
- Windows is the main platform. Paths are compared case-insensitively after `path.resolve`.

## Review Focus

1. **A path that climbs out of an allowed root** (`C:\Users\me\..\..\Windows`, or a symlink/junction) is rejected after it is resolved. Test: Task 7.
2. **"Resets 3pm" read at 4 pm** means 3 pm tomorrow, not a time in the past. A reset time with a timezone in brackets uses that timezone. Test: Task 9.
3. **A device is removed on the hub while its runner is working.** The runner gets 401 and stops its agents. It keeps its worktrees and shows `This device was removed from the hub. Pair it again to continue.` It does not retry forever. Test: Task 6.
4. **The pairing code is guessed or reused.** A used or expired code fails. After 5 wrong codes in one minute, pairing is locked for that minute. Test: Task 2.
5. **The same command arrives twice** (two tabs, or a resend after a lost reply). Approve, answer and delete are applied once. The runner ignores a command whose `id` it has already acked. Test: Task 7.

---

## File structure

```
shared/protocol.js        message types, task fields owned by the runner, small helpers
server/index.js           hub: createHub() + startup; routes; static files; SSE
server/store.js           JSON store (adds devices, pairing state; load(dir))
server/auth.js            password login, session cookies, guard middleware
server/devices.js         pairing, tokens, online status, per-device command queues, long-poll
server/events.js          applies runner events to hub tasks (seq de-dupe)
server/scheduler.js       decides which queued task goes to which online device
runner/index.js           entry: load config, pair if needed, main loop
runner/config.js          runner/config.json read/write, defaults, allowed roots
runner/hubclient.js       long-poll commands, POST events, back-off, 401 handling
runner/outbox.js          on-disk event queue with seq numbers
runner/localstore.js      local task records (runner/data/tasks.json) with the old store API
runner/agent.js           today's server/runner.js, moved and adapted (spawn, stream-json, finish)
runner/commands.js        maps hub commands to agent actions; command-id de-dupe
runner/askserver.js       127.0.0.1 HTTP server for the ask_user MCP tool
runner/folders.js         validate or clone folders under allowed roots
runner/limits.js          classify claude exits (limit / network / error), parse reset times
runner/recovery.js        resume after restart, pause/resume timers, connectivity checks
runner/git.js, runner/github.js, runner/mcp-ask.js   moved from server/
web/…                     login, devices, statuses, phone layout, manifest, service worker
scripts/install-autostart.ps1, start-hub.cmd, start-runner.cmd
test/*.test.js, test/fixtures/fake-claude.js
```

---

### Task 1: Hub can be created in tests, and has a login

**Files:**
- Modify: `server/index.js` (wrap the server in `createHub`; start only when it is the main module)
- Modify: `server/store.js` (`load(dataDir)`)
- Create: `server/auth.js`
- Modify: `package.json` (scripts)
- Test: `test/auth.test.js`, `test/helpers.js`

**Interfaces:**
- Produces:
  - `createHub({ dataDir, port = 0, host = '127.0.0.1', password = process.env.HUB_PASSWORD }) -> Promise<{ url: string, close(): Promise<void>, store }>`. It throws `Error('Set HUB_PASSWORD before listening on <host>')` when host is not loopback and the password is empty.
  - `store.load(dataDir?: string)`. It defaults to `<root>/data`.
  - `auth.js`:
    - `createAuth(password) -> { login(req, res, body): {ok:true}, check(req): boolean, logout(req, res) }`.
    - Cookie `tp_session`: 32 random bytes in hex, `HttpOnly; SameSite=Lax; Path=/`, plus `Secure` when `x-forwarded-proto` is `https`. Sessions are in memory and last 30 days.
  - Routes:
    - `POST /api/login {password}`, `POST /api/logout`, `GET /api/me -> {authed:boolean, passwordSet:boolean}`.
    - Every other `/api/*` route returns 401 `{error:'Log in first'}` when a password is set and no session is valid.
    - Static files stay public.
  - `test/helpers.js`: `startHub(opts) -> {url, close, store, fetchJson(path, {method, body, cookie}), login() -> cookie}`. Each call uses a fresh temp dir.
  - `package.json` scripts:
    - `"start": "node server/index.js"`
    - `"hub": "node server/index.js"`
    - `"runner": "node runner/index.js"`
    - `"test": "node --test test/"`

- [ ] **Step 1: Write the failing tests.** Add `test/auth.test.js` with these cases:
  - `no password: /api/state is open`
  - `with password: /api/state is 401 until POST /api/login with the right password, then 200 with the cookie`
  - `wrong password returns 401 {error:'Wrong password'}`
  - `createHub rejects host 0.0.0.0 without password`. Assert the message is `Set HUB_PASSWORD before listening on 0.0.0.0`.
- [ ] **Step 2: Run `node --test test/auth.test.js`.** Expect a FAIL because `createHub` is not exported.
- [ ] **Step 3: Implement `createHub`, `store.load(dataDir)` and `server/auth.js`.** Compare passwords with `crypto.timingSafeEqual` on their sha256 digests. `node server/index.js` still starts on `PORT`/`HOST` from `.env`.
- [ ] **Step 4: Run `npm test`.** Expect all tests to pass. Then run `node server/index.js`, open http://localhost:4321, and check that the board loads with no password set.
- [ ] **Step 5: Commit** with the message `feat(hub): createHub for tests, password login`.

### Task 2: Devices and pairing

**Files:**
- Create: `server/devices.js`
- Modify: `server/store.js` (`db.devices = []`), `server/index.js` (routes)
- Test: `test/devices.test.js`

**Interfaces:**
- Consumes: `createHub`, `startHub` (Task 1).
- Produces:
  - A device record: `{ id:'d_…', name, tokenHash, createdAt, lastSeenAt, maxConcurrent:2, claudeOk:null, limit:null|{until:number|null, note}, removed:false }`.
  - Routes:
    - `POST /api/devices/pair-code` (needs a session) returns `{code, expiresAt}`. The code is 8 digits.
    - `POST /runner/pair {code, name}` returns `{deviceId, token}`. The token is 32 bytes hex; the hub stores only its sha256.
    - `GET /api/devices` returns `[{id, name, online, lastSeenAt, running, claudeOk, limit}]`.
    - `DELETE /api/devices/:id` sets `removed:true` and clears `tokenHash`.
  - `devices.authRunner(req) -> device | null` reads `Authorization: Bearer <token>`. It returns null for a removed device.
  - `devices.isOnline(device, now) -> boolean` uses the 30 s rule from Global Constraints, or an open long-poll.

- [ ] **Step 1: Write the failing tests:**
  - `pair-code then /runner/pair returns a token that authRunner accepts`
  - `a code works once`
  - `a code expires after 10 minutes`. Inject the clock with `devices.setNow(fn)`.
  - `5 wrong codes lock pairing for 60 s` (Review Focus 4)
  - `removed device token is rejected with 401`
  - `device name defaults to "Device N" when empty, max 40 chars`
- [ ] **Step 2: Run `node --test test/devices.test.js`.** Expect FAIL.
- [ ] **Step 3: Implement `server/devices.js` and the routes.**
- [ ] **Step 4: Run `npm test`.** Expect PASS.
- [ ] **Step 5: Commit** with the message `feat(hub): device pairing with one-time codes`.

### Task 3: Command queue, long-poll and event ingest

**Files:**
- Create: `shared/protocol.js`, `server/events.js`
- Modify: `server/devices.js` (queues, long-poll), `server/index.js` (runner routes)
- Test: `test/protocol.test.js`

**Interfaces:**
- Produces `shared/protocol.js`:
  - `COMMANDS`: `run`, `answer`, `nudge`, `requeue`, `changes`, `approve`, `retry`, `resume`, `delete`, `addFolder`.
  - `EVENTS`: `task.update`, `task.log`, `task.question`, `folder.result`, `device.status`.
  - `RUNNER_TASK_FIELDS`: `status`, `progress`, `todos`, `question`, `summary`, `costUsd`, `error`, `branch`, `worktrees`, `startedAt`, `finishedAt`, `doneAt`, `lastActivityAt`, `pause`, `hold`. A `task.update` patch may only set these fields; any other key is dropped.
  - `STATUSES`: `queue`, `doing`, `paused`, `review`, `done`, `failed`.
  - `pause` is shaped `{kind:'limit'|'network'|'offline', until:number|null, note:string}`.
- Produces in `devices.js`:
  - `enqueue(deviceId, {type, taskId?, payload}) -> command`, where a command is `{id:'c_…', type, taskId, payload, at}`.
  - `GET /runner/commands?wait=25` returns `{commands:[…]}`. It answers at once when commands are pending, otherwise after up to 25 s. Commands stay pending until acked.
  - `POST /runner/events {events:[{seq, type, …}], ack:[commandId]}` returns `{ackSeq}`. An event with `seq <= device.lastSeq` is skipped.
- Produces in `events.js`: `applyEvent(device, ev)`.
  - `task.update`: `Object.assign` of the whitelisted patch.
  - `task.log`: `store.log(t, entry.kind, entry.text, rest)`.
  - `task.question`: sets `t.question`.
  - `device.status`: sets `claudeOk`, `limit`, `maxConcurrent`, `running`.
  - Events for a task that belongs to another device are ignored.

- [ ] **Step 1: Write the failing tests:**
  - `long-poll returns a queued command immediately`
  - `long-poll returns [] after wait when nothing is queued`. Use `wait=1`.
  - `acked command is not returned again; unacked is`
  - `events with seq <= lastSeq are skipped`
  - `task.update ignores fields not in RUNNER_TASK_FIELDS`. Send `{title:'x', status:'doing'}` and check that only the status changed.
  - `events for a task owned by another device are ignored`
- [ ] **Step 2: Run `node --test test/protocol.test.js`.** Expect FAIL.
- [ ] **Step 3: Implement `shared/protocol.js`, the queue and long-poll in `devices.js`, and `server/events.js`.**
- [ ] **Step 4: Run `npm test`.** Expect PASS.
- [ ] **Step 5: Commit** with the message `feat(hub): runner command queue and event ingest`.

### Task 4: Hub scheduler, task actions as commands, migration

**Files:**
- Create: `server/scheduler.js`
- Modify: `server/index.js` (task routes, folder/board delete guards, startup)
- Test: `test/scheduler.test.js`

**Interfaces:**
- Consumes: `enqueue`, `isOnline` (Tasks 2-3).
- Produces:
  - `folder.deviceId` and `task.deviceId`.
  - `scheduler.tick(now)`:
    - A queued, not-held task is a candidate when its device is online, its device has no `limit`, and the device's running count (`doing` or `paused` tasks on it) is below `maxConcurrent`.
    - The oldest candidate gets a `run` command and is marked `t.dispatchedAt`. A task with `dispatchedAt` set is not dispatched again until the runner reports a status for it, or 60 s pass.
    - The `run` payload is `{task:{id,key,title,details,model,folderIds,branch,sessionId,worktrees}}`.
  - `scheduler.waitingNote(t, now) -> string|null`, which returns one of:
    - `Waiting for <device> to come online`
    - `Waiting for the Claude limit to reset`
    - `<device> went offline, still working locally` (for `doing` tasks)
    - `Needs a device`
    - `Device removed`, when the task's device has `removed:true`. Such folders are shown with `device removed`, and `POST /api/tasks` on them returns 400 `This folder's device was removed`.
  - `publicState().tasks[i].waiting` is set from `waitingNote`. `publicState().devices` is the list from `GET /api/devices`.
  - `POST /api/tasks` returns 400 `Pick folders from one device` when the chosen folders are on different devices. The new task gets `deviceId` from its folders.
  - `POST /api/tasks/:id/:action`:
    - `start`, `retry`, `nudge`, `requeue`, `approve`, `answer`, `changes` and `resume` enqueue a command of the same name.
    - When the device is offline they return 409 `<device> is offline`.
    - `start` clears `hold` and calls `tick`.
  - `DELETE /api/tasks/:id` removes the task from the hub at once and enqueues `delete` for its device, even when the device is offline.
  - Migration, `migrateOnPair(device)`:
    - When the first device pairs and there are folders without `deviceId`, they all get that device. So do their tasks.
    - Tasks that were `doing` become `queue` with `sessionId` kept, so the runner resumes them.
    - Until then, those tasks show `Needs a device`.
  - `runner.recover()` and `runner.tick` calls are removed from `server/index.js`. The hub no longer marks tasks failed on restart.

- [ ] **Step 1: Write the failing tests:**
  - `queued task is dispatched to its online device as a run command`
  - `offline device: task stays queued with waiting "Waiting for Laptop to come online"`
  - `device with limit gets no new run; waiting is "Waiting for the Claude limit to reset"`
  - `maxConcurrent respected`
  - `task with folders from two devices is rejected with "Pick folders from one device"`
  - `answer to an offline device returns 409 "<name> is offline" and keeps the question`
  - `delete of a task on an offline device removes it and leaves a delete command queued`
  - `first pairing assigns legacy folders and tasks; doing becomes queue with sessionId kept`
  - `removed device: its tasks show "Device removed" and new tasks on its folders are rejected`
- [ ] **Step 2: Run `node --test test/scheduler.test.js`.** Expect FAIL.
- [ ] **Step 3: Implement `server/scheduler.js` and the route changes.** Run `tick` every 2 s and after each runner event.
- [ ] **Step 4: Run `npm test`.** Expect PASS.
- [ ] **Step 5: Commit** with the message `feat(hub): dispatch tasks to device runners`.

### Task 5: Connect folder through the runner

**Files:**
- Modify: `server/index.js` (`POST /api/folders`, remove `addFolder`, `git` and `WORKSPACE`), `server/events.js` (`folder.result`)
- Test: `test/folders-hub.test.js`

**Interfaces:**
- Produces:
  - `POST /api/folders {deviceId, input}`:
    - It enqueues `addFolder {reqId, input}` and waits up to 180 s for the matching `folder.result {reqId, folder?|error?}`.
    - On success it stores `{id, name (unique), deviceId, path, repoRoot, remote, slug, defaultBranch, addedAt}` and returns `{folder}`.
    - An offline device gets 409 `<device> is offline`. A runner error is returned as 400 with the runner's message. A timeout gets 504 `The device did not answer in time`.
  - Adding the same `deviceId` + path twice returns the existing folder.

- [ ] **Step 1: Write the failing tests:**
  - `folder added when runner answers folder.result`. The test plays the runner, using the Task 3 routes.
  - `offline device rejected`
  - `runner error passed through`
  - `same path on same device returns existing folder`
- [ ] **Step 2: Run the tests.** Expect FAIL.
- [ ] **Step 3: Implement the changes.**
- [ ] **Step 4: Run `npm test`.** Expect PASS.
- [ ] **Step 5: Commit** with the message `feat(hub): connect folders through the owning runner`.

### Task 6: Runner skeleton: config, pairing, hub client, outbox

**Files:**
- Create: `runner/index.js`, `runner/config.js`, `runner/hubclient.js`, `runner/outbox.js`
- Modify: `.gitignore` (`runner/config.json`, `runner/data/`, `runner/workspace/`)
- Test: `test/runner-client.test.js`

**Interfaces:**
- Consumes: the hub routes from Tasks 2-3, and `startHub` for tests.
- Produces:
  - `config.load(dir) -> {hubUrl, deviceName, token, deviceId, maxConcurrent:2, allowedRoots:[os.homedir()], githubToken:'', claude:{bin:'claude', prefixArgs:[]}, allowedTools:null}`.
  - `config.save(dir, cfg)` writes JSON; `runner/config.json` is git-ignored.
  - `outbox.create(file) -> { push(ev): number /*assigned seq*/, pending(): ev[], ackUpTo(seq), size }`. Seq numbers only increase and survive restarts.
  - `hubclient.create({cfg, outbox, onCommand:(cmd)=>Promise<void>, onRemoved:()=>void}) -> { start(), stop(), flush(): Promise<void> }`:
    - It polls `/runner/commands?wait=25` and calls `onCommand` for each command in order.
    - It acks a command once `onCommand` resolves or throws; a throw becomes a `task.log` Error event.
    - It POSTs pending events up to 100 at a time.
    - On a network error it backs off 1 s → 2 s → 5 s → 10 s, then stays at 10 s.
    - On 401 it calls `onRemoved` and stops. It prints `This device was removed from the hub. Pair it again to continue.`
  - `runner/index.js`:
    - With no token it asks in the terminal for the hub URL, the pairing code and the device name (default `os.hostname()`), then calls `/runner/pair` and saves the config.
    - `node runner/index.js --pair` forces pairing again.

- [ ] **Step 1: Write the failing tests** against a real `startHub()`:
  - `pairs and receives a queued command`
  - `events survive a runner restart and are delivered once`. Push 3 events, recreate the outbox from the file, flush, and check that the hub applied 3.
  - `hub down then up: events are delivered after reconnect`. Close the hub and start a new one on the same `dataDir` and port.
  - `401 calls onRemoved and stops polling` (Review Focus 3)
- [ ] **Step 2: Run `node --test test/runner-client.test.js`.** Expect FAIL.
- [ ] **Step 3: Implement the four runner files.**
- [ ] **Step 4: Run `npm test`.** Expect PASS.
- [ ] **Step 5: Commit** with the message `feat(runner): config, pairing, hub client with on-disk outbox`.

### Task 7: Move the agent to the runner

**Files:**
- Move: `server/runner.js` → `runner/agent.js`; `server/git.js`, `server/github.js`, `server/mcp-ask.js` → `runner/`
- Create: `runner/localstore.js`, `runner/commands.js`, `runner/askserver.js`, `runner/folders.js`, `test/fixtures/fake-claude.js`
- Test: `test/agent.test.js`, `test/folders-runner.test.js`

**Interfaces:**
- Consumes: `outbox.push`, `protocol` (Tasks 3, 6).
- Produces:
  - `localstore.create(dir, outbox)`:
    - It has the same API `agent.js` already uses: `task(id)`, `folder(id)`, `save()`, `log(t, kind, text, extra)`, `id(prefix)`, and `db.tasks`.
    - `save()` writes `runner/data/tasks.json` and pushes a `task.update` event per changed task, with only the `RUNNER_TASK_FIELDS` that changed.
    - `log()` pushes `task.log`.
    - Local records keep `sessionId`, `worktrees` (with paths) and `folders:[{id, path}]`.
  - `folders.add(cfg, input) -> {name, path, repoRoot, remote, slug, defaultBranch}`:
    - The path is resolved with `fs.realpathSync.native`, and the result must be under one of `cfg.allowedRoots` or `runner/workspace`. Otherwise it throws `That folder is outside the folders this device allows (<roots>)`.
    - A URL is cloned into `runner/workspace/<repo>`.
    - It keeps today's checks and messages from `addFolder` in the old `server/index.js`.
  - `commands.handle(cmd)`:
    - `run` upserts the local task from the payload, then starts the agent.
    - The other types (`answer`, `nudge`, `requeue`, `changes`, `approve`, `retry`, `resume`, `delete`) call today's functions of the same name.
    - `addFolder` pushes `folder.result`.
    - A command `id` already handled (kept in `runner/data/handled.json`, last 500) is skipped (Review Focus 5).
  - `askserver.start() -> {port, secret}` serves today's `/internal/ask` and `/internal/answer`. `ask` pushes a `task.question` event and waits for an `answer` command.
  - `agent.js`:
    - It spawns `cfg.claude.bin` with `cfg.claude.prefixArgs` before today's args, and uses `cfg.allowedTools` or `DEFAULT_TOOLS`.
    - `github.token()` reads `cfg.githubToken`.
    - Worktrees go under `runner/.taskpilot/`.
  - `test/fixtures/fake-claude.js` is run as `node fake-claude.js`. It reads stdin, then prints the stream-json lines listed in the JSON file named by env `FAKE_CLAUDE_SCRIPT`. Each entry is `{line}`, `{sleep:ms}` or `{exit:code}`. It covers init, assistant tool_use, an `ask_user` call made through the real MCP config, and result.

- [ ] **Step 1: Write the failing tests** in `test/agent.test.js`, using a temp git repo, the fake claude and a real hub:
  - `run command: task goes doing → review on the hub, with a commit on taskpilot/t-1-… and log entries`
  - `ask_user: hub task gets a question; answer command lets the run finish`
  - `the same approve command twice merges/marks done once`
  - `delete command removes the worktree and the local record`
- [ ] **Step 2: Write the failing tests** in `test/folders-runner.test.js`:
  - `repo under allowed root is accepted`
  - `C:\allowed\..\outside is rejected` (Review Focus 1)
  - `a junction inside the root pointing outside is rejected`. Skip it when `mklink /J` is not available.
  - `non-repo folder gives today's message`
- [ ] **Step 3: Run `npm test`.** Expect FAIL.
- [ ] **Step 4: Move and adapt the files.** Remove `child_process` and the git and agent requires from `server/`.
- [ ] **Step 5: Run `npm test`.** Expect PASS. Then grep that `server/` has no `child_process`.
- [ ] **Step 6: Commit** with the message `feat(runner): run agents on the owning device`.

### Task 8: Runner restart recovery

**Files:**
- Create: `runner/recovery.js`
- Modify: `runner/agent.js` (finishing state), `runner/index.js` (call `recover` on start)
- Test: `test/recovery.test.js`

**Interfaces:**
- Consumes: `localstore`, `agent` (Task 7).
- Produces:
  - `recovery.recover({store, agent}) -> Promise<void>`, run once at runner start, before polling:
    - Local tasks in `doing` resume with `--resume` and the message `You were interrupted (the device restarted). Check the state of your worktree, then continue the task.`
    - Tasks in the local substate `finishing` (set by `agent.finish` before the commit step, cleared after) run `finish` again without the agent.
    - Tasks with no `sessionId`, or whose worktree is missing, become `failed` with `Could not resume after a restart: <reason>`.
  - `paused` tasks are left to Task 9's timers.
  - Before polling, the runner runs `claude auth status` and pushes `device.status {claudeOk, maxConcurrent, running}`. When the result is `loggedIn:false`, it also logs `Claude Code is not logged in on this device. Run: claude auth login` to the console, and the Devices panel shows it.

- [ ] **Step 1: Write the failing tests:**
  - `doing task with sessionId is resumed and reaches review`. The fake claude must see `--resume <id>` in its argv.
  - `finishing task only re-runs commit/push`. Use a fake claude script that fails if it is called.
  - `missing worktree → failed with reason`
  - `startup pushes device.status with claudeOk from claude auth status`. Make the fake claude answer `auth status`.
- [ ] **Step 2: Run the tests.** Expect FAIL.
- [ ] **Step 3: Implement the recovery.**
- [ ] **Step 4: Run `npm test`.** Expect PASS.
- [ ] **Step 5: Commit** with the message `feat(runner): resume work after a restart`.

### Task 9: Usage limit and lost connections

**Files:**
- Create: `runner/limits.js`
- Modify: `runner/agent.js` (`onExit` classification, push retry), `runner/recovery.js` (timers, connectivity), `runner/commands.js` (`resume`)
- Test: `test/limits.test.js`, `test/pause.test.js`, `test/fixtures/claude-outputs/*.txt`

**Interfaces:**
- Produces:
  - `limits.classify({result, stderr, code}) -> {kind:'limit', until:number|null} | {kind:'network'} | {kind:'error'}`. The limit and network patterns live only here.
    - Limit: `usage limit`, `limit reached`, `rate_limit_error`, HTTP `429`. Read a reset time from `|<epoch seconds>` or from `resets <time>[ (<IANA tz>)]`.
    - Network: `ECONNRESET`, `ECONNREFUSED`, `ETIMEDOUT`, `ENOTFOUND`, `EAI_AGAIN`, `Connection error`, `overloaded_error`, `API Error: 5\d\d`, `529`.
  - `limits.parseReset(text, now, tz?) -> number|null`. `resets 3pm` read at 16:00 gives 15:00 the next day (Review Focus 2).
  - On a `limit`, the agent:
    - sets `status:'paused'` and `pause:{kind:'limit', until, note:'Claude limit reached on <device>, resumes at HH:MM'}`;
    - pushes `device.status` with `limit:{until, note}`;
    - starts no new run. If a `run` command still arrives while the device is limited, the runner acks it and pushes `task.update {status:'queue'}` for that task. The hub clears `dispatchedAt` when a status arrives and does not dispatch to a limited device.
    - At `until` plus 60 s, or every 15 min when `until` is null, it first runs a cheap check: `claude -p "Reply with OK" --model haiku --output-format json`. If the check passes, it clears the limit and resumes paused tasks one at a time with `Claude's usage limit was reached and has reset. Check your worktree, then continue.`
  - On `network`, the agent sets `status:'paused'` and `pause:{kind:'network', until:null, note:'Reconnecting'}`. It waits with the Global Constraints back-off until `fetch('https://api.anthropic.com', {method:'HEAD'})` gets any HTTP response. Then it resumes with `The network connection dropped. Check your worktree, then continue.` It stops and fails after the give-up rule.
  - In `finish`, a network error during push is retried with the same back-off. The agent is not rerun.
  - The `resume` command means Resume now: it runs the check, then resumes at once.

- [ ] **Step 1: Capture real samples.** Run `claude -p` with a broken `ANTHROPIC_BASE_URL=http://127.0.0.1:9` and save the output and stderr as `network-refused.txt`. Write `limit-epoch.txt` and `limit-resets.txt` from the formats Claude Code prints. A comment at the top of each file says where it came from.
- [ ] **Step 2: Write the failing tests** in `test/limits.test.js`:
  - one test per sample file
  - `resets 3pm at 16:00 → tomorrow 15:00`
  - `resets 3:30pm (Asia/Jakarta)`
  - `epoch form`
  - `unknown error → kind error`
- [ ] **Step 3: Write the failing tests** in `test/pause.test.js`, using the fake claude and an injected clock:
  - `limit → paused with note, device.status limit, no new run, resumes after until`
  - `limit without reset → retries every 15 min`
  - `network → Reconnecting, resumes when check passes`
  - `5 quick deaths → failed`
  - `push network error retried without rerunning agent`
- [ ] **Step 4: Run the tests.** Expect FAIL.
- [ ] **Step 5: Implement the changes.**
- [ ] **Step 6: Run `npm test`.** Expect PASS.
- [ ] **Step 7: Commit** with the message `feat(runner): pause on usage limit and network loss`.

### Task 10: Web UI for devices, login and new states

**Files:**
- Modify: `web/index.html`, `web/app.js`, `web/app.css`

**Interfaces:**
- Consumes: `/api/me`, `/api/login`, `/api/devices*`, `publicState().devices`, `task.waiting`, `task.pause`, the 409 messages.
- Produces:
  - **Login screen:** a password field and a Log in button. Any 401, including on the SSE connection, shows it.
  - **Devices panel,** opened from the header: one row per device with a dot (green online / grey offline), `Offline · last seen N min ago`, a limit note, the running count and a Remove button. **Add device** shows the 8-digit code, the expiry countdown and the line `On the device, run start-runner.cmd and enter this code`.
  - **Connect folder** (board panel and New board modal) gets a device select first. Offline devices are shown as disabled.
  - **Cards and popup:**
    - `paused` + limit: amber note, plus **Resume now** and **Move back to queue**.
    - `paused` + network: `Reconnecting`.
    - The `waiting` note is shown under the title.
    - Buttons are disabled with the title `<device> is offline` when the device is offline.
  - **Header banner per limited device:** `<device>: Claude limit reached, resumes HH:MM`.

- [ ] **Step 1: Implement the UI changes.**
- [ ] **Step 2: Verify in the browser.** Start a hub with `HUB_PASSWORD` and one runner (fake claude, via `CLAUDE_BIN`). Check:
  - login, and then logout;
  - pairing from the UI;
  - connecting a folder;
  - running a task to review;
  - stopping the runner shows `Offline`, and the task's buttons are disabled;
  - a limit sample (fake claude) shows the amber note and the banner.
- [ ] **Step 3: Run `npm test`.** Expect PASS.
- [ ] **Step 4: Commit** with the message `feat(web): login, devices, paused and offline states`.

### Task 11: Phone layout and installable app

**Files:**
- Modify: `web/app.css`, `web/app.js`, `web/index.html`
- Create: `web/manifest.webmanifest`, `web/sw.js`, `web/icon.svg`, `web/icon-192.png`, `web/icon-512.png`

**Interfaces:**
- Produces:
  - Below 700 px wide:
    - the board list moves into a menu button;
    - the columns become tabs `Queued · Working · Review · Done`, with counts, and only one column shows at a time;
    - the task popup goes full-screen;
    - answer options are at least 48 px tall.
  - The selected tab is kept in localStorage `tp.tab`.
  - The manifest has `name` Taskpilot, `display: standalone`, `start_url: /`, and the icons. `sw.js` caches only the app shell (`/`, `/app.css`, `/app.js`, the icons) and never caches `/api/*`.

- [ ] **Step 1: Implement the layout and PWA files.**
- [ ] **Step 2: Verify in the browser** with `resize_window` preset mobile:
  - the tabs switch;
  - the popup is full-screen;
  - answering a question takes one tap plus Send;
  - there is no horizontal scrolling.
  - Then check that `/manifest.webmanifest` and `/sw.js` load without console errors.
- [ ] **Step 3: Commit** with the message `feat(web): phone layout and installable app`.

### Task 12: Start scripts, auto-start and docs

**Files:**
- Rename: `start.cmd` → `start-hub.cmd`
- Create: `start-runner.cmd`, `scripts/install-autostart.ps1`
- Modify: `README.md`, `.env.example`, `package.json`

**Interfaces:**
- Produces:
  - `start-runner.cmd` runs `node runner\index.js` from its own folder, with the same Node check as `start.cmd`.
  - `scripts/install-autostart.ps1 -Role hub|runner`:
    - For the hub, it registers the Task Scheduler task `Taskpilot Hub` with an AtStartup trigger, run as the current user with the password stored (`Register-ScheduledTask … -LogonType Password`, prompting for the password once).
    - For a runner, it registers `Taskpilot Runner` with an AtLogOn trigger for the current user.
    - Both restart on failure (3 tries, 1 minute apart).
    - `-Remove` unregisters the task.
  - `.env.example` adds `HOST=127.0.0.1` and `HUB_PASSWORD=`. It drops the runner-only keys (`MAX_CONCURRENT`, `GITHUB_TOKEN`, `CLAUDE_BIN`, `CLAUDE_ALLOWED_TOOLS`) and points to `runner/config.json` for those.
  - The README gets these sections:
    - "Hub and runners" (what runs where)
    - "Use it from your phone": install Tailscale on the PC and the phone, run `tailscale serve --bg 4321`, open `https://<pc>.<tailnet>.ts.net`, set `HUB_PASSWORD`, then Add to Home Screen.
    - "Pair a device"
    - "Start automatically": the two scripts, and the BIOS "Restore on AC power loss = On" step.
    - "When Claude hits its limit or the network drops".
    - It also keeps the PowerShell script-policy note.

- [ ] **Step 1: Write the scripts and docs.**
- [ ] **Step 2: Verify.**
  - `.\start-hub.cmd` and `.\start-runner.cmd` start, and pairing works end to end against the real `claude` with a throwaway repo.
  - `install-autostart.ps1 -Role runner` registers the task. Check it with `Get-ScheduledTask "Taskpilot Runner"`, then `-Remove` it.
- [ ] **Step 3: Run `npm test`.** Expect PASS.
- [ ] **Step 4: Commit** with the message `feat: start scripts, auto-start, docs for hub and runners`.
