# Folder Picker and Login with GitHub Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In the New board dialog, pick a folder with the Windows folder dialog, or log in with GitHub and pick a
repo from a list (forked first when the account cannot push to it).

**Architecture:** The device app (`runner/device.js`) gets three new parts: a folder picker, a GitHub
device-flow login that keeps the token in `config.json`, and GitHub API calls. The local page answers new
`/local/*` routes with them. Adding a repo still goes through the hub (`POST /api/folders` → `addFolder` command
→ `folders.add` in the runner), now with `{ github: "owner/name" }`. The runner forks, clones and syncs forks with
the token. The UI shows all of this only on the device page.

**Tech Stack:** Node >= 20.3 with no npm dependencies, `node:test`, vanilla JS UI, Windows PowerShell 5.1.

**Spec:** `docs/superpowers/specs/2026-12-09-folder-picker-and-github-login-design.md`. Read it first. Its
"Settled after the builder check" section is part of the requirements.

## Global Constraints

- No npm dependencies. Run tests with `npm test` (`node --test test/`). All 348 existing tests must stay green.
- The GitHub token never goes to the hub, a log line, `.git/config`, a URL or an error message. The device app's
  log already hides `cfg.githubToken` (`log.hide` in `runner/index.js`), and that must keep working.
- New device-only routes are under `/local/*`, go through the local page's existing `checkRequest`, and use POST
  when they change something.
- Scope `repo read:org workflow` (`workflow`: pushes and fork syncs that touch `.github/workflows`). Device-flow endpoints are `https://github.com/login/device/code` and
  `https://github.com/login/oauth/access_token`. The API is `https://api.github.com`. Tests replace both bases.
- UI copy is in English, and short. The device page is the only place with the picker and the GitHub section.
- Clone timeout 10 min (as today), fork wait 2 min, and hub wait 15 min for `{ github }` or URL adds. Path adds
  wait 180 s.

## Review Focus

1. **An existing repo that pushes through Git Credential Manager** (no `github` on its folder record) must never
   get the token header, even while someone is logged in. Pinned in Task 4.
2. **Device-flow responses** `authorization_pending`, `slow_down` (interval +5 s), `expired_token` and
   `access_denied`, plus a network error during polling. Each must end in the right state without a crash.
   Pinned in Task 2.
3. **A folder that already exists in the workspace, with the wrong `origin`** (for example a clone of the
   original when a fork is wanted) gets the next free name and is never reused. Pinned in Task 4.
4. **Sign out while a login is pending, or two Login clicks in a row.** One poll loop only, and a pending login
   is cancelled by Sign out. Pinned in Task 2.
5. **The picker opened twice, or cancelled.** The second open gets 409, and cancel gives `{ path: null }` and no
   add. Pinned in Tasks 3 and 5.

---

### Task 1: GitHub API client with a replaceable base, repo and fork calls

**Files:**
- Modify: `runner/github.js`
- Create: `test/fakegithub.js` (a fake GitHub HTTP server for tests)
- Test: `test/github.test.js`

