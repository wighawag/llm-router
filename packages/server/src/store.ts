import type {RemoteSQL} from 'remote-sql';
import schema from './schema/ts/db.sql.js';
import {dayKey, monthKey, type UsageSnapshot} from './limits.js';

export type Attempt = {
	route: string;
	ok: boolean;
	/** upstream HTTP status, when there was a response */
	status?: number;
	error?: string;
	latencyMs: number;
};

export type Outcome = 'ok' | 'upstream_error' | 'client_error' | 'limited' | 'stream_failed' | 'client_aborted';

export type RequestRecord = {
	id: string;
	ts: number;
	player: string;
	tier: string;
	alias: string;
	route?: string;
	gameId?: string;
	stream: boolean;
	/** status returned to the player */
	status: number;
	outcome: Outcome;
	promptTokens: number;
	completionTokens: number;
	cachedTokens: number;
	costUsd: number;
	providerCostUsd?: number;
	/** no usage came back (a stream that broke): tokens estimated from characters */
	usageEstimated: boolean;
	latencyMs: number;
	failovers: number;
	error?: string;
	attempts: Attempt[];
};

export type Report = {
	day: string;
	month: string;
	spend: {
		todayUsd: number;
		monthUsd: number;
		/** where the provider reports its own cost (OpenRouter), the same requests' sum, to check accounting against */
		todayProviderUsd: number;
		todayProviderComparableUsd: number;
	};
	requestsToday: number;
	topPlayers: Array<{player: string; requests: number; tokens: number; costUsd: number; games: number}>;
	routes: Array<{route: string; attempts: number; failures: number; errorRate: number; avgLatencyMs: number}>;
	outcomes: Array<{outcome: string; count: number}>;
};

export type GameCost = {
	gameId: string;
	requests: number;
	promptTokens: number;
	completionTokens: number;
	cachedTokens: number;
	costUsd: number;
	providerCostUsd: number | null;
	failovers: number;
};

/** Accounting over any RemoteSQL (D1 on Workers, SQLite on Node). */
export class Store {
	constructor(private readonly db: RemoteSQL) {}

	/** create the tables (idempotent) */
	async setup(): Promise<void> {
		const statements = schema
			.split(';')
			.map((s) => s.trim())
			.filter(Boolean)
			.map((s) => this.db.prepare(s));
		await this.db.batch(statements);
	}

