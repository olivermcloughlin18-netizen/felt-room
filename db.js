// Suppress experimental warning for node:sqlite
process.emitWarning = (msg, ...args) => {
  if (typeof msg === 'string' && msg.includes('SQLite')) return;
  process.stdout.write(`Warning: ${msg}\n`);
};

const { DatabaseSync } = require('node:sqlite');
const path = require('path');

const db = new DatabaseSync(path.join(__dirname, 'casino.db'));

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    chips INTEGER NOT NULL DEFAULT 5000,
    last_free_stake TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
  );

  CREATE TABLE IF NOT EXISTS transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_user_id INTEGER,
    to_user_id INTEGER NOT NULL,
    amount INTEGER NOT NULL,
    type TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
  );
`);

function row(obj) {
  if (!obj) return null;
  return Object.assign({}, obj);
}

function createUser(username, passwordHash) {
  const stmt = db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)');
  return stmt.run(username, passwordHash);
}

function getUserByUsername(username) {
  return row(db.prepare('SELECT * FROM users WHERE username = ?').get(username));
}

function getUserById(id) {
  return row(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
}

function adjustChips(userId, delta) {
  db.prepare('UPDATE users SET chips = chips + ? WHERE id = ?').run(delta, userId);
}

function transferChips(fromUserId, toUserId, amount) {
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE users SET chips = chips - ? WHERE id = ?').run(amount, fromUserId);
    db.prepare('UPDATE users SET chips = chips + ? WHERE id = ?').run(amount, toUserId);
    db.prepare('INSERT INTO transactions (from_user_id, to_user_id, amount, type) VALUES (?, ?, ?, ?)').run(fromUserId, toUserId, amount, 'donation');
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function recordTransaction(fromUserId, toUserId, amount, type) {
  if (!toUserId) return; // null to_user (loss recording) — skip for simplicity
  db.prepare('INSERT INTO transactions (from_user_id, to_user_id, amount, type) VALUES (?, ?, ?, ?)').run(fromUserId ?? null, toUserId, amount, type);
}

function setFreeStake(userId, dateStr) {
  db.prepare('UPDATE users SET last_free_stake = ? WHERE id = ?').run(dateStr, userId);
}

function getAllUsers() {
  return db.prepare('SELECT id, username, chips FROM users ORDER BY chips DESC').all().map(row);
}

module.exports = { createUser, getUserByUsername, getUserById, adjustChips, transferChips, recordTransaction, setFreeStake, getAllUsers };
