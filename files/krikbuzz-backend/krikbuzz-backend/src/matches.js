const express = require('express');
const db = require('./db');
const { events, getMatch, toMatch, ballsSince, leaderboard } = require('./scoring');
const { requireAuth, requireRole } = require('./auth');
const simulator = require('./simulator');
const { moderateMessage, answerMatchQuestion } = require('./ai');

const router = express.Router();
const chatRate = new Map();
const validBuckets = ['0-5', '6-10', '11+'];

router.get('/', (req, res) => {
  res.json(db.prepare('SELECT * FROM matches').all().map(toMatch));
});

router.get('/:id/balls', (req, res) => {
  const since = Number(req.query.since ?? 0);
  if (!Number.isInteger(since) || since < 0) return res.status(400).json({ error: 'Invalid since' });
  if (!getMatch(req.params.id)) return res.status(404).json({ error: 'Match not found' });
  res.json({ balls: ballsSince(req.params.id, since) });
});

router.post('/:id/predictions', requireAuth, (req, res) => {
  const match = getMatch(req.params.id);
  if (!match) return res.status(404).json({ error: 'Match not found' });

  const { innings, over, bucket } = req.body || {};
  if (!Number.isInteger(innings) || innings !== match.innings
    || !Number.isInteger(over) || over < 1 || !validBuckets.includes(bucket)) {
    return res.status(400).json({ error: 'Invalid prediction' });
  }

  const currentOver = Math.floor(match.legal_balls / 6) + 1;
  if (currentOver >= over) return res.status(400).json({ error: 'Predicted over has already started' });

  const userId = Number(req.user.sub);
  try {
    db.prepare(`INSERT INTO predictions (match_id, user_id, innings, over_no, bucket)
      VALUES (?, ?, ?, ?, ?)`).run(req.params.id, userId, innings, over, bucket);
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT_UNIQUE') {
      return res.status(409).json({ error: 'Prediction already submitted for this over' });
    }
    throw err;
  }
  res.status(201).json({ prediction: { innings, over, bucket, points: null } });
});

router.get('/:id/leaderboard', (req, res) => {
  if (!getMatch(req.params.id)) return res.status(404).json({ error: 'Match not found' });
  res.status(200).json({ leaderboard: leaderboard(req.params.id) });
});

router.post('/:id/chat', requireAuth, async (req, res, next) => {
  try {
    if (!getMatch(req.params.id)) return res.status(404).json({ error: 'Match not found' });
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text) return res.status(400).json({ error: 'Message text is required' });

    const now = Date.now();
    const recent = (chatRate.get(req.user.sub) || []).filter((timestamp) => now - timestamp < 10000);
    if (recent.length >= 5) {
      chatRate.set(req.user.sub, recent);
      return res.status(429).json({ error: 'Rate limit exceeded' });
    }
    recent.push(now);
    chatRate.set(req.user.sub, recent);

    if (!(await moderateMessage(text))) {
      return res.status(422).json({ error: 'Message blocked by moderation' });
    }

    const user = db.prepare('SELECT id, name FROM users WHERE id = ?').get(Number(req.user.sub));
    const message = {
      type: 'chat',
      matchId: req.params.id,
      userId: user.id,
      userName: user.name,
      text,
      timestamp: new Date().toISOString(),
    };
    events.emit('chat', message);
    res.status(201).json({ message });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/ask', async (req, res, next) => {
  try {
    const match = db.prepare('SELECT * FROM matches WHERE id = ?').get(req.params.id);
    if (!match) return res.status(404).json({ error: 'Match not found' });
    const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
    if (!question) return res.status(400).json({ error: 'Question is required' });

    const batting = db.prepare(`SELECT innings, batter, SUM(batter_runs) AS runs,
      SUM(CASE WHEN extra_type = 'wide' THEN 0 ELSE 1 END) AS balls
      FROM balls WHERE match_id = ? GROUP BY innings, batter ORDER BY innings, batter`)
      .all(req.params.id);
    const bowling = db.prepare(`SELECT innings, bowler,
      SUM(batter_runs + CASE WHEN extra_type IN ('wide', 'noball') THEN extras ELSE 0 END) AS runs_conceded,
      SUM(CASE WHEN extra_type IS NULL OR extra_type NOT IN ('wide', 'noball') THEN 1 ELSE 0 END) AS legal_balls,
      SUM(is_wicket) AS wickets
      FROM balls WHERE match_id = ? GROUP BY innings, bowler ORDER BY innings, bowler`)
      .all(req.params.id);
    const balls = db.prepare(`SELECT innings, over_no, ball_no, batter, bowler, batter_runs,
      extras, extra_type, is_wicket, wicket_type, score, wickets, legal_balls, created_at
      FROM balls WHERE match_id = ? ORDER BY seq`).all(req.params.id);
    const answer = await answerMatchQuestion(question, {
      match: {
        id: match.id,
        name: match.name,
        teamA: match.team_a,
        teamB: match.team_b,
        status: match.status,
        innings: match.innings,
        score: match.score,
        wickets: match.wickets,
        legalBalls: match.legal_balls,
      },
      batting,
      bowling,
      balls,
    });
    res.status(200).json({ answer });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/simulate', requireAuth, requireRole('admin'), (req, res) => {
  const { id } = req.params;
  if (!getMatch(id)) return res.status(404).json({ error: 'Match not found' });
  const action = req.body?.action ?? 'start';
  if (!['start', 'reset'].includes(action)) return res.status(400).json({ error: 'action must be start or reset' });
  const ball = simulator.trigger(id, action);
  res.status(200).json({ matchId: id, action, ball, match: toMatch(getMatch(id)) });
});

module.exports = router;
