# llm-router

An OpenAI-compatible router between game players and hosted LLM APIs: provider keys stay on the server, players authenticate with their own tokens, each player has limits, a global budget caps spend, calls fail over between providers, and every call is accounted. It lets a game offer LLM play paid by its developer (a free trial, a premium tier) without shipping an API key to clients. See [SPEC.md](SPEC.md) for the requirements.

It runs on Node.js (a single process, SQLite accounting) and on Cloudflare Workers (D1 accounting, limit state in a Durable Object), from the same platform-agnostic core, following the layout of [template-agnositic-server](https://github.com/wighawag/template-agnositic-server).

License: AGPL-3.0-only.

## Layout

```
packages/
  server/                  llm-router-app: the core, a Hono app built by createServer(options); no Node or Workers API
    src/index.ts           routes: /v1/chat/completions, /v1/models, /v1/tokens/anonymous, /admin/*
    src/config.ts          config format and validation
    src/secrets.ts         *Env / *File secret references
    src/auth.ts            HMAC player tokens (Web Crypto)
    src/hygiene.ts         alias allowlist, max_tokens cap, prompt cap, field allowlist
    src/upstream.ts        provider calls and failover
    src/stream.ts          SSE relay, usage from the stream
    src/breaker.ts         per-route circuit breakers
    src/limits.ts          per-player limits, global budget, in-flight holds
    src/cost.ts            usage parsing and prices (with time-of-day windows)
    src/store.ts           accounting over remote-sql (SQLite or D1)
    src/schema/sql/db.sql  the tables
  remote-sql-node-sqlite/  remote-sql over Node's built-in node:sqlite
platforms/
  nodejs/                  llm-router CLI: serve, issue-token, report, game
  cf-worker/               the Worker, the LimitsObject Durable Object, wrangler.toml
```

The platforms inject what differs (`Services`: the config, the store, the limit backend, the breakers, the client address and `waitUntil`); the core only uses `fetch`, Web Crypto and Web Streams.

## Quick start (Node)

Needs Node 22.18 or later (`node:sqlite`) and pnpm.

```sh
pnpm install
pnpm build
cp platforms/nodejs/router.example.json router.json    # then edit: routes, keys, limits, origins
export LLM_ROUTER_SECRET=$(head -c 32 /dev/urandom | base64)
export LLM_ROUTER_ADMIN_TOKEN=$(head -c 24 /dev/urandom | base64)
export DEEPINFRA_API_KEY=... DEEPSEEK_API_KEY=...
node platforms/nodejs/dist/cli.js serve --config router.json --db llm-router.db --port 8787
node platforms/nodejs/dist/cli.js issue-token --config router.json --player alice --tier trial --ttl 86400
```

CLI commands (`node platforms/nodejs/dist/cli.js help`):

- `serve [--config router.json] [--db llm-router.db] [--port 8787] [--host 127.0.0.1]`: run the router. Also from `LLM_ROUTER_CONFIG`, `LLM_ROUTER_DB`, `PORT`, `HOST`. `LLM_ROUTER_TRUST_PROXY=1` takes the client address from `X-Forwarded-For` (only behind a proxy you run).
- `issue-token --player <id> [--tier <tier>] [--ttl <seconds>]`: print a player token.
- `report [--db ...] [--top 10]`: spend today and this month, top players, error rate per route, outcomes.
- `game --id <game id>`: one game's tokens and cost (requests that carried that `x-game-id`).

## Pointing the game at it

The game calls the router as it would any OpenAI-compatible endpoint: base URL `https://<router>/v1`, model `game-default` (or another configured alias), and the player token where the API key goes (`Authorization: Bearer <token>`). Optionally a `x-game-id: <id>` header per game, which `gamesPerDay` counts and `game` reports by.

In web-ai-exploration that is:

```sh
cd web && OPENAI_API_KEY=<player token> pnpm bench --base-url http://127.0.0.1:8787/v1 --model game-default --seats llm,llm,ai --turns 5
```

In the browser, `createOpenAiCompatibleProvider({baseUrl, model: 'game-default', apiKey: token})`, with the page's origin listed in `cors.origins`. The game's backend (or the router's anonymous endpoint, below) hands the page its token.

## Configuration

One JSON document: the Node config file, or the `LLM_ROUTER_CONFIG` var on Workers. Secrets never sit in it: any of `apiKey`, `secrets`, `adminToken`, `userHashSalt` is given as `<field>Env` (an environment variable or Worker secret name) or `<field>File` (a file path, Node only, relative to the config file, `~/` allowed). `secrets` in one variable or file may hold several, comma or newline separated.

```jsonc
{
  "aliases": {                          // the only model names players may ask for
    "game-default": [                   // ordered: the first route is preferred
      {
        "id": "deepinfra",              // unique; defaults to "<provider>:<model>"
        "provider": "deepinfra",        // a label
        "baseUrl": "https://api.deepinfra.com/v1/openai",   // POST <baseUrl>/chat/completions
        "model": "deepseek-ai/DeepSeek-V4.1-Flash-1017",    // the provider's model id
        "apiKeyEnv": "DEEPINFRA_API_KEY",
        "price": {                      // USD per million tokens
          "input": 0.078, "output": 0.235,
          "cachedInput": 0.00235,       // cached prompt tokens; defaults to input
          "windows": [                  // optional, UTC, start inclusive, end exclusive, wraps midnight; first match wins
            {"days": ["mon", "tue", "wed", "thu", "fri"], "start": "01:00", "end": "04:00", "input": 0.3, "output": 1.2}
          ]
        },
        "costFrom": "prices",           // or "provider": use the provider's own usage.cost when it reports one (OpenRouter)
        "userField": "user",            // the field carrying the hashed player id: "user", "user_id" (DeepSeek) or "none"
        "extraBody": {},                // merged into every request to this route (e.g. OpenRouter "provider" preferences)
        "headers": {}                   // extra request headers
      }
    ]
  },
  "auth": {
    "secretsEnv": "LLM_ROUTER_SECRET",  // HMAC secrets, 32+ characters; the first signs, all verify (rotation)
    "adminTokenEnv": "LLM_ROUTER_ADMIN_TOKEN",   // without it /admin/* is off
    "defaultTier": "default",           // tier of tokens that carry none
    "anonymous": {"enabled": true, "tier": "trial", "ttlSeconds": 86400, "perIpPerHour": 10}
  },
  "limits": {                           // per tier; every field optional; a tier not listed is unlimited
    "trial": {"requestsPerMinute": 60, "concurrent": 6, "tokensPerDay": 200000, "costPerDayUsd": 0.1, "gamesPerDay": 2}
  },
  "budget": {"dailyUsd": 5, "monthlyUsd": 100},     // across all players
  "hygiene": {"maxTokens": 1200, "maxPromptChars": 60000, "userHashSaltEnv": "..."},   // salt defaults to the first secret
  "breaker": {"failures": 3, "cooldownMs": 30000},
  "upstream": {"timeoutMs": 60000, "totalTimeoutMs": 180000},
  "cors": {"origins": ["https://your-game.example"]},   // "*" allows any
  "messages": {"daily_games_exhausted": "Free LLM games for today used up."}   // override any error message by code
}
```

Defaults: `defaultTier` "default", `maxTokens` 1200, `maxPromptChars` 60000, breaker 3 failures and 30 s, `timeoutMs` 60 s, `totalTimeoutMs` 180 s, no limits, no budget, no CORS origin. Days and months are UTC.

[platforms/nodejs/router.example.json](platforms/nodejs/router.example.json) is the SPEC's example: DeepInfra, then DeepSeek (with its peak-hour prices), then OpenRouter.

## Behaviour

### Requests

`POST /v1/chat/completions`, streaming and not, with tools, `tool_choice` and `response_format` passed through. Before a call goes out:

- the token must verify (else 401) and `model` must be a configured alias (else 404 `model_not_found`);
- `max_tokens` is capped at `hygiene.maxTokens` and set to it when absent (`max_completion_tokens` is read as `max_tokens`); `n` other than 1 is refused;
- a prompt (`messages` plus `tools` JSON) over `maxPromptChars` gets 413 `prompt_too_large`;
- only `messages, stream, stream_options, temperature, top_p, max_tokens, stop, tools, tool_choice, parallel_tool_calls, response_format, reasoning_effort, seed, presence_penalty, frequency_penalty` pass; anything else (`user`, `metadata`, `logit_bias`...) is dropped;
- the route's model id replaces the alias, the route's `extraBody` is merged in, and the player id goes in the route's `userField` as a salted SHA-256 (32 hex characters), never in clear;
- a streamed request always asks for `stream_options.include_usage`, so the stream ends with a usage chunk.

`GET /v1/models` lists the aliases. `GET /health` answers `{"ok": true}`.

### Errors

Every error is OpenAI-shaped: `{"error": {"message", "type", "code"}}`, the message from `messages` (configurable) so the game can show it. 429s carry `Retry-After` (seconds).

| status | code | when |
| --- | --- | --- |
| 401 | `unauthorized` | no token, a bad signature, an expired token |
| 404 | `model_not_found` | not a configured alias |
| 400 / 413 | `invalid_request`, `prompt_too_large` | hygiene |
| 429 | `rate_limited` | `requestsPerMinute` |
| 429 | `too_many_concurrent` | `concurrent` |
| 429 | `daily_tokens_exhausted` | `tokensPerDay` |
| 429 | `daily_cost_exhausted` | `costPerDayUsd` |
| 429 | `daily_games_exhausted` | `gamesPerDay` (distinct `x-game-id` today) |
| 429 | `global_budget_exhausted` | `budget.dailyUsd` or `budget.monthlyUsd`, for everyone |
| 429 | `anonymous_mint_limited` | too many anonymous tokens from one address |
| 400 / 413 / 422 | `provider_rejected` | the provider refused the request itself (no failover); the provider's message |
| 502 | `upstream_unavailable` | every route failed |

### Failover and breakers

Routes are tried in order. A route fails over on a connection error, a timeout (`timeoutMs` to the response headers, and to the full body when not streaming or to the first chunk when streaming), a 200 with an error body, or any non-2xx status except 400, 413 and 422 (the request's fault: it would fail everywhere). Nothing reaches the player before a route is committed: the whole JSON body when not streaming, the first body chunk when streaming. After that there is no retry: a stream that breaks mid-way ends with an error event `data: {"error": {"code": "upstream_stream_failed", ...}}` and no `[DONE]`.

Each failure counts against the route's breaker; `breaker.failures` in a row open it for `cooldownMs`, during which it is skipped, then one call tries it again (one more failure reopens it at once). When every route of an alias is open they are all tried anyway. An operator can mark a route down or up by hand: `POST /admin/routes/<id>/down?seconds=600`, `POST /admin/routes/<id>/up`.

### Limits and budget

Limits are per player and per tier (the tier comes from the token). Budget caps are held like OpenRouter's: an admitted call holds an estimate of its cost (prompt characters / 4 as prompt tokens, plus `max_tokens`, at the most expensive rates of any route and price window of the alias) until it ends, and a call is refused when the spend so far plus everything held plus its own estimate would pass the cap. When the call ends, the estimate is replaced by its real cost. So however many calls are in flight, spend passes a cap only by how much calls cost beyond their estimates (tested: 40 concurrent calls against a cap stop exactly at what fits). `tokensPerDay` holds the same way. A call that never settles (a crashed request) loses its hold after 15 minutes.

Limit state lives in memory on Node (seeded from the database at start, so a restart does not hand out a fresh day) and in one Durable Object on Workers.

### Accounting

Each call is a row in `requests` (player, tier, alias, route used, game id, stream or not, status returned, outcome, prompt/completion/cached tokens, cost, the provider's own cost when it reports one, latency, failover count, error) and one row per route attempt in `attempts` (route, ok, status, error, latency). Cost comes from the provider's reported `usage` (`prompt_tokens`, `completion_tokens`, cached tokens from `prompt_tokens_details.cached_tokens` or DeepSeek's `prompt_cache_hit_tokens`) and the route's prices at the time the call started; with `costFrom: "provider"`, from the provider's `usage.cost` when present. When no usage comes back (a stream that broke), tokens are estimated from characters and the row says so (`usage_estimated`). Rejected requests (401, 404, 429) are logged, not stored.

`GET /admin/report?top=10` (or `llm-router report`): spend today and this month, the provider-reported spend next to the router's for the calls where both exist, top players today, attempts and error rate per route today, outcomes, live in-flight state and breakers. `GET /admin/games/<id>` (or `llm-router game --id`): one game's totals. `POST /admin/tokens {"playerId", "tier", "ttlSeconds"}` issues a player token. Admin calls need `Authorization: Bearer <adminToken>`.

## Player tokens

A token is `v1.<payload>.<signature>`: base64url JSON `{"sub": playerId, "tier", "exp"}` and an HMAC-SHA256 of `v1.<payload>` with `auth.secrets[0]`. Three ways to get one:

- **the game backend** signs its own with the shared secret (the format above, a few lines in any language), or calls `POST /admin/tokens` with the admin token, after its own login;
- **the CLI**, `llm-router issue-token`, for tests and one-offs;
- **anonymous trial**: `POST /v1/tokens/anonymous {"deviceId": "<8 to 200 characters>"}` returns `{"token", "playerId": "anon:<hash>", "tier", "expiresIn"}` when `auth.anonymous.enabled`, at most `perIpPerHour` per client address. A device id is chosen by the client, so this is weak against someone minting many devices: the per-address limit and the global budget are what bound it.

Issuing is pluggable: `Services.tokens` takes any `TokenVerifier` (`verify(token) -> {id, tier, exp} | null`), so a game's JWTs or sessions can replace the HMAC tokens without touching the rest.

## Deployment

### Node

A single process; `serve --host 0.0.0.0` behind a TLS-terminating proxy (Caddy, nginx), with `LLM_ROUTER_TRUST_PROXY=1` so the anonymous mint limit sees real addresses. Keep the SQLite file on persistent disk (WAL mode; back it up with `sqlite3 llm-router.db .backup`). It stops cleanly on SIGTERM. Node's `fetch` keeps no per-host connection cap, and calls are I/O bound: the integration test serves 300 calls in flight at once in about the time of one. Run one process only: limits and breakers are per process.

### Cloudflare Workers

```sh
cd platforms/cf-worker
npx wrangler d1 create llm-router          # put the database_id in wrangler.toml
pnpm init-db:remote                        # create the tables
npx wrangler secret put ROUTER_SECRET      # and ADMIN_TOKEN, and each provider key the config names
# edit [vars.LLM_ROUTER_CONFIG] in wrangler.toml (the same format as the Node config, secrets as *Env)
pnpm deploy:production
```

Local: `pnpm dev` (wrangler dev on port 8788, local D1), with secrets in `.dev.vars`. Limits and the budget live in one Durable Object (`LimitsObject`, named "global"), which every request calls twice (admit, settle): one object handles on the order of a thousand of those a second, far above the expected load. Circuit breakers are per isolate on Workers, so each isolate learns a route is down by itself (a few extra failed attempts after an outage starts); failover itself works the same. `*File` secrets are not available on Workers.

## Security notes

- **Keys.** Provider keys are read from the environment, files or Worker secrets, sent only to their own route's `baseUrl`, never logged (the request log line has player, alias, route, status, tokens, cost, latency) and never returned; provider error bodies reach players only for 400/413/422, as the provider's `error.message`. Do not put keys in the config file itself; `*Env` and `*File` exist for that. Keep the config and secret files out of git (`.gitignore` covers `.env`, `.dev.vars`, `*.db`).
- **Tokens.** The HMAC secret is what everything rests on: 32 characters at least (use 32 random bytes), rotate by putting the new secret first and keeping the old one until its tokens expire. Tokens are bearer tokens: short TTLs for anonymous ones, and a revocation is a secret rotation (or a verifier that checks a list). Player ids reach providers only hashed with a salt.
- **Admin.** `/admin/*` is off without `adminToken`; use a long random one, distinct from the HMAC secret, and keep it off the browser.
- **CORS.** Only `cors.origins` get CORS headers; `*` would let any site's page spend your budget with a stolen token, so list the game's origins. CORS is not access control (non-browser clients ignore it): tokens, limits and the budget are.
- **Abuse.** The global budget is the last line: set it. Anonymous tokens are only as strong as `perIpPerHour` and the trial tier's limits.

## Design choices

- **Hono on a platform-agnostic core**, per template-agnositic-server: the same app runs under `@hono/node-server` and as a Worker; tests drive it with `app.request`.
- **remote-sql for storage**, so the same `Store` runs on D1 and SQLite. On Node it is `node:sqlite` (built in, no native module to install or rebuild) rather than the template's libsql, through the 60-line `remote-sql-node-sqlite` adapter.
- **Limit state behind an async `LimitsBackend`**: isolates share no memory, so on Workers it must be one Durable Object; the logic (`Limits`) is the same synchronous class in both, which keeps it testable with a fake clock.
- **Estimates held against caps** (OpenRouter's approach), so concurrency cannot blow through a budget.
- **Time-of-day price windows** because DeepSeek's own API (and some OpenRouter endpoints) charge double at peak hours: a fixed price would be 2x off half the day. **`costFrom: "provider"`** because an unpinned OpenRouter route lands on endpoints whose prices differ by 10x; pin the endpoint (`extraBody.provider`) for prices you know, or take OpenRouter's figure.
- **Small dependency set**: hono, @hono/node-server, remote-sql (+ d1 adapter); `node:util` parseArgs for the CLI; vitest, typescript and wrangler for development.

## Tests

```sh
pnpm test                 # all: core unit + integration (Node), Workers tests (workerd via @cloudflare/vitest-plugin)
pnpm typecheck
```

- `packages/server/test/unit.test.ts`: cost and price windows, tokens, config and secrets, hygiene, breakers, every limit, the budget with in-flight holds, day and month rollover.
- `packages/server/test/integration.test.ts`: the app against a fake OpenAI-compatible provider over HTTP: failover on 5xx, 429, timeout, connection error and error bodies, no failover on 400, breakers, mark down/up, streaming with usage, failover before a stream's first byte, a stream breaking mid-way (no retry, error event), the documented 429s over HTTP, the budget under 40 concurrent calls, anonymous tokens, CORS, admin report, 300 calls in flight.
- `platforms/cf-worker/test/worker.test.ts`: the Worker in workerd with D1 and the Durable Object: failover with Worker secrets, limits across requests, D1 accounting, anonymous tokens.
- `packages/server/test/smoke.test.ts`, opt-in, real provider: `LLM_ROUTER_SMOKE=1 OPENROUTER_API_KEY=$(cat ~/.config/openrouter/key) pnpm --filter llm-router-app exec vitest run test/smoke.test.ts`. A plain and a streamed call to OpenRouter through a dead first route, cost checked against OpenRouter's `usage.cost`. Costs well under a cent.

### Acceptance run (2026-11-27)

A web-ai-exploration probe game (`pnpm bench --base-url http://127.0.0.1:8787/v1 --model game-default --seats llm,llm,ai --turns 5`, player token as `OPENAI_API_KEY`) through the Node router, `game-default` = a dead first route (a "DeepInfra" on a closed port: every call failed over until its breaker opened, 4 failed attempts) then OpenRouter `deepseek/deepseek-v4.1-flash-1017` pinned to its Cloudflare endpoint at the listed prices ($0.075 / $0.30 / $0.003 cached per M). The game played to the end: 10 calls, all ok, 21,580 tokens, 4.2 s average. The router's cost, $0.002149383, equals the sum of OpenRouter's reported `usage.cost` for the same calls; OpenRouter's credit usage rose by $0.002158 over the run (0.4% apart, on a key shared with other work).

Then `gamesPerDay`, with the game sending its id (`pnpm bench ... --turns 3 --game-id-header on`) on a `trial` token limited to 1 game a day: the first game played its 6 calls under one `x-game-id` (`llm-router game --id` reported $0.000889413, and OpenRouter's credit usage rose by exactly $0.000889413), and the second game's first call got 429 `daily_games_exhausted`, "Free LLM games for today used up."
