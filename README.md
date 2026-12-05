# Taskpilot

A task board for AI coding agents. You write a task, Claude Code (`claude -p`) does it in your git repos, and you follow every step live on the board.

- **Boards** group folders. A **folder** is a local git repo (or a GitHub URL that Taskpilot clones). The same folder can be on several boards.
- Each task runs in its own **git worktree** on a new branch (`taskpilot/t-12-...`), so your own checkout is never touched.
- When the agent finishes, Taskpilot **commits and pushes the branch to each folder's own repo**, and opens a pull request if you set a GitHub token.
- The task popup shows what the agent is doing right now, its plan, the files it changed, and the full activity log.
- If the agent goes quiet for 3 minutes, the task is flagged **may be stuck**, with **Nudge** and **Move back to queue**.
- If the agent needs a decision, it asks you through an `ask_user` tool. The task turns **purple**, and the agent waits until you answer in the popup.

## Requirements

- Node.js 20 or newer
- Git
- [Claude Code](https://docs.claude.com/en/docs/claude-code) installed **and logged in**. Run `claude` once in a terminal and log in. Check with `claude auth status`.

## Run it

```bash
git clone https://github.com/yaskurrafii/Popping-Task.git
cd Popping-Task
npm start
```

Open http://localhost:4321.

On Windows you can also double-click `start.cmd`. Use it (or `npm.cmd start`, or `node server/index.js`) if PowerShell says "running scripts is disabled on this system" when you type `npm start`.

There are no npm dependencies. Optional settings go in `.env` (copy `.env.example`):

| Setting | What it does |
|---|---|
| `GITHUB_TOKEN` | Opens and merges pull requests for you. Fine-grained token with **Pull requests** and **Contents** read/write on your repos. Without it, branches are still pushed and you get a "Create pull request" link. |
| `MAX_CONCURRENT` | How many agents run at once (default 2). |
| `STUCK_AFTER_SEC` | Seconds without activity before a task is flagged as stuck (default 180). |
| `CLAUDE_BIN` | Path to `claude` if it is not on your PATH. |
| `CLAUDE_ALLOWED_TOOLS` | Tools the agent may use without asking. |

## How a task runs

1. **Send to agent** puts the task in **Queued**. It starts when an agent slot is free, or when you click **Start**.
2. Taskpilot creates a worktree for each repo the task touches and runs:
   `claude -p --output-format stream-json --permission-mode acceptEdits ...`
   The agent may only change files in the task's folders. It cannot commit, push, or switch branches itself.
3. Every tool call (read, edit, command, plan update) becomes a line in the activity log.
4. When the agent is done, Taskpilot commits, pushes, and opens a PR, and the task moves to **Needs your review**.
5. Review the PR. Then click **Approve & merge** (with a token) or **Mark as done**, or use **Ask for changes** to send the agent back to work on the same branch.

## Project layout

```
server/   Backend: API, live updates, runs claude -p, git and GitHub
web/      Frontend: index.html, app.css, app.js (served by the backend)
```

## Safety notes

- The agent runs on your machine with your Claude Code login, and may run shell commands (`Bash`) inside the task worktree. Only give it repos you are fine with an agent changing. To limit this, set `CLAUDE_ALLOWED_TOOLS`.
- The server listens on `127.0.0.1` only.
- Data is stored in `data/db.json`, cloned repos in `workspace/`, and worktrees in `.taskpilot/`. All three are git-ignored.
