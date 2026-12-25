# Krikbuzz Live Architecture

## 1. System Overview

Krikbuzz Live is a real-time cricket match centre built as a small monolithic
Node.js service. Express serves the REST API and built React application,
while a `ws` WebSocket server shares the same HTTP server for live updates.
SQLite is the source of truth for users, match state, ball history,
predictions, and leaderboard points.

### Component Diagram

```mermaid
flowchart LR
    Browser["React/Vite Browser\nREST + WebSocket"]
    Express["Express API\nAuth, Matches, Chat, Q&A"]
    WSS["WebSocket Server\nReplay + Live Rooms"]
    Scoring["Scoring & Simulator"]
    SQLite[("SQLite\nWAL mode")]
    Gemini["Google Gemini\nModeration, Commentary, Q&A"]

    Browser -->|HTTPS / REST| Express
    Browser <-->|WebSocket /ws?matchId&since| WSS
    Express --> SQLite
    Express -->|JWT/RBAC| Express
    Express -->|Moderate / Ask| Gemini
    Scoring -->|Transaction commit| SQLite
    Scoring -->|Ball / leaderboard / commentary events| WSS
    Scoring -->|Generate commentary| Gemini
    WSS -->|Replay and live events| Browser
```

ASCII view:

```text
+--------------------------+       +-------------------------------+
| React/Vite Browser       |       | Node.js / Express / ws        |
| - Match snapshot         |  HTTP | - /api routes                 |
| - REST history bootstrap |<=====>| - JWT authentication          |
| - WebSocket cursor       |       | - prediction, chat, Q&A logic |
| - Exponential retry      |       +---------------+---------------+
+--------------------------+                       |
         ^                                          | SQLite reads/writes
         | WSS /ws?matchId=demo&since=<seq>         v
         +----------------------+   +-------------------------------+
                                +-->| SQLite (WAL)                  |
                                    | users/matches/balls/predictions|
                                    +---------------+---------------+
                                                    ^
                                                    | atomic transaction
                                    +---------------+---------------+
                                    | Simulator + Scoring           |
                                    | - one delivery every 3s       |
                                    | - monotonic sequence          |
                                    | - over settlement             |
                                    +---------------+---------------+
                                                    |
                                            Gemini API calls
                                        moderation/commentary/Q&A
```

Runtime composition lives in `src/server.js`: Express, the HTTP server,
WebSocket attachment, static client hosting, and simulator startup. The demo
simulator starts for match `demo` when the service starts.

## 2. SQLite Data Model

SQLite is configured with WAL journal mode and a configurable `DB_PATH`
(default `data/krikbuzz.db`). Better-sqlite3 operations are synchronous within
the Node process.

### Entity Relationship Diagram

```mermaid
erDiagram
    USERS ||--o{ PREDICTIONS : submits
    MATCHES ||--o{ BALLS : contains
    MATCHES ||--o{ PREDICTIONS : has

    USERS {
        INTEGER id PK
        TEXT email UK
        TEXT name
        TEXT password_hash
        TEXT role "fan or admin"
    }
    MATCHES {
        TEXT id PK
        TEXT name
        TEXT team_a
        TEXT team_b
        TEXT status
        INTEGER innings
        INTEGER last_seq
        INTEGER score
        INTEGER wickets
        INTEGER legal_balls
        TEXT striker
        TEXT non_striker
    }
    BALLS {
        TEXT match_id PK,FK
        INTEGER seq PK
        INTEGER innings
        INTEGER over_no
        INTEGER ball_no
        TEXT batter
        TEXT bowler
        INTEGER batter_runs
        INTEGER extras
        TEXT extra_type
        INTEGER is_wicket
        TEXT wicket_type
        INTEGER score
        INTEGER wickets
        INTEGER legal_balls
        TEXT created_at
    }
    PREDICTIONS {
        INTEGER id PK
        TEXT match_id FK
        INTEGER user_id FK
        INTEGER innings
        INTEGER over_no
        TEXT bucket "0-5, 6-10, or 11+"
        INTEGER points
    }
```

### Schema Details

