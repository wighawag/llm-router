/**
 * The router's configuration, already resolved: secrets are plain strings
 * here. Reading them from the environment or from files is `load-config.ts`'s
 * job (Node-only), so this module and everything the app imports stay free of
 * Node APIs and can run on Workers later.
 */

/** USD per million tokens */
export type Rates = {
	input: number;
	output: number;
	/** prompt tokens served from the provider's cache; defaults to `input` */
	cachedInput?: number;
};

export const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/**
 * Different rates for part of the day (DeepSeek's peak hours, some OpenRouter
 * endpoints): UTC, `start` inclusive, `end` exclusive, wrapping midnight when
 * `end` <= `start`; on `days` only, when given. The first window that matches
 * the time a call started wins; outside every window the base rates apply.
 */
export type PriceWindow = Rates & {days?: Weekday[]; start: string; end: string};

export type Price = Rates & {windows?: PriceWindow[]};

export type Route = {
	/** unique across the config; defaults to `<provider>:<model>` */
	id: string;
	provider: string;
	baseUrl: string;
	/** the provider's model id */
	model: string;
	apiKey?: string;
	price: Price;
	/**
	 * `prices` (default): cost from the reported tokens and `price`.
	 * `provider`: the provider's own figure when it reports one (OpenRouter's
	 * `usage.cost`, which follows whichever endpoint it picked), else `prices`.
	 */
	costFrom: 'prices' | 'provider';
	/**
	 * the body field that carries the hashed player id for the provider's abuse
	 * handling: OpenAI-style `user` (the default), DeepSeek's `user_id`, or none
	 */
	userField: 'user' | 'user_id' | 'none';
	/** extra JSON merged into every request body sent to this route (e.g. OpenRouter `provider` preferences) */
	extraBody?: Record<string, unknown>;
	/** extra headers sent to this route */
	headers?: Record<string, string>;
};

export type PlayerLimits = {
	requestsPerMinute?: number;
	concurrent?: number;
	tokensPerDay?: number;
	costPerDayUsd?: number;
	/** distinct `x-game-id` values per day */
	gamesPerDay?: number;
};

export type Config = {
	/** alias -> ordered routes, first is preferred */
	aliases: Record<string, Route[]>;
	auth: {
		/** HMAC secrets: the first signs new tokens, all verify (rotation) */
		secrets: string[];
		/** tier given to tokens that carry none */
		defaultTier: string;
		anonymous?: {
			enabled: boolean;
			tier: string;
			ttlSeconds: number;
			/** anonymous tokens minted per client IP per hour */
			perIpPerHour: number;
		};
		/** bearer for /admin/*; admin endpoints are off without it */
		adminToken?: string;
	};
	/** tier -> limits; a tier missing here gets no per-player limit */
	limits: Record<string, PlayerLimits>;
	budget: {dailyUsd?: number; monthlyUsd?: number};
	hygiene: {
		maxTokens: number;
		/** characters of `messages` + `tools` JSON */
		maxPromptChars: number;
		/** salt for the hashed player id sent to providers */
		userHashSalt: string;
	};
	breaker: {failures: number; cooldownMs: number};
	upstream: {
		/** to response headers (and first chunk when streaming, or full body when not): past it, fail over */
		timeoutMs: number;
		/** hard cap on a whole call, streaming included */
		totalTimeoutMs: number;
	};
	cors: {origins: string[]};
	/** error messages shown to players, by error code */
	messages: Record<string, string>;
};

export const DEFAULT_MESSAGES: Record<string, string> = {
	unauthorized: 'Missing or invalid player token.',
	rate_limited: 'Too many requests, slow down a little.',
	too_many_concurrent: 'Too many requests at once.',
	daily_tokens_exhausted: 'Free LLM games for today used up.',
	daily_cost_exhausted: 'Free LLM games for today used up.',
	daily_games_exhausted: 'Free LLM games for today used up.',
	global_budget_exhausted: 'LLM play is unavailable for now, the shared budget is used up. Try again later.',
	upstream_unavailable: 'The LLM providers are unavailable right now.',
	anonymous_mint_limited: 'Too many trial tokens from this address, try again later.',
};

