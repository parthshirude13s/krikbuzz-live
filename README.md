# Krikbuzz Live

Krikbuzz Live is a real-time cricket match centre with a Node.js/Express API,
SQLite match state, WebSocket ball updates, and a responsive React/Vite client.
The demo match is `demo` (India vs Australia).

## Requirements

- Node.js 20 or later
- npm
- Optional: a Google Gemini API key for AI moderation, commentary, and match Q&A

## Local setup

From the workspace root, install each application's dependencies:

```sh
npm install --prefix files/krikbuzz-backend/krikbuzz-backend
npm install --prefix client
```

Copy `files/krikbuzz-backend/krikbuzz-backend/.env.example` to `.env` in that
backend directory. Set a private `JWT_SECRET` and optionally provide
`GEMINI_API_KEY`. The example values are for local development only.

Start the backend and client in separate terminals from the workspace root:

```sh
npm start
```

```sh
npm run dev
```

The API listens on port `3000`; Vite serves the client on port `5173` and
proxies `/api` and `/ws` to the backend. Open the Vite URL printed in the
terminal. For a separate backend origin, set `VITE_API_URL` in `client/.env`
(see `client/.env.example`).

The root scripts also include:

```sh
npm test
npm run build
npm run lint
```

## Single-service production deployment

Build from the workspace root with `npm run build`. It installs the backend
runtime and frontend build dependencies, then creates `client/dist`. Start the
single HTTP/WebSocket service with `npm start`; Express serves that build and
falls back to `index.html` for client-side routes while keeping `/api` and
`/ws` paths out of the SPA fallback. The production client uses same-origin
relative `/api` and `/ws` URLs, including `wss://` when the site is served over
TLS. The Vite proxy is only for local development.

For Render, use Node 20+, build command `npm run build`, and start command
`npm start`. Set `JWT_SECRET` and, optionally, `GEMINI_API_KEY` in the service
environment. SQLite data is local to the service filesystem; attach a
persistent disk and set `DB_PATH` to a file on that disk (for example,
`/var/data/krikbuzz.db`) if match state must survive redeploys. The demo admin
credentials are development-only and should be replaced or disabled before
public deployment.

The admin demo account is `admin@krikbuzz.com` / `admin123`. A fan can create an
account through signup or use the client's one-click demo fan login. Do not
use the demo admin credentials or development JWT secret in a deployed
environment.

## Environment variables

Backend settings belong in
`files/krikbuzz-backend/krikbuzz-backend/.env`:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP and WebSocket server port |
| `JWT_SECRET` | Development-only value | JWT signing secret; replace before deployment |
| `DB_PATH` | `data/krikbuzz.db` | SQLite database path, relative to the backend working directory |
| `GEMINI_API_KEY` | Empty | Enables Gemini moderation, ball commentary, and Ask the Match |

Client settings belong in `client/.env`:

| Variable | Default | Purpose |
| --- | --- | --- |
| `VITE_API_URL` | Empty | Optional backend origin; empty uses the Vite development proxies |

`.env`, databases, dependency folders, and build output are excluded by the root
`.gitignore`. Keep real API keys and signing secrets out of source control.

## Architecture and API

- `files/krikbuzz-backend/krikbuzz-backend/src/server.js` composes the REST
  routes, SQLite connection, simulator, and `/ws` WebSocket server.
- `src/scoring.js` stores each simulated ball and scoreboard update in SQLite
  transactions, assigns monotonically increasing match sequence numbers, and
  emits events after commit.
- `src/matches.js` exposes match history, predictions and leaderboard, fan
  chat, grounded Q&A, and the admin-only simulator endpoint.
- `client/src/App.tsx` loads the match snapshot, restores recent balls, and
  listens for ball, commentary, leaderboard, and chat events.

Important routes:

| Route | Purpose |
| --- | --- |
| `GET /api/health` | Health check |
| `POST /api/auth/signup`, `POST /api/auth/login` | Create a fan account or obtain a JWT |
| `GET /api/matches` | Match snapshots |
| `GET /api/matches/demo/balls?since=<seq>` | Ordered ball history after a cursor |
| `POST /api/matches/demo/simulate` | Admin-only simulation/reset |
| `POST /api/matches/demo/predictions` | Authenticated over prediction |
| `GET /api/matches/demo/leaderboard` | Ranked prediction points |
| `POST /api/matches/demo/chat` | Authenticated, moderated, rate-limited chat |
| `POST /api/matches/demo/ask` | Match-data Q&A |
| `/ws?matchId=demo&since=<seq>` | Replay and live match events |

## WebSocket reconnect replay

Every committed ball has a monotonically increasing `seq`. A client reconnects
with the last sequence it processed:

```text
/ws?matchId=demo&since=42
```

The server reads and sends all stored balls with `seq > 42`, in ascending
order, then adds the socket to that match's live room. These synchronous
operations run in one Node.js event-loop turn, with no `await` between them.
Because SQLite reads/writes are synchronous in this process, the simulator
cannot commit a ball in the gap between history replay and room subscription:
balls committed before the turn are replayed; later balls are broadcast live.
The client deduplicates by sequence and reconnects using its newest cursor.
This avoids missed or duplicated balls in the current single-process design.

The guarantee depends on one server process and the retained SQLite ball
history. A multi-instance deployment needs a shared event and durable replay
store; in-memory rooms and the local `EventEmitter` are process-local.

## Grounded AI and hallucination guardrails

For each Ask request, the backend queries SQLite for the exact match snapshot,
batting totals, bowling totals, and ball records, then passes that context with
an instruction to answer only from those facts and refuse questions the data
cannot support. It does not use external match data or ask Gemini to fill
missing statistics. With no API key or a failed Gemini request, the endpoint
returns a refusal instead of inventing an answer. Commentary is generated
asynchronously from an individual ball record so Gemini latency does not delay
the live ball broadcast; ball-data commentary is used as a fallback.

Prompt instructions reduce unsupported answers but do not mathematically
guarantee model truthfulness. For higher-assurance production answers, resolve
questions into parameterized database queries, return cited source rows, and
validate any generated wording against those results.

## Scaling WebSockets toward 100,000 fans

The current implementation is intentionally a single-process demo: each
server has an in-memory room map, SQLite storage, and a local event emitter.
Scaling it requires separating the socket gateways, durable match events, and
ball production:

1. Run multiple stateless WebSocket/API instances behind a load balancer. Each
   instance owns only its connected sockets and can fan out to those local
   clients.
2. Publish committed match events to Redis Pub/Sub (or a managed equivalent)
   on channels partitioned by match. Each gateway subscribes for the matches
   it serves and forwards events to its local room. Shard hot matches and
   provision Redis network throughput for their fan-out.
3. Keep replay history in a shared durable event store such as PostgreSQL or
   Redis Streams/Kafka; Pub/Sub alone is ephemeral and cannot replay events
   missed while disconnected. Use sequence cursors with subscribe/buffer,
   durable backfill, sequence-based deduplication, and then flush buffered
   events to close the replay/live race.
4. Ensure exactly one simulator/leader produces balls for a match, using
   partitioned workers or a distributed lease, and commit the sequence before
   publishing it. This prevents duplicate scoring when API instances scale.
5. Load-test connection counts and fan-out, then size gateway instances for
   file descriptors, memory, CPU, heartbeat traffic, and outbound bandwidth.
   Add backpressure/drop policies for slow consumers, connection limits,
   observability, and graceful draining during deploys.

Redis Pub/Sub plus shared durable replay and horizontally scaled gateways is
an architecture direction, not a claim that the current SQLite demo can
already serve 100,000 concurrent connections.