| Table | Purpose and important constraints |
| --- | --- |
| `users` | Accounts and roles. Email is unique, passwords are stored as bcrypt hashes, and roles are constrained to `fan` or `admin`. |
| `matches` | Current snapshot for each match. `last_seq` is monotonic and is deliberately never reset, preserving valid client cursors across innings. |
| `balls` | Append-only delivery history. `(match_id, seq)` is the primary key, so sequence numbers are unique per match. `seq > since` queries are ordered ascending. |
| `predictions` | One over-bucket prediction per `(match_id, user_id, innings, over_no)`. `points` starts as `NULL`, then receives 10/3/0 when the over is settled. |

Each simulated ball and the corresponding match-score update use a single
Better-sqlite3 transaction. A successful commit:

1. increments `matches.last_seq`;
2. inserts a complete delivery row;
3. updates the match score, wickets, legal-ball count, and batters; and
4. may settle predictions for the completed over.

This ordering prevents an event or HTTP response from observing a ball row
without its scoreboard update. After commit, `scoring.js` emits an in-process
`EventEmitter` ball event; WebSocket rooms and the commentary pipeline consume
that event.

The reset path advances the innings and deliberately retains the previous
innings only until the next reset. `resetMatch` deletes balls older than
`innings - 1`, while the global sequence remains unchanged.

## 3. WebSocket Reconnect and Replay Flow

### Sequence Cursor

A client tracks the highest processed ball sequence in `lastSeq`. It initially
loads `/api/matches/demo/balls?since=<seq>` and later reconnects with:

```text
/ws?matchId=demo&since=<seq>
```

The REST and WebSocket replay paths use the same `ballsSince(matchId, since)`
query and the same wire-format conversion, so both deliver the same ordered
ball shape:

```sql
SELECT *
FROM balls
WHERE match_id = ? AND seq > ?
ORDER BY seq ASC;
```

### Replay-Live Gap Protection

The existing single-process implementation closes the replay/live race without
an extra network request:

```mermaid
sequenceDiagram
    participant C as Browser
    participant W as WebSocket Server
    participant DB as SQLite
    participant S as Simulator

    C->>W: CONNECT /ws?matchId=demo&since=42
    W->>DB: SELECT balls WHERE seq > 42 ORDER BY seq
    DB-->>W: seq 43..50
    W-->>C: send seq 43
    W-->>C: send seq 44
    W-->>C: ...
    W-->>C: send seq 50
    Note over W,C: Replay and room subscription happen synchronously
    W->>W: Add socket to demo room
    S->>DB: Commit seq 51 atomically
    S->>W: Emit process-local ball event
    W-->>C: send seq 51 live
```

Because replay reads and room subscription run in one synchronous Node.js event
loop turn with no `await`, there is no commit opportunity between the replay
query and subscription in this process:

- balls committed before the turn appear in the replay query;
- balls committed after the turn are emitted to the newly subscribed socket;
- ordered `socket.send()` calls queue replay frames before later live frames;
- the client uses sequence de-duplication as an additional safety check.

The client handles disconnects with exponential reconnect delays, capped at
15 seconds. It sends its newest sequence on every attempt. Each socket is also
pinged every 30 seconds and terminated if it does not respond with a pong.

The REST history query can be used for a bootstrap after initial page load.
Current client behavior retains only the most recent 12 balls in UI state while
continuing to track the newest sequence.

### Guarantees and Limits

This is a strong design for one process. It depends on:

- one SQLite writer;
- one process-local `EventEmitter`;
- ball history remaining in SQLite; and
- the replay and subscription being in the same atomic event-loop turn.

It is not, by itself, a distributed replay protocol. More than one API or
WebSocket process would require shared pub/sub and durable replay history.

## 4. AI Grounding and Rate-Limiting

The Gemini integration uses `gemini-3.5-flash-lite` and supports three flows:

1. **Chat moderation**: classify a message as exactly `SAFE` or `BLOCK`.
2. **Ball commentary**: summarize only the supplied delivery fields.
3. **Ask the Match**: answer from a structured SQLite match context.

