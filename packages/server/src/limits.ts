import type {Config, PlayerLimits} from './config.js';

/** UTC day and month keys: limits and budgets reset at 00:00 UTC */
export function dayKey(ms: number): string {
	return new Date(ms).toISOString().slice(0, 10);
}
export function monthKey(ms: number): string {
	return new Date(ms).toISOString().slice(0, 7);
}

export type UsageSnapshot = {
	day: string;
	month: string;
	dayCostUsd: number;
	monthCostUsd: number;
	players: Array<{player: string; tokens: number; costUsd: number; games: string[]}>;
};

export type LimitCode =
	| 'rate_limited'
	| 'too_many_concurrent'
	| 'daily_tokens_exhausted'
	| 'daily_cost_exhausted'
	| 'daily_games_exhausted'
	| 'global_budget_exhausted';

export type Denial = {code: LimitCode; retryAfterSeconds: number};

export type Amount = {tokens: number; costUsd: number};

export type AdmitRequest = {
	playerId: string;
	tier: string;
	gameId?: string;
	/** what the call may cost at most, held against the caps while it runs */
	estimate: Amount;
};

export type Admission = {ok: true; ticket: string} | {ok: false; denial: Denial};

export type LimitTotals = {
	day: string;
	month: string;
	dayCostUsd: number;
	monthCostUsd: number;
	heldCostUsd: number;
	inFlight: number;
};

/**
 * Where limit state lives. On Node it is this process's memory
 * (`LocalLimits`); on Workers, isolates do not share memory, so it is one
 * Durable Object hosting the same `Limits` class.
 */
export interface LimitsBackend {
	admit(request: AdmitRequest): Promise<Admission>;
	/** the call is over: free its slot and replace its held estimate by what it really cost */
	settle(ticket: string, actual: Amount): Promise<void>;
	totals(): Promise<LimitTotals>;
	/** count one anonymous token mint for `key` (a client IP); false when it is over `perHour` */
	mint(key: string, perHour: number): Promise<boolean>;
}

/** a cap is reached when spent, or when what is spent, held and asked for would pass it */
function over(spent: number, held: number, asked: number, cap: number): boolean {
	return spent >= cap || spent + held + asked > cap;
}

type Held = {playerId: string; day: string; month: string; tokens: number; costUsd: number; expires: number};

type PlayerDay = {tokens: number; costUsd: number; heldTokens: number; heldCostUsd: number; games: Set<string>};

/**
 * Limit and budget state, synchronous and runtime-free.
 *
 * Budget caps work like OpenRouter's: an admitted call holds its estimated
 * cost (estimated prompt tokens plus `max_tokens` at the alias's highest
 * prices) until it settles, and a call is refused when committed spend plus
 * everything held plus its own estimate would pass the cap. Spend can then
 * pass a cap only by how much calls cost beyond their estimates, however many
 * run at once.
 */
export class Limits {
	private day: string;
	private month: string;
	private dayCost = 0;
	private monthCost = 0;
	private heldDayCost = 0;
	private heldMonthCost = 0;
	private players = new Map<string, PlayerDay>();
	private recent = new Map<string, number[]>();
	private inFlight = new Map<string, number>();
	private tickets = new Map<string, Held>();
	private nextTicket = 1;
	private mints = new Map<string, number[]>();
	private lastSweep = 0;

	constructor(
		private readonly config: Pick<Config, 'limits' | 'budget'>,
		private readonly now: () => number = Date.now,
		/** a ticket never settled (a crashed request) is dropped after this */
		private readonly ticketTtlMs = 15 * 60_000,
	) {
		const t = now();
		this.day = dayKey(t);
		this.month = monthKey(t);
	}

	/** start from persisted usage, so a restart does not hand out a fresh day */
	seed(seed: UsageSnapshot): void {
		this.roll();
		if (seed.month === this.month) this.monthCost += seed.monthCostUsd;
		if (seed.day !== this.day) return;
		this.dayCost += seed.dayCostUsd;
		for (const s of seed.players) {
			const p = this.player(s.player);
			p.tokens += s.tokens;
			p.costUsd += s.costUsd;
			for (const g of s.games) p.games.add(g);
		}
	}

