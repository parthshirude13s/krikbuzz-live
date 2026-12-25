const { WebSocketServer, WebSocket } = require('ws');
const { events, getMatch, ballsSince } = require('./scoring');

/*
 * RECONNECT REPLAY (interview walkthrough)
 *
 * The client remembers the highest seq it has processed and reconnects with
 * /ws?matchId=demo&since=<thatSeq>.
 *
 * The risk is a race: a ball bowled between "read history" and "subscribe to
 * live" would be lost. Subscribing first instead could deliver live balls
 * before older ones, or deliver a ball twice.
 *
 * Our fix: history read, replay sends and subscription run in ONE synchronous
 * block. better-sqlite3 is synchronous and there is no await, so Node's event
 * loop cannot run the simulator timer or an HTTP request in the middle.
 *   - balls committed before this block are in the query result
 *   - balls committed after it are broadcast to the now-subscribed socket
 * ws.send() queues frames in call order over TCP, so replay arrives first, in
 * ascending seq, then live. No gaps, no duplicates.
 *
 * Limits: this relies on a single server process. Multiple instances would
 * need per-client buffering plus a shared pub/sub. Only the current and
 * previous innings are retained.
 */
function attachWebSocket(server) {
  const wss = new WebSocketServer({ server, path: '/ws' });
  const rooms = new Map(); // matchId -> Set of sockets

  wss.on('connection', (socket, req) => {
    const params = new URL(req.url, 'http://localhost').searchParams;
    const matchId = params.get('matchId');
    const raw = params.get('since');
    const since = raw === null ? null : Number(raw);

    socket.on('error', (err) => console.error('WS error:', err.message));
    if (!matchId || !getMatch(matchId)) return socket.close(1008, 'Unknown matchId');
    if (since !== null && (!Number.isInteger(since) || since < 0)) return socket.close(1008, 'Invalid since');

    // --- critical section: keep synchronous (no await) ---
    if (since !== null) {
      for (const ball of ballsSince(matchId, since)) socket.send(JSON.stringify(ball));
    }
    if (!rooms.has(matchId)) rooms.set(matchId, new Set());
    rooms.get(matchId).add(socket);
    // --- end critical section ---

    socket.isAlive = true;
    socket.on('pong', () => { socket.isAlive = true; });
    socket.on('close', () => rooms.get(matchId)?.delete(socket));
  });

  events.on('ball', (ball) => {
    broadcast(ball);
  });

  for (const eventName of ['leaderboard', 'chat', 'commentary']) {
    events.on(eventName, (event) => broadcast(event));
  }

  function broadcast(event) {
    const message = JSON.stringify(event);
    for (const socket of rooms.get(event.matchId) || []) {
      if (socket.readyState === WebSocket.OPEN) socket.send(message);
    }
  }

  // Drop dead connections that never sent a close frame.
  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      if (!socket.isAlive) { socket.terminate(); continue; }
      socket.isAlive = false;
      socket.ping();
    }
  }, 30000);
  wss.on('close', () => clearInterval(heartbeat));
}

module.exports = attachWebSocket;