	async record(r: RequestRecord): Promise<void> {
		const day = dayKey(r.ts);
		const statements = [
			this.db
				.prepare(
					`INSERT INTO requests (id, ts, day, month, player, tier, alias, route, game_id, stream, status, outcome, prompt_tokens, completion_tokens, cached_tokens, cost_usd, provider_cost_usd, usage_estimated, latency_ms, failovers, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.bind(
					r.id,
					r.ts,
					day,
					monthKey(r.ts),
					r.player,
					r.tier,
					r.alias,
					r.route ?? null,
					r.gameId ?? null,
					r.stream ? 1 : 0,
					r.status,
					r.outcome,
					r.promptTokens,
					r.completionTokens,
					r.cachedTokens,
					r.costUsd,
					r.providerCostUsd ?? null,
					r.usageEstimated ? 1 : 0,
					r.latencyMs,
					r.failovers,
					r.error ?? null,
				),
			...r.attempts.map((a) =>
				this.db
					.prepare(`INSERT INTO attempts (request_id, ts, day, route, ok, status, error, latency_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
					.bind(r.id, r.ts, day, a.route, a.ok ? 1 : 0, a.status ?? null, a.error ?? null, a.latencyMs),
			),
		];
		await this.db.batch(statements);
	}

	/** today's and this month's usage, to seed limit state after a restart */
	async usageSnapshot(now: number): Promise<UsageSnapshot> {
		const day = dayKey(now);
		const month = monthKey(now);
		const [players, games, totals] = await this.db.batch([
			this.db
				.prepare(
					`SELECT player, SUM(prompt_tokens + completion_tokens) AS tokens, SUM(cost_usd) AS cost FROM requests WHERE day = ? GROUP BY player`,
				)
				.bind(day),
			this.db.prepare(`SELECT DISTINCT player, game_id FROM requests WHERE day = ? AND game_id IS NOT NULL`).bind(day),
			this.db
				.prepare(`SELECT SUM(CASE WHEN day = ? THEN cost_usd ELSE 0 END) AS day_cost, SUM(cost_usd) AS month_cost FROM requests WHERE month = ?`)
				.bind(day, month),
		]);
		const byPlayer = new Map<string, {player: string; tokens: number; costUsd: number; games: string[]}>();
		for (const row of players!.results as Array<{player: string; tokens: number; cost: number}>)
			byPlayer.set(row.player, {player: row.player, tokens: Number(row.tokens) || 0, costUsd: Number(row.cost) || 0, games: []});
		for (const row of games!.results as Array<{player: string; game_id: string}>) {
			const p = byPlayer.get(row.player) ?? {player: row.player, tokens: 0, costUsd: 0, games: []};
			p.games.push(row.game_id);
			byPlayer.set(row.player, p);
		}
		const t = (totals!.results[0] ?? {}) as {day_cost?: number; month_cost?: number};
		return {day, month, dayCostUsd: Number(t.day_cost) || 0, monthCostUsd: Number(t.month_cost) || 0, players: [...byPlayer.values()]};
	}

	async report(now: number, top = 10): Promise<Report> {
		const day = dayKey(now);
		const month = monthKey(now);
		const [spend, players, routes, outcomes] = await this.db.batch([
			this.db
				.prepare(
					`SELECT SUM(CASE WHEN day = ? THEN cost_usd ELSE 0 END) AS today, SUM(cost_usd) AS month,
					SUM(CASE WHEN day = ? THEN 1 ELSE 0 END) AS requests_today,
					SUM(CASE WHEN day = ? AND provider_cost_usd IS NOT NULL THEN provider_cost_usd ELSE 0 END) AS today_provider,
					SUM(CASE WHEN day = ? AND provider_cost_usd IS NOT NULL THEN cost_usd ELSE 0 END) AS today_comparable
					FROM requests WHERE month = ?`,
				)
				.bind(day, day, day, day, month),
			this.db
				.prepare(
					`SELECT player, COUNT(*) AS requests, SUM(prompt_tokens + completion_tokens) AS tokens, SUM(cost_usd) AS cost, COUNT(DISTINCT game_id) AS games
					FROM requests WHERE day = ? GROUP BY player ORDER BY cost DESC LIMIT ?`,
				)
				.bind(day, top),
			this.db
				.prepare(
					`SELECT route, COUNT(*) AS attempts, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS failures, AVG(latency_ms) AS latency
					FROM attempts WHERE day = ? GROUP BY route ORDER BY route`,
				)
				.bind(day),
			this.db.prepare(`SELECT outcome, COUNT(*) AS count FROM requests WHERE day = ? GROUP BY outcome ORDER BY count DESC`).bind(day),
		]);
		const s = (spend!.results[0] ?? {}) as Record<string, number | null>;
		return {
			day,
			month,
			spend: {
				todayUsd: Number(s.today) || 0,
				monthUsd: Number(s.month) || 0,
				todayProviderUsd: Number(s.today_provider) || 0,
				todayProviderComparableUsd: Number(s.today_comparable) || 0,
			},
			requestsToday: Number(s.requests_today) || 0,
			topPlayers: (players!.results as Array<Record<string, unknown>>).map((row) => ({
				player: String(row.player),
				requests: Number(row.requests),
				tokens: Number(row.tokens) || 0,
				costUsd: Number(row.cost) || 0,
				games: Number(row.games) || 0,
			})),
			routes: (routes!.results as Array<Record<string, unknown>>).map((row) => ({
				route: String(row.route),
				attempts: Number(row.attempts),
				failures: Number(row.failures) || 0,
				errorRate: Number(row.attempts) ? (Number(row.failures) || 0) / Number(row.attempts) : 0,
				avgLatencyMs: Math.round(Number(row.latency) || 0),
			})),
			outcomes: (outcomes!.results as Array<Record<string, unknown>>).map((row) => ({outcome: String(row.outcome), count: Number(row.count)})),
		};
	}

	/** one game's cost (requests sharing an `x-game-id`) */
	async gameCost(gameId: string): Promise<GameCost> {
		const [result] = await this.db.batch([
			this.db
				.prepare(
					`SELECT COUNT(*) AS requests, SUM(prompt_tokens) AS prompt, SUM(completion_tokens) AS completion, SUM(cached_tokens) AS cached,
					SUM(cost_usd) AS cost, SUM(provider_cost_usd) AS provider_cost, SUM(failovers) AS failovers FROM requests WHERE game_id = ?`,
				)
				.bind(gameId),
		]);
		const r = (result!.results[0] ?? {}) as Record<string, number | null>;
		return {
			gameId,
			requests: Number(r.requests) || 0,
			promptTokens: Number(r.prompt) || 0,
			completionTokens: Number(r.completion) || 0,
			cachedTokens: Number(r.cached) || 0,
			costUsd: Number(r.cost) || 0,
			providerCostUsd: r.provider_cost === null || r.provider_cost === undefined ? null : Number(r.provider_cost),
			failovers: Number(r.failovers) || 0,
		};
	}
}