	private roll(): void {
		const t = this.now();
		const day = dayKey(t);
		if (day !== this.day) {
			this.day = day;
			this.dayCost = 0;
			this.heldDayCost = 0;
			// keep only what is held by calls still running
			const players = new Map<string, PlayerDay>();
			for (const h of this.tickets.values()) {
				if (h.day === this.day) continue;
				h.day = day;
				this.heldDayCost += h.costUsd;
				const p = players.get(h.playerId) ?? {tokens: 0, costUsd: 0, heldTokens: 0, heldCostUsd: 0, games: new Set<string>()};
				p.heldTokens += h.tokens;
				p.heldCostUsd += h.costUsd;
				players.set(h.playerId, p);
			}
			this.players = players;
		}
		const month = monthKey(t);
		if (month !== this.month) {
			this.month = month;
			this.monthCost = 0;
			this.heldMonthCost = 0;
			for (const h of this.tickets.values()) {
				h.month = month;
				this.heldMonthCost += h.costUsd;
			}
		}
	}

	private secondsToMidnight(): number {
		const t = this.now();
		const next = new Date(t);
		next.setUTCHours(24, 0, 0, 0);
		return Math.ceil((next.getTime() - t) / 1000);
	}

	private secondsToMonthEnd(): number {
		const t = this.now();
		const d = new Date(t);
		return Math.ceil((Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - t) / 1000);
	}

	private player(id: string): PlayerDay {
		let p = this.players.get(id);
		if (!p) {
			p = {tokens: 0, costUsd: 0, heldTokens: 0, heldCostUsd: 0, games: new Set()};
			this.players.set(id, p);
		}
		return p;
	}

	limitsFor(tier: string): PlayerLimits {
		return this.config.limits[tier] ?? {};
	}

	/**
	 * Checks every limit and, when all pass, takes a concurrency slot, counts
	 * the request in the per-minute window, registers the game id and holds
	 * the estimate. The caller must `settle(ticket)` once the call is over.
	 */
	admit({playerId, tier, gameId, estimate}: AdmitRequest): Admission {
		this.roll();
		const t = this.now();
		if (t - this.lastSweep > 10_000) {
			this.lastSweep = t;
			this.sweep();
		}
		const deny = (code: LimitCode, retryAfterSeconds: number): Admission => ({ok: false, denial: {code, retryAfterSeconds}});
		const {dailyUsd, monthlyUsd} = this.config.budget;
		if (dailyUsd !== undefined && over(this.dayCost, this.heldDayCost, estimate.costUsd, dailyUsd))
			return deny('global_budget_exhausted', this.dayCost >= dailyUsd ? this.secondsToMidnight() : 60);
		if (monthlyUsd !== undefined && over(this.monthCost, this.heldMonthCost, estimate.costUsd, monthlyUsd))
			return deny('global_budget_exhausted', this.monthCost >= monthlyUsd ? this.secondsToMonthEnd() : 60);

		const limits = this.limitsFor(tier);
		const p = this.player(playerId);
		if (limits.tokensPerDay !== undefined && over(p.tokens, p.heldTokens, estimate.tokens, limits.tokensPerDay))
			return deny('daily_tokens_exhausted', p.tokens >= limits.tokensPerDay ? this.secondsToMidnight() : 60);
		if (limits.costPerDayUsd !== undefined && over(p.costUsd, p.heldCostUsd, estimate.costUsd, limits.costPerDayUsd))
			return deny('daily_cost_exhausted', p.costUsd >= limits.costPerDayUsd ? this.secondsToMidnight() : 60);
		if (gameId && limits.gamesPerDay !== undefined && !p.games.has(gameId) && p.games.size >= limits.gamesPerDay)
			return deny('daily_games_exhausted', this.secondsToMidnight());

		const inFlight = this.inFlight.get(playerId) ?? 0;
		if (limits.concurrent !== undefined && inFlight >= limits.concurrent) return deny('too_many_concurrent', 1);

		if (limits.requestsPerMinute !== undefined) {
			const window = (this.recent.get(playerId) ?? []).filter((at) => at > t - 60_000);
			this.recent.set(playerId, window);
			if (window.length >= limits.requestsPerMinute)
				return deny('rate_limited', Math.max(1, Math.ceil((window[0]! + 60_000 - t) / 1000)));
			window.push(t);
		}

		this.inFlight.set(playerId, inFlight + 1);
		if (gameId) p.games.add(gameId);
		p.heldTokens += estimate.tokens;
		p.heldCostUsd += estimate.costUsd;
		this.heldDayCost += estimate.costUsd;
		this.heldMonthCost += estimate.costUsd;
		const ticket = String(this.nextTicket++);
		this.tickets.set(ticket, {
			playerId,
			day: this.day,
			month: this.month,
			tokens: estimate.tokens,
			costUsd: estimate.costUsd,
			expires: t + this.ticketTtlMs,
		});
		return {ok: true, ticket};
	}

