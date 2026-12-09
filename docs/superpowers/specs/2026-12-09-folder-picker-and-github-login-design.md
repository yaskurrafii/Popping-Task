# Folder picker and "Login with GitHub"

## Intent

Adding a folder to a board means typing a path or a GitHub URL today. The user wants to pick instead:

- **Add with an empty field** opens the Windows folder dialog on the device. The folder picked is added as if its
  path had been typed.
- **Login with GitHub** once per device. Then the dialog shows the user's repos and a click adds one. A repo the
  account cannot push to (someone else's open source repo) is **forked** to the account first, and the fork is
  cloned.

Why: a nicer UI with no paths or URLs to type, and the GitHub login also fills the token the runner already needs
for pull requests. That token is empty on this PC, so finished tasks make no PR today.

## Goals

- Folder dialog from the device's own page (`127.0.0.1:<uiPort>`).
- GitHub device-flow login: the page shows a code, the user enters it on github.com and authorizes. No secret,
  no callback URL.
- A searchable list of the account's repos. A click clones it, or forks and then clones it.
- A typed GitHub URL follows the same rule: no push access means fork, then clone.
- The token gets PRs working: it is the runner's `githubToken`.
- Each device keeps its own login, so the PC and the laptop can use different GitHub accounts.

## Non-goals

- Nothing for the phone or other remotes: they cannot add boards or folders, and the hub never sees the token.
- No GitHub login on the hub, and no Taskpilot accounts. Google Authenticator stays deferred.
- No GitHub App, no organisation admin features, no webhooks.
- No macOS or Linux folder dialog. On those, an empty Add keeps today's message.

## Anti-goals

- The GitHub token never leaves the device: not to the hub, not into a log, not into `.git/config`, and not in a
  URL.
- No PR, issue or push to a repo the user does not own just because of a fork. Work on a fork stays in the fork.
- The folder dialog cannot be opened by the hub, by another site, or by a remote. Only the device's own page can
  open it.
- The allowed-folders rule (`allowedRoots`) stays. A folder picked or cloned outside it is refused as today.

## Constraints

- Node >= 20.3 and no npm dependencies. Windows PowerShell 5.1 is available on every Windows device.
- The device page forwards `/api/*` to the hub. New device-only endpoints live under `/local/*`, which the
  device app answers itself. That page sets `X-Taskpilot-Local: 1`, which the UI already uses to tell it is on a
  device.
- The `/local/*` checks the page already has (`checkRequest`: Host and Origin on 127.0.0.1) apply to every new
  endpoint. Endpoints that change something are POST.
- Adding a folder still goes through the hub (`POST /api/folders`, then the runner's `folders.add`), so the hub
  keeps its record and its owner rules. New: that request may carry `{ github: "owner/name" }` instead of
  `{ input }`, and the runner does the fork and clone.

## Approaches

The folder dialog has one sensible way: the device app runs a PowerShell `FolderBrowserDialog`. A browser
`<input webkitdirectory>` cannot return a path.

For GitHub:

1. **Device flow with the user's own OAuth App (picked).** The user registers an OAuth App on GitHub once, with
   Device Flow enabled. Its client ID is public and goes in the repo, so every device has it after `git pull`.
   Login: a code shown on the page, Authorize on github.com, done. Each device gets its own token and account.
2. **Reuse Git Credential Manager's login.** No new authorization, but the token belongs to Git, not to Taskpilot,
   and the account is whatever git uses on that device. Rejected: the user chose a real login.
3. **Paste a personal access token.** Works without an OAuth App, but it is the typing the user wants to get
   away from. Rejected.

## Design

### Folder dialog

- `POST /local/pick-folder`: the device app runs `powershell -NoProfile -STA` with a `FolderBrowserDialog` whose
  owner is a hidden TopMost form, so the dialog comes to the front over the browser. It starts in the first
  allowed root. Answer: `{ path }`, or `{ path: null }` when cancelled. One dialog at a time: a second request
  while one is open gets 409.
- UI: on the device page, Add with an empty field calls it, and a picked path goes through the normal add flow,
  with "Checking…" and errors as today. On the hub page an empty Add keeps the old message. This works in the New
  board dialog and in the board's "Connect folder" panel.

### GitHub login

- The client ID is in `shared/github-app.js`. `config.json` may override it with `githubClientId`. The user
  creates the OAuth App (name "Taskpilot", homepage `http://127.0.0.1:4320`, callback the same, Device Flow on),
  and the ID is committed.
- Scope: `repo` (private repos, forks, PRs), `read:org` (repos of the user's organisations in the list) and `workflow` (GitHub refuses a push that touches `.github/workflows`, or a fork sync that brings such a change in, without it).
- `POST /local/github/login`: asks GitHub for a device code and answers with `{ userCode, verificationUri,
  expiresIn }`. The device app polls GitHub itself at the interval GitHub gives and honours `slow_down`. When the
  user authorizes, it stores the token as `githubToken` in `config.json`, with the same grouped atomic write the
  config already uses, and reads the login name from `/user`.
- `GET /local/github`: `{ login, pending: { userCode, verificationUri, expiresAt } | null, error }`, so the UI
  can show progress. `POST /local/github/logout` deletes the token, and the token is also revoked on GitHub when
  possible.
- A `GITHUB_TOKEN` set in the environment still wins, as today. The UI then shows "Signed in through
  GITHUB_TOKEN" without a Sign out button.

### Repo list

- `GET /local/github/repos?q=`: from `/user/repos?affiliation=owner,collaborator,organization_member&sort=pushed`,
  at most 100 for an empty `q`. With a `q` it filters names. Text that is `owner/name` or a GitHub URL also looks
  that repo up directly, so someone else's public repo can be found. Each item: `{ slug, private, fork,
  canPush, description, pushedAt, onDevice }`. `onDevice` is true when a folder with that slug already exists on
  this device.
- UI, in the New board dialog under the path field:

  ```
  From GitHub                                    myasy · Sign out
  [ Search your repos or paste owner/name     ]
  ▢ myasy/Popping-Task          private · pushed 2h ago
  ▢ myasy/notes                 pushed 3d ago        On this device
  ▢ vercel/next.js              no push access → will be forked
  ```

  Before login, the section shows one button, **Login with GitHub**. After a click it shows the code in large
  type, a copy button, and "Open github.com/login/device". It waits and switches to the list by itself.
- Clicking a repo adds it the way Add does: it shows "Cloning…" or "Forking…" and then ticks the new folder.

### Clone and fork

- `POST /api/folders` with `{ github: "owner/name" }` goes to the runner like `{ input }`.
- Runner: when `permissions.push` is true, it clones `https://github.com/owner/name.git` into the workspace.
  When it is false, it forks with `POST /repos/owner/name/forks`, waits until the fork answers (up to 2 minutes),
  clones the fork, and adds the original as remote `upstream`. If a fork already exists in the account, it is
  used.
- When the clone folder already exists, today's rule applies: a repo is used as it is, and anything else is an
  error.
- Git network commands for github.com remotes (clone, fetch, push) get the token through environment-only git
  config (`GIT_CONFIG_COUNT`/`KEY`/`VALUE` with an `http.https://github.com/.extraheader`), only when there is a
  token. Without a token git uses its own login as today. The token is never written to disk outside
  `config.json`.
- Pull requests for a fork are opened inside the fork (base = the fork's default branch), never against the
  original repo. That is what `wt.slug` already does when `origin` is the fork.

### Errors the user can see

- Device flow expired or denied: "GitHub login expired. Try again." / "GitHub login was cancelled."
- Token revoked: GitHub answers 401. Then the token is removed and the section asks to log in again.
- Fork not ready in 2 minutes: "GitHub is still creating the fork. Try again in a minute."
- Picked folder outside `allowedRoots`, or not a repo: the same messages as today.

## Settled after the builder check (my calls)

- **Token only for repos the GitHub flow added.** A folder record gets `github: { login }` when it was added from
  the list or from a typed GitHub URL while logged in. Git network commands use the token header only for those
  folders, and only while the same login is signed in. Every other repo keeps using Git Credential Manager as
  today, so an existing private repo that only git's account can reach keeps working.
- **Clone folder name:** `<name>` when free. Otherwise `<owner>-<name>`. A folder that already exists is reused
  only when its `origin` is the expected repo: the fork for a fork, the repo itself otherwise. When `origin`
  points elsewhere, the next free name is used instead (`<owner>-<name>-2`, …). A clone of the original is never
  reused for a fork, so pushes and PRs never go to a repo the user does not own.
- **Which token:** the login token (`githubToken` in `config.json`) wins, and `GITHUB_TOKEN` from the environment
  is used only when there is no login. This is today's order. A token seeded from `.env` counts as a login and
  can be signed out. A typed GitHub URL without any token clones as today, with no push check and no fork.
- **Timeout:** the hub waits up to 15 minutes for a folder add that carries `{ github }`, or for a typed URL.
  The 10-minute clone, plus up to 2 minutes for a fork, fits inside that. A path still waits 180 s. The button
  shows "Forking…" and then "Cloning…": the runner reports the stage with the existing progress mechanism if
  there is one, otherwise the UI shows "Forking or cloning…".
- **Forks stay up to date (the user's choice).** Before a task starts in a folder that is a fork added through
  GitHub, the runner calls `POST /repos/<fork>/merge-upstream` for the fork's default branch, then fetches as it
  does today. If GitHub cannot sync it (a conflict, or the fork's branch has its own commits that block it), the
  task still runs on the fork as it is, and the task's activity shows one line: "Could not update the fork from
  <owner/name>: <reason>". A network error is treated the same way. The sync never blocks a task.
- **`onDevice`:** taken from the hub's folders of this device. It is true when a folder's slug equals the repo,
  or the user's fork of it. A click on such a repo ticks the existing folder and sends no new add.
- **Sign out** deletes the token from `config.json` only. GitHub's revoke call needs the client secret, which
  this design does not have. The UI says so and links to github.com/settings/applications.
- **No OAuth App yet:** with an empty client ID, the GitHub section shows "GitHub login is not set up on this
  device" and how to set it. The folder dialog and typed paths work without it. The user registers the app
  during the build, and the real end-to-end check waits for that.

## Left to the builder

- Module split (likely `runner/github.js` grows auth and repo calls, `runner/picker.js` for the dialog), tests with
  a fake GitHub (a local HTTP server; the API base is configurable for tests) and a fake picker command.
- Exact UI markup and copy within the existing design system (sizes, states, focus, keyboard).
- How the list caches between searches.

## Calls I made (check these)

- Forks keep PRs inside the fork, never against the original project.
- The client ID is committed in the repo, which is fine because it is not a secret.
- The login and the repo list exist only on the device page. On the phone nothing changes.