export class ConfigError extends Error {}

type Raw = Record<string, unknown>;

function obj(value: unknown, where: string): Raw {
	if (value === undefined) return {};
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ConfigError(`${where}: expected an object`);
	return value as Raw;
}

function num(value: unknown, where: string, fallback?: number): number {
	if (value === undefined && fallback !== undefined) return fallback;
	if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new ConfigError(`${where}: expected a non-negative number`);
	return value;
}

function optNum(value: unknown, where: string): number | undefined {
	return value === undefined ? undefined : num(value, where);
}

function str(value: unknown, where: string, fallback?: string): string {
	if (value === undefined && fallback !== undefined) return fallback;
	if (typeof value !== 'string' || !value) throw new ConfigError(`${where}: expected a non-empty string`);
	return value;
}

function parseRates(raw: Raw, where: string): Rates {
	return {
		input: num(raw.input, `${where}.input`),
		output: num(raw.output, `${where}.output`),
		cachedInput: optNum(raw.cachedInput, `${where}.cachedInput`),
	};
}

function parseTime(value: unknown, where: string): string {
	if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) throw new ConfigError(`${where}: expected HH:MM (UTC)`);
	return value;
}

function parsePrice(raw: Raw, where: string): Price {
	const price: Price = parseRates(raw, where);
	if (raw.windows !== undefined) {
		if (!Array.isArray(raw.windows)) throw new ConfigError(`${where}.windows: expected an array`);
		price.windows = raw.windows.map((w, i) => {
			const at = `${where}.windows[${i}]`;
			const window = obj(w, at);
			const days = window.days;
			if (days !== undefined && (!Array.isArray(days) || days.some((d) => !WEEKDAYS.includes(d as Weekday))))
				throw new ConfigError(`${at}.days: expected some of ${WEEKDAYS.join(', ')}`);
			return {
				...parseRates(window, at),
				start: parseTime(window.start, `${at}.start`),
				end: parseTime(window.end, `${at}.end`),
				...(days ? {days: days as Weekday[]} : {}),
			};
		});
	}
	return price;
}

function parseCostFrom(value: unknown, where: string): Route['costFrom'] {
	if (value === undefined) return 'prices';
	if (value !== 'prices' && value !== 'provider') throw new ConfigError(`${where}: prices or provider`);
	return value;
}

/**
 * Validates a config whose secrets are already resolved (`apiKey`, `secrets`,
 * `adminToken` as strings). Throws `ConfigError` naming the bad field.
 */