When `GEMINI_API_KEY` is absent, moderation uses keyword fallback,
commentary uses a deterministic ball-data fallback, and Q&A refuses to answer.
If a Gemini request fails or returns an invalid shape, the same fallback or
refusal behavior applies.

### Chat Moderation

Before a chat event is emitted:

1. the user must have a valid JWT;
2. text must be non-empty;
3. the per-user rolling-window limiter checks 5 messages in 10 seconds;
4. Gemini or the keyword fallback marks the message SAFE or BLOCK; and
5. only a SAFE message is broadcast and persisted in memory as a live event.

Chat is currently not stored in SQLite. The broadcaster sends it to WebSocket
clients, and the browser retains the latest 80 in UI state.

The rate limit is implemented by a process-local `Map` keyed by JWT subject:
timestamps newer than 10 seconds remain in the window, and 429 is returned
after 5 accepted attempts. It does not provide a durable or cross-instance
limit.

### Grounded Match Q&A

`POST /api/matches/:id/ask` retrieves four independent sources of truth before
calling Gemini:

- match snapshot;
- batting totals grouped by innings and batter;
- bowling totals grouped by innings and bowler; and
- all retained ball records for the match.

The prompt instructs Gemini to use only this JSON context and to return exactly
`"I can't answer that from the available match data."` when unsupported.
Therefore an answer is not based on match information found from the open
internet or inferred from an omitted field.

Prompt grounding reduces hallucination risk but does not prove correctness.
The deterministic fallback is used on missing credentials and API errors.
A stronger production design should:

- route supported questions to parameterized SQL operations;
- return structured facts plus source-row IDs or timestamps;
- validate numbers and names against query results; and
- apply response schemas or output checks instead of relying only on prose
  instructions.

### AI Rate and Cost Controls

The current Gemini calls are:

- moderation for each chat attempt that passes the chat limiter;
- commentary once after every simulated ball; and
- Q&A once per Ask request.

The process currently has no Ask or Q&A budget limiter. Recommended controls
are a Redis sliding-window rate limiter shared by API instances, per-user and
per-match budgets, Gemini concurrency limits, retries with exponential backoff
and jitter, request timeouts, and provider usage/cost alerts. Moderate chat
and Ask with separate limits because their abuse and cost profiles differ.

## 5. Key Engineering Trade-offs

| Decision | Benefit | Trade-off / future change |
| --- | --- | --- |
| Express monolith | Simple deployment and low operational overhead | Single failure domain and limited independent scaling |
| SQLite + synchronous writes | Zero extra infrastructure, ACID transactions, easy replay | One writer, local filesystem, and process affinity limit throughput and horizontal scale |
| WAL mode | Better reads while writes occur | Not a distributed database; durability still depends on persistent backing storage |
| Monotonic per-match sequence | Precise replay, ordering, and deduplication | Multi-leader writers must guarantee uniqueness and a shared ordering point |
| Keep only current/previous innings | Bounded ball storage | Historical questions and analytics need a separate retained event store |
| In-process `EventEmitter` | Lowest latency for a single demo process | Events are lost across restarts and are invisible to other processes |
| In-memory WebSocket rooms | No Redis dependency | Memory and subscriptions are process-local; load balancing needs sticky routing or pub/sub |
| JWT bearer authentication | Stateless API authentication | 7-day token lifetime requires explicit revocation or shorter rotation for production |
| Gemini for three features | Natural-language moderation, commentary, and Q&A | External latency, quota, cost, and 404/model availability must be handled by fallbacks |
| Prompt-based grounding | Quick implementation and no fixed question grammar | Hard to guarantee correctness; structured queries/citations are safer |
| Process-local chat rate map | Simple and fast for the demo | Resets on restart and is bypassed by multiple API processes |
| 3-second simulator cadence | Predictable live demo behavior | Artificial load and one match can be replaced by match producer workers |

## 6. Scaling to 100,000 Concurrent Users

The current SQLite-and-in-memory design should not be expected to serve
100,000 WebSocket clients. A production target should split connection,
event, state, and AI responsibilities.

### Target Architecture

