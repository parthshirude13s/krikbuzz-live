const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');
const { DB_PATH } = require('./config');
const { batters } = require('./teams');

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan','admin'))
);
CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  team_a TEXT NOT NULL,
  team_b TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'live',
  innings INTEGER NOT NULL DEFAULT 1,   -- bumps on every demo loop
  last_seq INTEGER NOT NULL DEFAULT 0,  -- NEVER reset, so client cursors stay valid
  score INTEGER NOT NULL DEFAULT 0,
  wickets INTEGER NOT NULL DEFAULT 0,
  legal_balls INTEGER NOT NULL DEFAULT 0,
  striker TEXT NOT NULL,
  non_striker TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS balls (
  match_id TEXT NOT NULL REFERENCES matches(id),
  seq INTEGER NOT NULL,
  innings INTEGER NOT NULL,
  over_no INTEGER NOT NULL,
  ball_no INTEGER NOT NULL,
  batter TEXT NOT NULL,
  bowler TEXT NOT NULL,
  batter_runs INTEGER NOT NULL,
  extras INTEGER NOT NULL,
  extra_type TEXT,
  is_wicket INTEGER NOT NULL,
  wicket_type TEXT,
  score INTEGER NOT NULL,        -- scoreboard snapshot after this delivery
  wickets INTEGER NOT NULL,
  legal_balls INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (match_id, seq)    -- unique and indexed for "seq > since"
);
CREATE TABLE IF NOT EXISTS predictions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_id TEXT NOT NULL REFERENCES matches(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  innings INTEGER NOT NULL,
  over_no INTEGER NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('0-5','6-10','11+')),
  points INTEGER,
  UNIQUE (match_id, user_id, innings, over_no)
);
CREATE INDEX IF NOT EXISTS predictions_leaderboard
  ON predictions (match_id, points, user_id);
`);

db.prepare(`INSERT OR IGNORE INTO users (email, name, password_hash, role) VALUES (?, ?, ?, 'admin')`)
  .run('admin@krikbuzz.com', 'Admin', bcrypt.hashSync('admin123', 10));

db.prepare(`INSERT OR IGNORE INTO matches (id, name, team_a, team_b, striker, non_striker)
  VALUES ('demo', 'India vs Australia (Demo)', 'India', 'Australia', ?, ?)`)
  .run(batters[0], batters[1]);

module.exports = db;
