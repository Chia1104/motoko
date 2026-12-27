# Motoko on a remote Postgres

What a turn costs when the database is a network hop away, where the time goes, and what to set. The
benchmark drives the runtime's public API (`createPiRuntime` over `processHost`) on MemoryStorage, SQLite and
Postgres, the last through a proxy that delays every byte by a set time each way. The model is pi-ai's
faux provider, streaming at a set rate: no keys, no network.

## Running it

```bash
pnpm install
# Any Postgres you may create a database on; the benchmark creates one of its own and drops it.
BENCH_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres pnpm --filter @chia1104/motoko-store-postgres bench
```

Without the URL only MemoryStorage and SQLite run. A run of the defaults takes about 15 minutes and
prints the tables below (Markdown) and writes every sample as JSON to `bench/results/`. Options are
environment variables:

| variable             | default                          | what                                                                                                                                                  |
| -------------------- | -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BENCH_DATABASE_URL` | none                             | A Postgres URL, of any database. The benchmark creates a database of its own and drops it. Without it, only MemoryStorage and SQLite run.             |
| `BENCH_RTTS`         | `0,2,10,40`                      | The round trips to simulate, in ms.                                                                                                                   |
| `BENCH_REPS`         | 7                                | Measured repetitions per scenario. One more unmeasured warm-up runs first.                                                                            |
| `BENCH_BACKENDS`     | `memory,sqlite,direct,postgres`  | The backends to run. `direct` is Postgres without the proxy.                                                                                          |
| `BENCH_TPS`          | 100                              | Tokens per second the model streams at.                                                                                                               |
| `BENCH_PROGRESS`     | pi-durable's                     | pi-durable `settings.progress` for the runtime, such as `partialIntervalMs=500,persistWithinMs=1000`, passed through `createPiRuntime({ settings })`. |
| `BENCH_POOL_MAX`     | 10, pg's default                 | The pg pool's size.                                                                                                                                   |
| `BENCH_OUT`          | `bench/results/<timestamp>.json` | Where to write the JSON results.                                                                                                                      |
| `BENCH_ONLY`         | all scenarios                    | Comma-separated scenario prefixes to run.                                                                                                             |
| `BENCH_CONCURRENT`   | 0, not run                       | Also run that many instances streaming a turn at once.                                                                                                |

`node --conditions=@chia1104/motoko-source bench/report.ts a.json [b.json]` prints a saved run again, or
compares two.

The benchmark runs the TypeScript sources with Node's type stripping (`node --conditions=@chia1104/motoko-source`),
so it needs no build.

## Method

- **The network.** `proxy.ts` is a TCP proxy (built like the tests' `FreezableProxy`) in a worker
  thread of its own, so its timers neither wait for nor delay the runtime's event loop. Each chunk of bytes
  is forwarded `RTT / 2` after it arrived, in order, either way; a new connection's first byte also
  waits one RTT (the TCP handshake). Calibration, every run:

  | path   | configured RTT | `SELECT 1` p50 (p10–p90) | new connection + `SELECT 1` p50 |
  | ------ | -------------- | ------------------------ | ------------------------------- |
  | direct | 0              | 0.58 (0.27–1.80) ms      | –                               |
  | proxy  | 0              | 0.71 (0.32–1.57) ms      | 7.8 ms                          |
  | proxy  | 2 ms           | 3.02 (2.70–6.67) ms      | 15.1 ms                         |
  | proxy  | 10 ms          | 11.2 (10.7–15.2) ms      | 60.7 ms                         |
  | proxy  | 40 ms          | 41.1 (40.7–45.3) ms      | 205 ms                          |

  A new connection costs about 5 RTT with SCRAM password auth. There is no TLS here, which adds about 2 RTT more
  (inferred from the protocol, not measured). The pool is filled and kept (`idleTimeoutMillis: 0`) before anything is
  measured, so the scenario numbers carry no connection setup.

- **Counting.** `meter.ts` wraps the `pg` pool (each `query()` is one statement, one round trip) and
  every pi-durable `Storage` (so MemoryStorage and SQLite are counted too). A statement is attributed to
  the Storage call it ran in, and that call to its caller: the runtime frame on its async stack, else the
  runtime call into the Harness it runs under, else the pi-durable frame. Commits run on pi-durable's commit
  line, whose pump keeps the async context of whoever started it, so commits are named by what they
  write (`entry pi.user`, `task pi.generation:running`, `doc pi.live`, ...).
- **Scenarios.** Each is measured 7 times after one unmeasured warm-up, on its own fresh scope; tables
  give the median and the range (min–max). A turn is measured with a reader attached to the session, as
  a browser holding an SSE connection: from the `submit()` call to `run:end` reaching that reader.
  Answers are 300 tokens (100 after a tool round), streamed at 100 tokens/s one token per chunk. The
  history scenarios read a session of 150 turns (600 events). The lease scenario holds 20 idle
  instances for 6 s with a 3 s TTL (renewal every 1 s).
- **Machine.** Apple M3 Pro (12 cores, 18 GB), macOS 27.4, Node 26.15.1, PostgreSQL 17.12 in Docker on the same
  machine, pg pool of 10 unless stated, on 2026-12-26. Other work kept the machine busy, so read the memory, 0 ms and
  2 ms columns as upper bounds. At 10 and 40 ms the round trips outweigh it.

What the proxy does not capture: jitter and its tail (a real p99 is worse than a fixed delay), packet
loss and retransmits, bandwidth limits (large catch-up pages cost more than their round trips here),
TLS handshakes and auth exchanges, a pooler such as PgBouncer in transaction mode (one more hop and its
own queueing), a loaded server (lock waits, I/O, autovacuum), and real data volumes behind the indexes:
every table here is small and hot in cache.

## Results

Median (min–max) in ms over 7 repetitions. Statements are per operation and do not depend on the RTT.

| operation                                             | statements | memory | pg 0 ms          | pg 2 ms          | pg 10 ms         | pg 40 ms         |
| ----------------------------------------------------- | ---------- | ------ | ---------------- | ---------------- | ---------------- | ---------------- |
| open an instance, new scope                           | 16         | 0.9    | 33.3 (17.3–62.5) | 66.5 (51.5–94.5) | 208 (187–237)    | 689 (660–770)    |
| open it again (has history)                           | 16         | 1.2    | 67.9 (14.6–147)  | 60.4 (54.5–88.0) | 201 (186–271)    | 687 (661–729)    |
| `createSession`                                       | 8          | 1.8    | 21.4 (13.2–77.8) | 40.8 (33.0–52.3) | 104 (95.8–141)   | 354 (338–409)    |
| `events()` on a new session                           | 4          | 1.2    | 9.0 (6.2–20.8)   | 19.8 (13.5–28.4) | 50.3 (47.3–67.6) | 169 (167–182)    |
| plain turn (300 tokens)                               | 20         | 3437   | 3503 (3423–3708) | 3420 (3350–3611) | 3583 (3454–3733) | 3897 (3840–4089) |
| turn with 3 tool calls, then 100 tokens               | 37         | 1315   | 1419 (1324–1626) | 1456 (1344–1659) | 1764 (1644–1825) | 2735 (2631–2892) |
| turn parked on an approval, approved                  | 39         | 1212   | 1308 (1270–1609) | 1432 (1310–1500) | 1700 (1619–1836) | 2805 (2694–3007) |
| `listSessions`, 50 sessions                           | 2          | 0.5    | 4.7 (2.3–6.5)    | 9.0 (7.3–22.1)   | 24.9 (23.6–29.6) | 90.5 (81.7–105)  |
| `events()` from the start, 150 turns                  | 12         | 4.4    | 42.8 (28.6–75.2) | 61.7 (45.3–80.7) | 171 (147–237)    | 528 (500–557)    |
| `events()` from a cursor one turn back, other runtime | 12         | 2.3    | 34.5 (18.3–53.8) | 65.6 (46.0–150)  | 152 (144–188)    | 512 (493–543)    |

What a user feels in the plain turn: when `submit()` resolves, when the model is called, when the
first streamed delta reaches the reader, the gaps between deltas, and how far each delta trails the
model producing it (lag):

| target   | `submit()` | model called | first delta | gap p50 | gap p95 | lag p95 | `run:end` |
| -------- | ---------- | ------------ | ----------- | ------- | ------- | ------- | --------- |
| memory   | 1.4        | 3.6          | 105         | 105     | 113     | 12.4    | 3437      |
| pg 0 ms  | 21.3       | 34.8         | 136         | 105     | 114     | 13.2    | 3503      |
| pg 2 ms  | 32.9       | 55.6         | 158         | 108     | 113     | 12.6    | 3420      |
| pg 10 ms | 92.4       | 160          | 262         | 106     | 113     | 12.6    | 3583      |
| pg 40 ms | 298        | 526          | 627         | 108     | 126     | 22.9    | 3897      |

The 100 ms between deltas is pi-durable's `partialIntervalMs`: the faux model produces a token every
10 ms, and pi-durable commits the partial answer to memory at most every 100 ms.

Tool calls and approvals:

| target   | tool round (3 calls) | approval request reaches reader | `approve()` resolves | approve → tool result |
| -------- | -------------------- | ------------------------------- | -------------------- | --------------------- |
| memory   | 145                  | 73.9                            | 0.7                  | 1.7                   |
| pg 0 ms  | 215                  | 121                             | 8.4                  | 23.6                  |
| pg 2 ms  | 261                  | 172                             | 20.2                 | 61.2                  |
| pg 10 ms | 461                  | 306                             | 41.4                 | 122                   |
| pg 40 ms | 1149                 | 848                             | 147                  | 413                   |

Many instances at once (20 instances each streaming a plain turn together, pg 40 ms, 5 repetitions):

| pool size | `submit()` p50 | first delta p50 | first delta, slowest | `run:end` p50 | gap p95 |
| --------- | -------------- | --------------- | -------------------- | ------------- | ------- |
| 5         | 1132           | 2091            | 2159                 | 5390          | 154     |
| 10        | 589            | 1135            | 1173                 | 4416          | 142     |
| 20        | 325            | 652             | 655                  | 3902          | 120     |
| 40        | 325            | 659             | 662                  | 4364          | 128     |

20 idle instances of one store renew their leases in 1 statement per renewal interval.

## Conclusions

**Is it usable on a remote database?** Within a region (1 to 10 ms), yes: at 10 ms the first token reaches the
browser at 262 ms instead of 105, and a tool round costs about 320 ms more than in memory. At 40 ms (across
regions) streaming itself still feels live, since deltas arrive every 110 ms as on MemoryStorage. Everything around
the stream is slow, though: the first token comes 627 ms after `submit()`, each tool round costs about a second more,
an approval request shows 848 ms after the input, and opening an instance or catching up a long session takes 510 to
690 ms. An agent making five tool rounds a turn waits about five seconds more (inferred from the per-round number).

**Where the time goes.** pi-durable serializes its reads and commits, so a statement mostly waits for the one before it
and wall time is about statements × RTT:

- A plain turn is 7 commits of two statements each and 6 reads. 12 of its statements come before the model is called.
  Three of the commits are the deferred `pi.live` flushes, which run beside the stream and hold no delta back.
- A turn with three tool calls makes 16 commits.
- An open is the lease, the storage, pi-durable's recovery scans (`scanTasks` ×10, `scanSubmissions` ×1), the
  runtime's `harness.inspect()` (`scanSubmissions` ×2) and the sessions record.
- Each commit is one read plus one guarded write. That is a deliberate choice, which keeps pi-durable's checks in
  TypeScript, ported unchanged. Folding the checks into the write would make a commit one round trip.

## Recommended settings for a remote database

- **Same region.** The first token comes at 262 ms at 10 ms and at 627 ms at 40 ms, and a tool round takes 461 and
  1149 ms.
- **Pool size ≥ the number of instances that run a turn at the same time.** Each running instance keeps one
  connection busy for each of its statements, back to back. With 20 instances streaming at 40 ms, a pool
  of 10 put the first token at 1135 ms, and a pool of 20 at 652 ms, as in a single turn.
- **Keep connections**: pg's pool closes a connection idle for 10 s (`idleTimeoutMillis`), and a new
  one costs 205 ms at 40 ms here, before TLS. Set `idleTimeoutMillis` to 60 s or more (or 0), `min` to the usual
  number of concurrent turns, and `keepAlive: true`.
- **`settings.progress`** (`createPiRuntime({ settings })`): leave `partialIntervalMs` at 100. Raising it saves no
  statement and makes the stream choppy (at 500, 583 ms gaps and a first delta at 1007 ms). Raise `persistWithinMs` to
  3000 to 5000 if losing that much of a partial answer in a crash is acceptable: at 5000 a 300-token turn goes from 20
  statements to 14, with no latency gain.
- **Lease**: the defaults (TTL 30 s, renewal every 10 s) suit a remote database. A renewal is one round
  trip, so even at 40 ms the deadline has more than 20 s of margin. A crashed process blocks its scopes for the TTL, so
  shorten it only if takeover speed matters. Each renewal still writes every held lease's row, which costs WAL and
  vacuum work, not round trips. Keep `renewIntervalMs` at most a third of the TTL, so that two lost
  renewals do not lose the lease.
- **Close idle instances** with [`closeIdleAfterMs`](https://motoko.chia1104.dev/docs/pi/closing-idle-instances): without
  it the runtime keeps every instance it opened, with its
  memory and its lease, until `runtime.close()`.
- **A pooler** in transaction mode should work, since the storage holds no session state: no advisory
  lock outside `migrate()`, no named prepared statements. This was not tested, and it adds a hop to each
  of the round trips above.