**Interfaces:**
- Produces, in `runner/github.js` (keep `configure`, `token`, `createPR`, `getPR` and `mergePR` working):
  - `configure(cfg)`: unchanged. `cfg.githubApi` and `cfg.githubWeb` (non-enumerable, test-only) replace
    `https://api.github.com` and `https://github.com`.
  - `token()`: the login token `cfg.githubToken`, else `process.env.GITHUB_TOKEN` (today's order).
  - `tokenSource() -> 'login' | 'env' | ''`
  - `user(tok?) -> Promise<{ login }>`
  - `getRepo(slug) -> Promise<{ slug, private, fork, canPush, defaultBranch, description, pushedAt, parent: slug|'' }>`
  - `listRepos(q) -> Promise<Array<same shape>>`: `/user/repos?affiliation=owner,collaborator,organization_member&sort=pushed&per_page=100`,
    filtered by `q` (case-insensitive substring of the slug). When `q` is `owner/name` or a GitHub URL
    (`git.parseSlug`), the result of `getRepo` for it comes first, if found.
  - `fork(slug) -> Promise<{ slug, defaultBranch }>`: `POST /repos/<slug>/forks`, then `getRepo` on the fork
    every 3 s until it answers 200, for up to 120 s. Otherwise it throws `"GitHub is still creating the fork. Try again in a minute."`.
    An existing fork is returned by GitHub's own endpoint, so nothing extra is needed.
  - `syncFork(slug, branch) -> Promise<void>`: `POST /repos/<slug>/merge-upstream {branch}`. It throws with
    GitHub's message on 409 or 422.
  - A 401 from any call throws an error with `e.unauthorized = true`.
- `test/fakegithub.js` exports `startFakeGithub({ repos, user, onRequest }) -> Promise<{ api, web, requests, close, state }>`.
  It serves the API routes above and the two device-flow routes from Task 2. `state` lets tests set
  device-flow answers.

- [ ] **Step 1: Write the failing tests** in `test/github.test.js`:
  - `listRepos('')` returns the fake's repos with `canPush` from `permissions.push`.
  - `listRepos('vercel/next.js')` puts that repo first, with `canPush: false`.
  - `fork('vercel/next.js')` waits while the fake answers 404 twice, then returns `{ slug: 'me/next.js' }`.
    Use a short poll interval through an optional `{ pollMs, waitMs }` argument.
  - `fork` throws the exact "still creating" message when the fork never appears (`waitMs: 50`).
  - A 401 sets `e.unauthorized`.
  - `token()` prefers `cfg.githubToken` over the environment, and `tokenSource()` reports each.
  - No request URL contains the token.
- [ ] **Step 2: Run** `node --test test/github.test.js`. Expected: FAIL (`listRepos is not a function`).
- [ ] **Step 3: Implement** the functions above and `test/fakegithub.js`.
- [ ] **Step 4: Run** `node --test test/github.test.js test/agent.test.js`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(device): GitHub repo, fork and sync calls`.

### Task 2: Device-flow login that keeps the token in config.json

**Files:**
- Create: `runner/ghlogin.js`, `shared/github-app.js`
- Test: `test/ghlogin.test.js`

**Interfaces:**
- Consumes: `github.user(tok)`, `github.configure` from Task 1.
- `shared/github-app.js`: `module.exports = { clientId: '' }`. Task 8 fills it in. `cfg.githubClientId`
  overrides it.
- Produces `ghlogin.create({ cfg, save, clock = realClock }) -> { start, status, logout, stop }`:
  - `start() -> Promise<{ userCode, verificationUri, expiresAt }>`: `POST <web>/login/device/code` with
    `client_id` and `scope=repo read:org workflow` (Accept JSON). While a login is pending it returns that one.
    With no client ID it throws `"GitHub login is not set up on this device"`.
  - Polls `POST <web>/login/oauth/access_token` (`grant_type=urn:ietf:params:oauth:grant-type:device_code`) every
    `interval` s. `slow_down` adds 5 s. `expired_token` ends with error `"GitHub login expired. Try again."`, and
    `access_denied` ends with `"GitHub login was cancelled."`. A network error retries at the next interval. On
    success it sets `cfg.githubToken` and `cfg.githubLogin` from `github.user`, then calls `save()`.
  - `status() -> { login: string|'', source: 'login'|'env'|'', pending: {userCode, verificationUri, expiresAt}|null, error: string|'', clientId: boolean }`
  - `logout()`: cancels a pending login, clears `githubToken` and `githubLogin`, and calls `save()`.
  - `stop()`: ends polling (device app shutdown).
  - When any GitHub call reports `e.unauthorized`, the caller runs `logout()` with error `"GitHub login expired. Log in again."`
    (Task 5 wires it).
- Clock: reuse the shape of `limits.realClock` (`runner/limits.js`) so tests move time forward.

- [ ] **Step 1: Write the failing tests** in `test/ghlogin.test.js` against `startFakeGithub`:
  - pending twice, then a token → `status().login === 'me'`, `cfg.githubToken` set, and `save` called once.
  - `slow_down` → the next poll comes 5 s later on the test clock.
  - `expired_token` and `access_denied` → `status().error` has the exact copy, and `pending` is null.
  - A network error once, then a token → logged in.
  - `start()` twice → one device-code request, and the same `userCode`.
  - `logout()` while pending → no more polls, and the token is not set even if the fake later grants it.
  - An empty client ID → `start()` rejects with the exact copy, and `status().clientId === false`.
- [ ] **Step 2: Run** `node --test test/ghlogin.test.js`. Expected: FAIL (module not found).
- [ ] **Step 3: Implement** `runner/ghlogin.js` and `shared/github-app.js`.
- [ ] **Step 4: Run** `node --test test/ghlogin.test.js`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(device): Login with GitHub (device flow)`.

### Task 3: Windows folder picker

**Files:**
- Create: `runner/picker.js`
- Test: `test/picker.test.js`

**Interfaces:**
- Produces `picker.create({ command } = {}) -> { pick(startDir) -> Promise<string|null>, busy() -> boolean }`.
  - The default `command` runs `powershell.exe -NoProfile -STA -ExecutionPolicy Bypass -Command <script>`, with
    `startDir` passed through an environment variable, never inside the script text. The script builds a
    `System.Windows.Forms.FolderBrowserDialog` (`SelectedPath = startDir`, `ShowNewFolderButton = $true`). Its
    owner is a hidden `Form` with `TopMost = $true` and `ShowInTaskbar = $false`. It writes the picked path to
    stdout as UTF-8, or writes nothing on cancel.
  - `command` (tests): `{ file, args }` run with `execFile`. Its stdout, trimmed, is the path, and empty means
    null.
  - On a non-Windows platform with no `command`, `pick` rejects with `"The folder dialog only works on Windows. Type the path instead."`.
  - A second `pick` while one is open rejects with `e.status = 409` and `"The folder dialog is already open"`.
- [ ] **Step 1: Write the failing tests** with a fake command (`node -e` printing a path, or nothing, or
  waiting on a pipe so a second call can overlap):
  - picked → path.
  - cancelled → null.
  - second call → 409.
  - `startDir` reaches the command through the environment.
- [ ] **Step 2: Run** `node --test test/picker.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement** `runner/picker.js`.
- [ ] **Step 4: Run** the test. Expected: PASS. Then try it once by hand on Windows:
  `node -e "require('./runner/picker').create().pick(require('os').homedir()).then(console.log)"`. A dialog in
  front prints the folder.
- [ ] **Step 5: Commit** `feat(device): Windows folder dialog`.

### Task 4: Clone or fork a GitHub repo, with the token only for those folders

**Files:**
- Modify: `runner/git.js` (token option on `clone`, `push`, and a new `fetch`), `runner/folders.js`,
  `runner/commands.js` (`addFolder` passes `github`), `server/index.js` (`addFolder` accepts `github`, timeouts),
  `test/fakegithub.js` (if more routes are needed)
- Test: `test/folders-runner.test.js`, `test/folders-hub.test.js`, `test/git.test.js`

**Interfaces:**
- Consumes: `github.getRepo`, `github.fork`, `github.token`, and `cfg.githubLogin` from Tasks 1 and 2.
- `git.tokenEnv(token) -> object`: env vars `GIT_CONFIG_COUNT=1`,
  `GIT_CONFIG_KEY_0=http.https://github.com/.extraheader` and
  `GIT_CONFIG_VALUE_0=AUTHORIZATION: basic <base64("x-access-token:" + token)>`, merged into the `env` that
  `marked()` gives. `clone(url, dest, { token })`, `push(wt, branch, signal, { token })` and
  `fetch(repoRoot, remote, { token, signal })` use it only when `token` is set.
- `folders.add(cfg, input, { workspace, github })`: the `input` path is today's behaviour. With
  `github: "owner/name"`:
  1. `getRepo`. With `canPush`, the target is that repo. Otherwise `fork(slug)` gives the target.
  2. Folder name rule (spec): `<name>`, then `<owner>-<name>`, then `<owner>-<name>-2`, … in the first
     workspace. An existing folder counts only when `git.inspect(dir).slug === target slug`. Then it is reused,
     and otherwise the next name is tried.
  3. Clone `https://github.com/<target>.git` with the token. For a fork, run
     `git remote add upstream https://github.com/<original>.git`, ignoring "already exists".
  4. Return today's shape plus `github: { login: cfg.githubLogin, fork: original-slug | '' }`.
  - A typed GitHub URL while `github.token()` is set → handled as `{ github: parseSlug(url) }`. Without a token
    it is today's clone.
- Runner `commands.addFolder`: payload `{ reqId, input, github }`, passed to `folders.add`.
- Hub `addFolder(deviceId, input, github)`: `github` must match `/^[\w.-]+\/[\w.-]+$/`. Wait 15 min
  (`opts.folderTimeoutLongMs`, default `15 * 60 * 1000`) when `github` is set or the input is a URL, and 180 s
  otherwise. The folder record keeps `github: { fork }` (no login, no token). The route reads `body.github`.
- [ ] **Step 1: Write the failing tests:**
  - `folders-runner`: with the fake GitHub plus a local bare repo served as the clone source (point the clone
    URL builder at it through a test-only `cfg.githubGitBase`), a pushable repo is cloned to `<name>`. A
    non-pushable one is forked, cloned to `<name>` with an `upstream` remote, and returns `github.fork`. An
    existing `workspace/<name>` whose origin is the original makes a fork go to `<owner>-<name>`. An existing
    folder with the right origin is reused without a clone.
  - `git.test`: `push` with no token has no `GIT_CONFIG_COUNT` in the env. With a token, the header env is set
    and the token is in no argument (check through a fake `git` on PATH, or by spying on `execFile` args).
  - `folders-hub`: `POST /api/folders {github:'a/b'}` sends `payload.github` to the device, a bad slug gets 400,
    and the long timeout applies (`folderTimeoutLongMs` set small in the test).
- [ ] **Step 2: Run** the three test files. Expected: FAIL.
- [ ] **Step 3: Implement** the changes listed above.
- [ ] **Step 4: Run** `npm test`. Expected: all PASS.
- [ ] **Step 5: Commit** `feat: add a GitHub repo as a folder, forking it when it cannot be pushed`.

### Task 5: Local page routes for the picker and GitHub

**Files:**
- Modify: `runner/localui.js`, `runner/device.js`
- Test: `test/localui.test.js`, `test/device.test.js`

**Interfaces:**
- Consumes: `picker.create`, `ghlogin.create`, `github.listRepos`, and `cfg.allowedRoots`.
- `localui.create` gets new options: `picker`, `githubLogin`, `listRepos(q)`. Routes:
  - `POST /local/pick-folder` → `{ path }` or `{ path: null }`. 409 when busy. It opens in `cfg.allowedRoots[0]`.
  - `GET /local/github` → `githubLogin.status()`.
  - `POST /local/github/login` → `githubLogin.start()`.
  - `POST /local/github/logout` → `githubLogin.logout()`, then `status()`.
  - `GET /local/github/repos?q=` → `{ repos }`. 401 from GitHub → `logout()` plus a 401 with
    `"GitHub login expired. Log in again."`.
  - All of these answer 404 until the device is paired.
- `device.js`: it creates one picker and one `ghlogin` with `save: saveConfig`, passes them to the page, and
  calls `ghlogin.stop()` in `stop()`. `github.configure(cfg)` already runs in the agent, so it must also run here
  before the first call.
- [ ] **Step 1: Write the failing tests** in `localui.test.js` with fakes for the three options:
  - each route's answer.
  - POST routes refuse a foreign `Origin` (same check as `/local/pair`).
  - GET `/local/pick-folder` → 404.
  - unpaired → 404.
  - repos 401 → logout called.
  - In `device.test.js`: a started device app answers `GET /local/github` with `clientId` set from
    `cfg.githubClientId`.
- [ ] **Step 2: Run** the two test files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(device): local routes for the folder dialog and GitHub`.

### Task 6: Keep forks up to date and push with the token

**Files:**
- Modify: `runner/agent.js` (in `prepare`, before `addWorktree` for a new worktree, and `pushWithRetry`)
- Test: `test/agent.test.js`

**Interfaces:**
- Consumes: `github.syncFork`, `git.fetch`, `git.push(..., { token })`, and the folder record's
  `github: { login, fork }` (local store: keep the field when `addFolderRecord` and `linkFolder` merge).
- Rule for "use the token": `folder.github && folder.github.login && folder.github.login === cfg.githubLogin && github.token()`.
- When a new worktree is created for a repo whose folder has `github.fork`: call `syncFork(slug, defaultBranch)`,
  then `git.fetch(repoRoot, 'origin', { token })` and fast-forward the local default branch
  (`git merge --ff-only origin/<base>` in the repo root, only when the root's checked-out branch is the base and
  it is clean; otherwise create the worktree from `origin/<base>`). On any error, log once on the task:
  `'Start', 'Could not update the fork from ' + fork + ': ' + message`, and continue.
- `pushWithRetry` passes `{ token }` under the same rule.
- [ ] **Step 1: Write the failing tests:**
  - a fork folder → the fake GitHub gets `merge-upstream` before the worktree exists, and the new branch starts at
    the upstream commit.
  - `merge-upstream` 409 → the task still starts, with the exact log line.
  - a folder without `github` → no sync request, and the push env has no header.
  - a folder whose `github.login` differs from `cfg.githubLogin` → no header.
- [ ] **Step 2: Run** `node --test test/agent.test.js`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(runner): sync forks before a task and push GitHub folders with the login`.

### Task 7: UI: empty Add opens the dialog, and the GitHub section

**Files:**
- Modify: `web/index.html`, `web/app.js`, `web/app.css`
- Test: browser check on the device page (no UI unit tests exist in this repo)

**Interfaces:**
- Consumes the Task 5 routes and `POST /api/folders { github }` from Task 4.
- `ui.local` (it already exists: the page has `X-Taskpilot-Local`) gates everything new.
- Empty Add, in both `modal-folder` and `connect-folder` forms: on the device page it calls
  `/local/pick-folder` (the button shows "Choose…"). A path → the normal `addFolderFrom(path, …)`, and null →
  nothing. On the hub page it keeps today's message.
- The GitHub section in the New board dialog, below the path row. Layout and copy follow the spec sketch:
  - "From GitHub" heading. On the right, `login · Sign out` (or "Signed in through GITHUB_TOKEN" with no button).
  - Logged out: a **Login with GitHub** button. A missing client ID shows "GitHub login is not set up on this
    device." with no button.
  - Pending: the `userCode` in large mono type, a Copy button, an "Open github.com/login/device" link
    (`target=_blank rel=noopener`), and "Waiting for you to authorize…". Poll `GET /local/github` every 2 s
    while pending and the dialog is open.
  - Logged in: a search field (250 ms debounce, `GET /local/github/repos?q=`), and a list of up to 100 rows of
    `slug`, then `private · pushed <relative>`, and "On this device" or "No push access, will be forked".
  - A click on a row: a slug equal to an own folder's slug, or to `<login>/<name>` for a non-pushable repo →
    tick that folder and send nothing. Otherwise `POST /api/folders { github: slug }`. The row shows "Forking…"
    or "Cloning…" (canPush picks which), then ticks the new folder. Errors show in `#modal-folder-error`.
  - After Sign out: "Signed out on this device. To revoke Taskpilot's access on GitHub too, open
    github.com/settings/applications." (a link).
  - Keyboard: rows are buttons, the list scrolls inside the dialog (max-height), and focus stays in the dialog.
- [ ] **Step 1: Implement** the markup, the handlers in the existing `actions` and submit listener, and the
  styles with the existing tokens (`.option` rows, `.btn-light`, `.small muted`).
- [ ] **Step 2: Restart the device app** (`Stop-ScheduledTask` / `Start-ScheduledTask 'Taskpilot Runner'`). Open
  `http://127.0.0.1:4320` and check:
  - empty Add opens the dialog in front, cancel does nothing, and picking a repo folder adds and ticks it;
  - the GitHub section shows the not-set-up state while the client ID is empty;
  - the hub page (`localhost:4321`) shows neither.
- [ ] **Step 3: Run** `npm test`. Expected: PASS.
- [ ] **Step 4: Commit** `feat(web): choose a folder or a GitHub repo in New board`.

### Task 8: OAuth App, end-to-end check, docs

**Files:**
- Modify: `shared/github-app.js` (client ID), `README.md` (a short "GitHub login" section: what the user creates
  and the scope)
- [ ] **Step 1: The user creates the OAuth App** (guided in chat): github.com → Settings → Developer settings →
  OAuth Apps → New. Name `Taskpilot`, homepage and callback `http://127.0.0.1:4320`, then tick **Enable Device
  Flow**. They paste the Client ID (not a secret) in chat.
- [ ] **Step 2: Put it in** `shared/github-app.js`, restart the device app, and run the real flow:
  - log in;
  - the list shows the user's repos;
  - add one of their own (clone) and one public repo they cannot push to (fork plus clone plus `upstream`);
  - create a board with both;
  - Sign out → logged-out state.
- [ ] **Step 3: Run** `npm test`. Expected: PASS. **Commit**
  `feat: Taskpilot OAuth App client ID and GitHub login docs`.
