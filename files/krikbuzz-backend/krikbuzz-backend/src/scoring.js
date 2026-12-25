const { EventEmitter } = require('events');
const db = require('./db');
const { batters, bowlers } = require('./teams');
const { MAX_LEGAL_BALLS } = require('./config');

const events = new EventEmitter(); // emits "ball" only after the DB commit

const overs = (n) => Number(`${Math.floor(n / 6)}.${n % 6}`); // 10 legal balls -> 1.4
const runRate = (score, n) => (n ? Number(((score * 6) / n).toFixed(2)) : 0);
const board = (r) => ({
  score: r.score, wickets: r.wickets,
  overs: overs(r.legal_balls), runRate: runRate(r.score, r.legal_balls),
});

const getMatch = (id) => db.prepare('SELECT * FROM matches WHERE id = ?').get(id);

const toMatch = (m) => ({
  id: m.id, name: m.name, teamA: m.team_a, teamB: m.team_b,
  status: m.status, innings: m.innings, lastSeq: m.last_seq, ...board(m),
});

// One wire format for REST, WebSocket replay and live broadcast.
const toBall = (r) => ({
  type: 'ball', matchId: r.match_id, seq: r.seq, innings: r.innings,
  over: r.over_no, ball: r.ball_no, batter: r.batter, bowler: r.bowler,
  runs: r.batter_runs + r.extras, batterRuns: r.batter_runs,
  extras: r.extras, extraType: r.extra_type,
  isExtra: r.extras > 0,
  isWide: r.extra_type === 'wide', isNoBall: r.extra_type === 'noball',
  isLegal: r.extra_type !== 'wide' && r.extra_type !== 'noball',
  isWicket: Boolean(r.is_wicket), wicketType: r.wicket_type,
  ...board(r), scoreboard: board(r), timestamp: r.created_at,
});

const ballsSince = (matchId, since) =>
  db.prepare('SELECT * FROM balls WHERE match_id = ? AND seq > ? ORDER BY seq ASC')
    .all(matchId, since).map(toBall);

const isOver = (m) => m.wickets >= 10 || m.legal_balls >= MAX_LEGAL_BALLS;
const buckets = ['0-5', '6-10', '11+'];

function leaderboard(matchId) {
  return db.prepare(`
    SELECT u.id AS userId, u.name, SUM(COALESCE(p.points, 0)) AS points
    FROM predictions p JOIN users u ON u.id = p.user_id
    WHERE p.match_id = ?
    GROUP BY u.id, u.name
    ORDER BY points DESC, u.name COLLATE NOCASE ASC, u.id ASC
  `).all(matchId);
}

function settleOver(matchId, innings, overNo) {
  const predictions = db.prepare(`SELECT id, bucket FROM predictions
    WHERE match_id = ? AND innings = ? AND over_no = ? AND points IS NULL`)
    .all(matchId, innings, overNo + 1);
  if (!predictions.length) return false;

  const { runs } = db.prepare(`SELECT COALESCE(SUM(batter_runs + extras), 0) AS runs
    FROM balls WHERE match_id = ? AND innings = ? AND over_no = ?`)
    .get(matchId, innings, overNo);
  const actual = runs <= 5 ? buckets[0] : runs <= 10 ? buckets[1] : buckets[2];
  const actualIndex = buckets.indexOf(actual);
  const update = db.prepare('UPDATE predictions SET points = ? WHERE id = ? AND points IS NULL');
  for (const prediction of predictions) {
    const predictedIndex = buckets.indexOf(prediction.bucket);
    const points = prediction.bucket === actual ? 10 : Math.abs(predictedIndex - actualIndex) === 1 ? 3 : 0;
    update.run(points, prediction.id);
  }
  return true;
}

// Start a fresh innings. last_seq is deliberately untouched.
const resetMatch = db.transaction((id) => {
  const innings = getMatch(id).innings + 1;
  db.prepare(`UPDATE matches SET innings = ?, score = 0, wickets = 0, legal_balls = 0,
    status = 'live', striker = ?, non_striker = ? WHERE id = ?`)
    .run(innings, batters[0], batters[1], id);
  // Keep the previous innings so a reconnect across a reset loses nothing.
  db.prepare('DELETE FROM balls WHERE match_id = ? AND innings < ?').run(id, innings - 1);
});

function randomOutcome() {
  const o = { batterRuns: 0, extras: 0, extraType: null, wicketType: null };
  const roll = Math.random();
  const pick = (list) => list[Math.floor(Math.random() * list.length)];
  if (roll < 0.04) Object.assign(o, { extras: 1, extraType: 'wide' });
  else if (roll < 0.06) Object.assign(o, { extras: 1, extraType: 'noball', batterRuns: pick([0, 1, 4]) });
  else if (roll < 0.08) Object.assign(o, { extras: 1, extraType: 'legbye' });
  else if (roll < 0.13) o.wicketType = pick(['bowled', 'caught', 'lbw', 'stumped']);
  else o.batterRuns = pick([0, 0, 0, 0, 1, 1, 1, 1, 1, 2, 2, 3, 4, 4, 6]);
  return o;
}

// Scoreboard update and ball insert are atomic: both happen or neither does.
const insertBall = db.transaction((id) => {
  const m = getMatch(id);
  const o = randomOutcome();
  const legal = o.extraType !== 'wide' && o.extraType !== 'noball';
  const seq = m.last_seq + 1;
  const over = Math.floor(m.legal_balls / 6);
  const legalBalls = m.legal_balls + (legal ? 1 : 0);
  const score = m.score + o.batterRuns + o.extras;
  const wickets = m.wickets + (o.wicketType ? 1 : 0);

  let striker = m.striker;
  let nonStriker = m.non_striker;
  if (o.wicketType) striker = batters[wickets + 1] || striker;
  const ran = o.batterRuns + (o.extraType === 'legbye' ? o.extras : 0);
  if (ran % 2 === 1) [striker, nonStriker] = [nonStriker, striker];
  if (legal && legalBalls % 6 === 0) [striker, nonStriker] = [nonStriker, striker];

  db.prepare(`INSERT INTO balls VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    id, seq, m.innings, over, (m.legal_balls % 6) + 1, m.striker,
    bowlers[over % bowlers.length], o.batterRuns, o.extras, o.extraType,
    o.wicketType ? 1 : 0, o.wicketType, score, wickets, legalBalls, new Date().toISOString());
  db.prepare(`UPDATE matches SET last_seq = ?, score = ?, wickets = ?, legal_balls = ?,
    striker = ?, non_striker = ? WHERE id = ?`)
    .run(seq, score, wickets, legalBalls, striker, nonStriker, id);
  const overFinished = (legal && legalBalls % 6 === 0) || wickets >= 10;
  const leaderboardUpdated = overFinished && settleOver(id, m.innings, over);
  return {
    row: db.prepare('SELECT * FROM balls WHERE match_id = ? AND seq = ?').get(id, seq),
    leaderboardUpdated,
  };
});

function bowl(id) {
  if (isOver(getMatch(id))) resetMatch(id); // loop: the match is always live
  const result = insertBall(id);
  const ball = toBall(result.row);
  events.emit('ball', ball);
  if (result.leaderboardUpdated) {
    events.emit('leaderboard', { type: 'leaderboard', matchId: id, leaderboard: leaderboard(id) });
  }
  require('./ai').commentaryForBall(ball).then((text) => {
    events.emit('commentary', { type: 'commentary', matchId: id, seq: ball.seq, text });
  }).catch((err) => console.error('Commentary generation error:', err));
  return ball;
}

module.exports = { events, getMatch, toMatch, ballsSince, resetMatch, bowl, leaderboard };
