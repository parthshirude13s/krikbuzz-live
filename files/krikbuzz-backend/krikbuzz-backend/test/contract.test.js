const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createServer } = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const Database = require('better-sqlite3');
const jwt = require('jsonwebtoken');
const WebSocket = require('ws');

const backendRoot = path.resolve(__dirname, '..');
const workspaceRoot = path.resolve(backendRoot, '..', '..', '..');
const clientIndex = path.join(workspaceRoot, 'client', 'dist', 'index.html');
const jwtSecret = 'integration-test-secret';
let workDir;
let dbPath;
let port;
let baseUrl;
let child;
let stdout = '';
let stderr = '';

async function reservePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

async function request(route, { method = 'GET', token, body } = {}) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = text;
    }
  }
  return { status: response.status, body: payload };
}

async function waitForServer() {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Backend exited before becoming ready.\n${stdout}\n${stderr}`);
    }
    try {
      const response = await fetch(`${baseUrl}/api/health`, {
        signal: AbortSignal.timeout(750),
      });
      if (response.ok) return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`Backend did not become ready.\n${stdout}\n${stderr}`);
}

function receiveReplay(url, expectedCount) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const sequences = [];
    let settled = false;
    const timeout = setTimeout(() => finish(new Error('Timed out waiting for WebSocket replay')), 5000);

    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.close();
      if (error) reject(error);
      else resolve(result);
    }

    socket.on('message', (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch (error) {
        finish(error);
        return;
      }
      if (message.type !== 'ball') return;
      sequences.push(message.seq);
      if (sequences.length === expectedCount) finish(null, sequences);
    });
    socket.once('error', (error) => finish(error));
    socket.once('close', () => {
      if (sequences.length < expectedCount) {
        finish(new Error(`WebSocket closed after ${sequences.length} of ${expectedCount} replayed balls`));
      }
    });
  });
}

async function createFan(name) {
  const result = await request('/api/auth/signup', {
    method: 'POST',
    body: {
      name,
      email: `${name.toLowerCase().replace(/\W+/g, '-')}-${Date.now()}-${Math.random()}@example.test`,
      password: 'valid-test-password',
    },
  });
  assert.equal(result.status, 201);
  assert.equal(typeof result.body.token, 'string');
  return result.body.token;
}

before(async () => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krikbuzz-contract-'));
  dbPath = path.join(workDir, 'contract.sqlite');
  port = await reservePort();
  baseUrl = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [path.join(backendRoot, 'src', 'server.js')], {
    cwd: backendRoot,
    env: {
      ...process.env,
      PORT: String(port),
      DB_PATH: dbPath,
      JWT_SECRET: jwtSecret,
      GEMINI_API_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  await waitForServer();
});

after(async () => {
  if (child && child.exitCode === null) {
    await new Promise((resolve) => {
      const timeout = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(timeout);
        resolve();
      });
      child.kill();
    });
  }
  if (workDir) fs.rmSync(workDir, { recursive: true, force: true });
});

test('backend Step 1 and Step 2 HTTP/WebSocket contract', async (t) => {
  let fanToken;
  let fanId;
  let adminToken;

  await t.test('health returns the exact contract body', async () => {
    const result = await request('/api/health');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { status: 'ok' });
  });

  await t.test('built client routes fall back to index without swallowing API or WS paths', async (t) => {
    if (!fs.existsSync(clientIndex)) {
      t.skip('Build the client first to test production static hosting');
      return;
    }

    const home = await request('/');
    assert.equal(home.status, 200);
    assert.match(home.body, /Krikbuzz Live/);

    const deepLink = await request('/matches/demo');
    assert.equal(deepLink.status, 200);
    assert.match(deepLink.body, /Krikbuzz Live/);

    const unknownApi = await request('/api/not-a-route');
    assert.equal(unknownApi.status, 404);
    assert.deepEqual(unknownApi.body, { error: 'Not found' });

    const unknownWebSocketPath = await request('/ws');
    assert.equal(unknownWebSocketPath.status, 404);
    assert.deepEqual(unknownWebSocketPath.body, { error: 'Not found' });
  });

  await t.test('signup/login issue usable JWTs and simulation is admin-only', async () => {
    const email = `contract-${Date.now()}@example.test`;
    const signup = await request('/api/auth/signup', {
      method: 'POST',
      body: { email, name: 'Contract Fan', password: 'valid-test-password' },
    });
    assert.equal(signup.status, 201);
    assert.equal(signup.body.user.role, 'fan');
    assert.equal(jwt.verify(signup.body.token, jwtSecret).role, 'fan');
    fanToken = signup.body.token;
    fanId = signup.body.user.id;

    const login = await request('/api/auth/login', {
      method: 'POST',
      body: { email, password: 'valid-test-password' },
    });
    assert.equal(login.status, 200);
    assert.equal(jwt.verify(login.body.token, jwtSecret).sub, String(signup.body.user.id));

    const unauthenticated = await request('/api/matches/demo/simulate', {
      method: 'POST',
      body: { action: 'start' },
    });
    assert.equal(unauthenticated.status, 401);

    const forbidden = await request('/api/matches/demo/simulate', {
      method: 'POST',
      token: fanToken,
      body: { action: 'start' },
    });
    assert.equal(forbidden.status, 403);

    const adminLogin = await request('/api/auth/login', {
      method: 'POST',
      body: { email: 'admin@krikbuzz.com', password: 'admin123' },
    });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.body.user.role, 'admin');
    adminToken = adminLogin.body.token;

    const simulated = await request('/api/matches/demo/simulate', {
      method: 'POST',
      token: adminToken,
      body: { action: 'start' },
    });
    assert.equal(simulated.status, 200);
    assert.equal(simulated.body.ball.type, 'ball');
  });

  await t.test('ball history has ascending integer sequence numbers', async () => {
    const result = await request('/api/matches/demo/balls?since=0');
    assert.equal(result.status, 200);
    assert.ok(Array.isArray(result.body.balls));
    assert.ok(result.body.balls.length > 0);
    for (let index = 0; index < result.body.balls.length; index += 1) {
      assert.ok(Number.isInteger(result.body.balls[index].seq));
      if (index > 0) assert.ok(result.body.balls[index - 1].seq < result.body.balls[index].seq);
    }
  });

  await t.test('WebSocket replays missed balls in the exact REST sequence order', async () => {
    const matches = await request('/api/matches');
    const cursor = matches.body.find((match) => match.id === 'demo').lastSeq;
    const simulated = await request('/api/matches/demo/simulate', {
      method: 'POST',
      token: adminToken,
      body: { action: 'start' },
    });
    assert.equal(simulated.status, 200);

    const history = await request(`/api/matches/demo/balls?since=${cursor}`);
    const expected = history.body.balls.map((ball) => ball.seq);
    assert.ok(expected.length > 0);
    const socketUrl = `ws://127.0.0.1:${port}/ws?matchId=demo&since=${cursor}`;
    const replayed = await receiveReplay(socketUrl, expected.length);
    assert.deepEqual(replayed, expected);
    for (let index = 1; index < replayed.length; index += 1) {
      assert.equal(replayed[index], replayed[index - 1] + 1);
    }
  });

  await t.test('predictions reject a started over and a duplicate submission', async () => {
    const matches = await request('/api/matches');
    const match = matches.body.find((item) => item.id === 'demo');
    const currentOver = Math.floor(match.overs) + 1;

    const locked = await request('/api/matches/demo/predictions', {
      method: 'POST',
      token: fanToken,
      body: { innings: match.innings, over: currentOver, bucket: '0-5' },
    });
    assert.equal(locked.status, 400);

    const prediction = {
      innings: match.innings,
      over: currentOver + 2,
      bucket: '6-10',
    };
    const created = await request('/api/matches/demo/predictions', {
      method: 'POST',
      token: fanToken,
      body: prediction,
    });
    assert.equal(created.status, 201);
    assert.deepEqual(created.body.prediction, { ...prediction, points: null });

    const duplicate = await request('/api/matches/demo/predictions', {
      method: 'POST',
      token: fanToken,
      body: prediction,
    });
    assert.equal(duplicate.status, 409);

    const database = new Database(dbPath);
    database.pragma('busy_timeout = 5000');
    const current = database.prepare('SELECT * FROM matches WHERE id = ?').get('demo');
    const targetOverIndex = prediction.over - 1;
    const firstBallSeq = current.last_seq + 1;
    const insertSeedBall = database.prepare('INSERT INTO balls VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    for (let index = 0; index < 5; index += 1) {
      insertSeedBall.run(
        'demo', firstBallSeq + index, current.innings, targetOverIndex, index + 1,
        current.striker, 'Contract Bowler', 0, 0, null, 0, null, 0, 0,
        targetOverIndex * 6 + index + 1, new Date().toISOString(),
      );
    }
    database.prepare(`UPDATE matches SET last_seq = ?, legal_balls = ?, score = 0, wickets = 0
      WHERE id = ?`).run(firstBallSeq + 4, prediction.over * 6 - 1, 'demo');
    database.close();

    let scored = null;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const nextBall = await request('/api/matches/demo/simulate', {
        method: 'POST',
        token: adminToken,
        body: { action: 'start' },
      });
      assert.equal(nextBall.status, 200);
      const scoringDb = new Database(dbPath, { readonly: true });
      scored = scoringDb.prepare(`SELECT points FROM predictions
        WHERE match_id = ? AND user_id = ? AND innings = ? AND over_no = ?`)
        .get('demo', fanId, match.innings, prediction.over);
      scoringDb.close();
      if (scored && scored.points !== null) break;
    }
    assert.ok(scored);
    assert.notEqual(scored.points, null, 'prediction should be scored when its over finishes');

    const scoreDb = new Database(dbPath, { readonly: true });
    const { runs } = scoreDb.prepare(`SELECT SUM(batter_runs + extras) AS runs
      FROM balls WHERE match_id = ? AND innings = ? AND over_no = ?`)
      .get('demo', match.innings, targetOverIndex);
    scoreDb.close();
    const actualBucket = runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+';
    const buckets = ['0-5', '6-10', '11+'];
    const distance = Math.abs(buckets.indexOf(prediction.bucket) - buckets.indexOf(actualBucket));
    assert.equal(scored.points, prediction.bucket === actualBucket ? 10 : distance === 1 ? 3 : 0);

    const leaderboard = await request('/api/matches/demo/leaderboard');
    assert.equal(leaderboard.status, 200);
    assert.equal(leaderboard.body.leaderboard.find((entry) => entry.userId === fanId).points, scored.points);
  });

  await t.test('chat accepts five messages, rate-limits the sixth, and blocks abuse', async () => {
    for (let index = 0; index < 5; index += 1) {
      const result = await request('/api/matches/demo/chat', {
        method: 'POST',
        token: fanToken,
        body: { text: `Contract chat message ${index + 1}` },
      });
      assert.equal(result.status, 201);
      assert.equal(result.body.message.type, 'chat');
    }
    const limited = await request('/api/matches/demo/chat', {
      method: 'POST',
      token: fanToken,
      body: { text: 'Sixth contract message' },
    });
    assert.equal(limited.status, 429);

    const moderatorToken = await createFan('Moderation Test');
    const blocked = await request('/api/matches/demo/chat', {
      method: 'POST',
      token: moderatorToken,
      body: { text: 'You are an idiot' },
    });
    assert.equal(blocked.status, 422);
    assert.deepEqual(blocked.body, { error: 'Message blocked by moderation' });
  });

  await t.test('Ask the Match returns a grounded answer object', async () => {
    const result = await request('/api/matches/demo/ask', {
      method: 'POST',
      body: { question: 'Who scored the most runs?' },
    });
    assert.equal(result.status, 200);
    assert.deepEqual(Object.keys(result.body), ['answer']);
    assert.equal(typeof result.body.answer, 'string');
    assert.equal(result.body.answer, "I can't answer that from the available match data.");
  });
});