```mermaid
flowchart LR
    DNS["Global DNS / CDN"]
    LB["L7 Load Balancer"]
    API["Stateless API Instances"]
    WS["WebSocket Gateway Fleet"]
    Redis["Redis\nPub/Sub + Rate Limiting"]
    Producer["Partitioned Match Producers"]
    Replay["Durable Event Store\nPostgres / Kafka / Redis Streams"]
    State["Postgres or Managed SQL"]
    AI["AI Queue + Gemini"]

    DNS --> LB
    LB --> API
    LB --> WS
    API --> Redis
    API --> State
    API --> AI
    Producer --> State
    Producer --> Replay
    Producer --> Redis
    Replay --> WS
    Redis --> WS
```

### 1. Separate WebSocket Gateways

Run a fleet of WebSocket-only gateway instances behind an L7 load balancer.
Gateways should hold only connected sockets and lightweight match subscriptions.
Use match-partitioned fan-out and no sticky-session requirement when shared
pub/sub is used.

Estimate and load-test 100k connections. Gateway capacity depends on:

- file descriptors and OS socket limits;
- outbound bandwidth, not merely CPU;
- memory per connection and WebSocket buffers;
- ping traffic and slow-consumer management;
- TLS termination cost;
- and the number of hot match rooms.

Deploy 100k as a measured target rather than a fixed instance count. Add
connection limits and readiness/draining support for rolling deploys.

### 2. Pub/Sub for Live Fan-Out

Publish committed match events to Redis or a managed equivalent:

```text
match:{matchId}:events
```

Every gateway subscribes to channels for matches with local clients, then
forwards events to those sockets. Use shard partitions for especially hot
matches and tune fan-out, compression, and batching.

Pub/sub is not replay storage. It is only the fast live hop.

### 3. Durable, Sequence-Ordered Replay

Retain ball and match events in a shared durable store such as PostgreSQL,
Kafka, or Redis Streams. On reconnect:

1. subscribe/buffer for the match first;
2. read durable events with `seq > cursor` in ascending order;
3. deduplicate against the buffer and send replay events; and
4. merge live events after replay, preserving sequence order.

This subscribe-buffer-backfill sequence avoids a replay/live gap under
multiple processes. Cursor validation, TTL/retention, and explicit
"history unavailable" behavior are required because a 100k-fan reconnect storm
can be more expensive than normal live traffic.

### 4. Partition Match Production

Use exactly one active producer (or a leader-elected worker set) per match.
Reserve a distributed lease or partition key to prevent duplicate balls.
The producer commits sequence and match state to shared storage before
publishing the event.

Choose PostgreSQL or a managed transactional database for authoritative
match state and predictions. Keep SQLite only for local development or a
single-node deployment.

### 5. Scale APIs and Shared Limiting

Make API instances stateless. Move chat, Ask, login throttling, and abuse
limits to Redis sliding-window counters keyed by user, IP, and route. Add
request timeouts and per-route concurrency quotas.

Expected API capacity is likely much lower than WebSocket count; benchmark
actual workloads. Cache inexpensive read models such as match snapshots and
leaderboards, using short TTLs or event invalidation.

### 6. Move AI Off the Critical WebSocket Path

Ball commentary should be produced asynchronously by a job queue with bounded
concurrency. If a Gemini job is slow or unavailable:

- deliver the ball immediately;
- use deterministic commentary fallback; and
- retry or mark an AI side event for later.

Ask the Match should use a bounded queue or separate worker pool, provider
timeouts, retry budgets, result caching for repeated questions, and AI-specific
usage budgets.

### 7. Capacity and Reliability Controls

- load test with realistic reconnect/replay and fan-out patterns;
- add Prometheus/OpenTelemetry metrics for connections, message age,
  replay depth, socket send latency, database waits, and Gemini latency;
- detect slow consumers and apply bounded queues or per-socket backpressure;
- drain connections and stop accepting new traffic during deploys;
- partition hot matches into dedicated gateway/producer groups;
- make database and replay stores the authoritative recovery sources;
- add SLOs, alerts, and provider fallback before public launch.

With these changes, scaling is mostly partitioned connection management,
durable event fan-out, and shared state. Scaling the current in-process
SQLite demo alone would not achieve the 100k concurrency target.