export function parseConfig(input: unknown): Config {
	const raw = obj(input, 'config');
	const aliasesRaw = obj(raw.aliases, 'aliases');
	const aliases: Record<string, Route[]> = {};
	for (const [alias, routesRaw] of Object.entries(aliasesRaw)) {
		if (!Array.isArray(routesRaw) || routesRaw.length === 0) throw new ConfigError(`aliases.${alias}: expected a non-empty array of routes`);
		aliases[alias] = routesRaw.map((routeRaw, index) => {
			const where = `aliases.${alias}[${index}]`;
			const r = obj(routeRaw, where);
			const provider = str(r.provider, `${where}.provider`);
			const model = str(r.model, `${where}.model`);
			const id = str(r.id, `${where}.id`, `${provider}:${model}`);
			const price = obj(r.price, `${where}.price`);
			const userField = str(r.userField, `${where}.userField`, 'user');
			if (!['user', 'user_id', 'none'].includes(userField)) throw new ConfigError(`${where}.userField: user, user_id or none`);
			const route: Route = {
				id,
				provider,
				baseUrl: str(r.baseUrl, `${where}.baseUrl`).replace(/\/+$/, ''),
				model,
				apiKey: r.apiKey === undefined ? undefined : str(r.apiKey, `${where}.apiKey`),
				price: parsePrice(price, `${where}.price`),
				costFrom: parseCostFrom(r.costFrom, `${where}.costFrom`),
				userField: userField as Route['userField'],
				extraBody: r.extraBody === undefined ? undefined : obj(r.extraBody, `${where}.extraBody`),
				headers: r.headers === undefined ? undefined : (obj(r.headers, `${where}.headers`) as Record<string, string>),
			};
			return route;
		});
	}
	if (Object.keys(aliases).length === 0) throw new ConfigError('aliases: configure at least one alias');

	const auth = obj(raw.auth, 'auth');
	const secrets = auth.secrets;
	if (!Array.isArray(secrets) || secrets.length === 0 || secrets.some((s) => typeof s !== 'string' || s.length < 32))
		throw new ConfigError('auth.secrets: expected at least one secret of 32 characters or more');
	const anonRaw = auth.anonymous === undefined ? undefined : obj(auth.anonymous, 'auth.anonymous');
	const limitsRaw = obj(raw.limits, 'limits');
	const limits: Record<string, PlayerLimits> = {};
	for (const [tier, l] of Object.entries(limitsRaw)) {
		const t = obj(l, `limits.${tier}`);
		limits[tier] = {
			requestsPerMinute: optNum(t.requestsPerMinute, `limits.${tier}.requestsPerMinute`),
			concurrent: optNum(t.concurrent, `limits.${tier}.concurrent`),
			tokensPerDay: optNum(t.tokensPerDay, `limits.${tier}.tokensPerDay`),
			costPerDayUsd: optNum(t.costPerDayUsd, `limits.${tier}.costPerDayUsd`),
			gamesPerDay: optNum(t.gamesPerDay, `limits.${tier}.gamesPerDay`),
		};
	}
	const budget = obj(raw.budget, 'budget');
	const hygiene = obj(raw.hygiene, 'hygiene');
	const breaker = obj(raw.breaker, 'breaker');
	const upstream = obj(raw.upstream, 'upstream');
	const cors = obj(raw.cors, 'cors');
	const origins = cors.origins ?? [];
	if (!Array.isArray(origins) || origins.some((o) => typeof o !== 'string')) throw new ConfigError('cors.origins: expected an array of strings');
	const messages = obj(raw.messages, 'messages') as Record<string, string>;

	return {
		aliases,
		auth: {
			secrets: secrets as string[],
			defaultTier: str(auth.defaultTier, 'auth.defaultTier', 'default'),
			anonymous: anonRaw && {
				enabled: anonRaw.enabled === true,
				tier: str(anonRaw.tier, 'auth.anonymous.tier', 'trial'),
				ttlSeconds: num(anonRaw.ttlSeconds, 'auth.anonymous.ttlSeconds', 86400),
				perIpPerHour: num(anonRaw.perIpPerHour, 'auth.anonymous.perIpPerHour', 10),
			},
			adminToken: auth.adminToken === undefined ? undefined : str(auth.adminToken, 'auth.adminToken'),
		},
		limits,
		budget: {dailyUsd: optNum(budget.dailyUsd, 'budget.dailyUsd'), monthlyUsd: optNum(budget.monthlyUsd, 'budget.monthlyUsd')},
		hygiene: {
			maxTokens: num(hygiene.maxTokens, 'hygiene.maxTokens', 1200),
			maxPromptChars: num(hygiene.maxPromptChars, 'hygiene.maxPromptChars', 60000),
			userHashSalt: str(hygiene.userHashSalt, 'hygiene.userHashSalt', (secrets as string[])[0]),
		},
		breaker: {failures: num(breaker.failures, 'breaker.failures', 3), cooldownMs: num(breaker.cooldownMs, 'breaker.cooldownMs', 30000)},
		upstream: {
			timeoutMs: num(upstream.timeoutMs, 'upstream.timeoutMs', 60000),
			totalTimeoutMs: num(upstream.totalTimeoutMs, 'upstream.totalTimeoutMs', 180000),
		},
		cors: {origins: origins as string[]},
		messages: {...DEFAULT_MESSAGES, ...messages},
	};
}
