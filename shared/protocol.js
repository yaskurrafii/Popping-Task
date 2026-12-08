'use strict';
// Wire protocol shared by the hub and device runners.
// `release` {taskIds}: these tasks belong to another device now; stop them and keep their worktrees.
const COMMANDS = ['run', 'answer', 'nudge', 'requeue', 'changes', 'approve', 'retry', 'resume', 'delete', 'addFolder', 'release'];
// `device.status` has `tasks` when a runner starts: the ids of the unfinished tasks it has; and `handled`:
// the ids of the last commands it handled, which it skips when they are sent again.
const EVENTS = ['task.update', 'task.log', 'task.question', 'folder.result', 'device.status'];
const STATUSES = ['queue', 'doing', 'paused', 'review', 'done', 'failed'];
// A task.update patch may only set these fields; anything else is dropped.
// `pause` is shaped {kind:'limit'|'network'|'offline', until:number|null, note:string}.
const RUNNER_TASK_FIELDS = [
  'status', 'progress', 'todos', 'question', 'summary', 'costUsd', 'error', 'branch', 'worktrees',
  'startedAt', 'finishedAt', 'doneAt', 'lastActivityAt', 'pause', 'hold'
];
// The hub's 401 for an unknown token. Any other 401 does not mean that the device was removed.
const DEVICE_REFUSED = 'Unknown or removed device';

module.exports = { DEVICE_REFUSED, COMMANDS, EVENTS, STATUSES, RUNNER_TASK_FIELDS };