	private unhold(ticket: string): Held | undefined {
		const h = this.tickets.get(ticket);
		if (!h) return undefined;
		this.tickets.delete(ticket);
		const n = (this.inFlight.get(h.playerId) ?? 1) - 1;
		if (n <= 0) this.inFlight.delete(h.playerId);
		else this.inFlight.set(h.playerId, n);
		if (h.day === this.day) {
			const p = this.player(h.playerId);
			p.heldTokens -= h.tokens;
			p.heldCostUsd -= h.costUsd;
			this.heldDayCost -= h.costUsd;
		}
		if (h.month === this.month) this.heldMonthCost -= h.costUsd;
		return h;
	}

	settle(ticket: string, actual: Amount): void {
		this.roll();
		const h = this.unhold(ticket);
		if (!h) return;
		const p = this.player(h.playerId);
		p.tokens += actual.tokens;
		p.costUsd += actual.costUsd;
		this.dayCost += actual.costUsd;
		this.monthCost += actual.costUsd;
	}

	private expireTickets(): void {
		const t = this.now();
		for (const [ticket, h] of this.tickets) if (h.expires <= t) this.unhold(ticket);
	}

	mint(key: string, perHour: number): boolean {
		const t = this.now();
		const window = (this.mints.get(key) ?? []).filter((at) => at > t - 3_600_000);
		this.mints.set(key, window);
		if (window.length >= perHour) return false;
		window.push(t);
		return true;
	}

	/** drop idle windows and dead tickets (call now and then) */
	sweep(): void {
		this.expireTickets();
		const t = this.now();
		for (const [id, window] of this.recent) if (!window.some((at) => at > t - 60_000)) this.recent.delete(id);
		for (const [id, window] of this.mints) if (!window.some((at) => at > t - 3_600_000)) this.mints.delete(id);
	}

	totals(): LimitTotals {
		this.roll();
		let inFlight = 0;
		for (const n of this.inFlight.values()) inFlight += n;
		return {
			day: this.day,
			month: this.month,
			dayCostUsd: this.dayCost,
			monthCostUsd: this.monthCost,
			heldCostUsd: this.heldDayCost,
			inFlight,
		};
	}
}

/** limit state in this process's memory: right for a single Node process */
export class LocalLimits implements LimitsBackend {
	constructor(readonly limits: Limits) {}
	async admit(request: AdmitRequest): Promise<Admission> {
		return this.limits.admit(request);
	}
	async settle(ticket: string, actual: Amount): Promise<void> {
		this.limits.settle(ticket, actual);
	}
	async totals(): Promise<LimitTotals> {
		return this.limits.totals();
	}
	async mint(key: string, perHour: number): Promise<boolean> {
		return this.limits.mint(key, perHour);
	}
}
