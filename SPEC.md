# llm-router: spec (2026-11-27)

A small server that sits between a game's players and hosted LLM APIs, so the game can offer LLM play paid by its developer (a free trial, a premium tier) without shipping an API key to clients, and without one player or a provider outage breaking it for everyone.

The first client is the conquest game of `~/dev/github/wighawag/web-ai-exploration` (its LLM empires call any OpenAI-compatible endpoint: `web/src/lib/llm/providers/openai-compatible.ts`). Its measured load and prices are in that repo's `docs/hosted-pricing.md`: a 30-turn game against 3 LLM empires is 90 calls of about 3,300 prompt and 900 output tokens with `deepseek-v4.1-flash:1017` (about 4 cents a game at DeepInfra), each turn 3 calls in parallel of about 5 s.

## What it is

An **OpenAI-compatible endpoint** (`POST /v1/chat/completions`, `GET /v1/models`, streaming and non-streaming, tools and `response_format` passed through) that the game points its base URL at instead of a provider. The game authenticates as a player, not with a provider key.

## Requirements

1. **Provider keys stay on the server.** Configured from environment or a secrets file, never logged, never returned.
2. **Players authenticate.** A player token (to start: a signed token the game backend or the router itself issues, for example an HMAC over `playerId|expiry`; an anonymous-device mode for a free trial; keep the issuing pluggable). Requests without a valid token get 401.
3. **Model aliases, not provider models.** The game asks for `game-default` (or a few named aliases); configuration maps each alias to an ordered list of provider routes (`provider, base URL, provider model id, price in/out per M tokens`). Example: `game-default` = DeepInfra `deepseek-ai/DeepSeek-V4.1-Flash-1017`, then DeepSeek `deepseek-flash`, then OpenRouter `deepseek/deepseek-v4.1-flash-1017`.
4. **Failover.** On a provider error (5xx, 429, timeout, connection error) before any byte was streamed, try the next route. Do not retry a request that already streamed output. Per-route circuit breaker (skip a route for a while after repeated failures).
5. **Limits per player** (configurable): requests per minute, concurrent requests, tokens or cost per day, games per day if the client sends a game id header. Over a limit: 429 with a JSON error the game can show ("free LLM games for today used up").
6. **Global budget.** A daily and monthly spend cap across all players; past it, everyone gets the over-limit error until it resets. Cost is computed from the provider's reported `usage` (prompt, completion, cached prompt) and the route's prices.
7. **Request hygiene.** Cap `max_tokens` (the game needs at most about 1,200), cap prompt size, allow only the configured aliases, strip fields the providers do not need. Pass the player id to providers that take one (DeepSeek `user_id`, OpenAI-style `user`) for their abuse handling, hashed.
8. **Accounting.** Per request: player, alias, route used, tokens, cost, latency, failover count, status. Persisted (SQLite to start), with a small admin endpoint or CLI: spend today and this month, top players, error rate per route.
9. **CORS** for the game's origins (configurable), since the game calls from the browser.
10. **Concurrency.** Handle at least a few hundred concurrent in-flight requests on one small instance (calls are I/O bound; about 0.3 in flight per active player). Provider limits: DeepSeek allows 2,500 concurrent requests per account (`api-docs.deepseek.com/quick_start/rate_limit`), raised on request at no cost.

## Non-goals (for now)

Billing players, payment, an admin UI, caching responses, running models itself.

## Technical choices (the implementer decides, and records why)

- TypeScript on Node, small dependency set. Deployable as a single process (a container or a plain Node host); a Cloudflare Workers variant is a later option, so keep the provider-call and accounting layers free of Node-only APIs where cheap.
- Tests: unit tests for routing, failover, limits and cost; an integration test against a fake OpenAI-compatible upstream (including streaming and a mid-stream failure).
- A real-provider smoke test, opt-in, that reads keys from environment (`~/.config/openrouter/key` exists on telemaque for OpenRouter).

## Acceptance

- The conquest game plays a full probe game through the router (`pnpm bench --base-url http://localhost:<port>/v1 --model game-default` in web-ai-exploration, with a player token), with failover exercised by marking the first route down.
- Limits and the global budget return the documented 429s, covered by tests.
- The accounting reports a game's cost within 5% of the providers' own usage figures.
- README: setup, configuration file format, how the game points at it, deployment notes, and the security notes (keys, tokens, CORS).

License: AGPL-3.0-only.
