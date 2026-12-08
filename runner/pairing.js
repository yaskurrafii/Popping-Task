'use strict';
// Removing a device stops its work. Whether the local tasks belong to the current pairing is decided
// when the runner starts, so a crash around the removal changes nothing: data/pairing.json holds a
// hash of the token the tasks were last worked on with.
const path = require('path');
const crypto = require('crypto');
const files = require('./files');

const DEVICE_REMOVED = 'Device removed';

// Started with another token than last time: unfinished tasks fail instead of being resumed (Retry
// continues their session). Without a record (an older install) the tasks are kept.
function check({ dataDir, token, store, agent, group, error }) {
  const file = path.join(dataDir, 'pairing.json');
  const current = crypto.createHash('sha256').update(String(token)).digest('hex');
  const last = (files.readOrBackup(file, (v) => !!v && typeof v.token === 'string', error) || {}).token;
  if (last === current) return;
  if (last) {
    for (const t of store.db.tasks) {
      if (t.status !== 'doing' && t.status !== 'paused' && !t.finishing) continue;
      delete t.finishing;
      t.question = null;
      agent.fail(t, DEVICE_REMOVED);
    }
  }
  // Opened after tasks.json, so it is only written once the failed tasks are on disk.
  group.open(file, { bak: true }).write(JSON.stringify({ token: current }));
}

module.exports = { check };
