import {Hono, type Context} from 'hono';
import {cors} from 'hono/cors';
import type {Config, Route} from './config.js';
import {HmacTokens, sha256Hex, type Player, type TokenVerifier} from './auth.js';
import {Breakers} from './breaker.js';
import {allRates, costOf, parseUsage, type Usage} from './cost.js';
import {cleanRequest, isHygieneError} from './hygiene.js';
import type {LimitsBackend} from './limits.js';
import {Store, type Outcome, type RequestRecord} from './store.js';
import {relayStream} from './stream.js';
import {callRoutes} from './upstream.js';

export {parseConfig, ConfigError, DEFAULT_MESSAGES} from './config.js';
export type {Config, Route, PlayerLimits, Price, PriceWindow, Rates, Weekday} from './config.js';
export {resolveSecrets, type SecretSources} from './secrets.js';
export {HmacTokens, sha256Hex, type Player, type TokenVerifier} from './auth.js';
export {Breakers} from './breaker.js';
export {Limits, LocalLimits, dayKey, monthKey} from './limits.js';
export type {LimitsBackend, Admission, AdmitRequest, Amount, Denial, LimitCode, LimitTotals, UsageSnapshot} from './limits.js';
export {Store, type RequestRecord, type Report, type GameCost, type Attempt, type Outcome} from './store.js';
export {costOf, ratesAt, parseUsage, type Usage} from './cost.js';
export {cleanRequest} from './hygiene.js';

/** what a platform hands the app: built once per process (Node) or per isolate (Workers) */
export type Services = {
	config: Config;
	store: Store;
	limits: LimitsBackend;
	/** per process on Node; per isolate on Workers (best effort there) */
	breakers: Breakers;
	/** defaults to HMAC tokens over `config.auth.secrets` */
	tokens?: TokenVerifier & Partial<Pick<HmacTokens, 'issue'>>;
	fetch?: typeof fetch;
	now?: () => number;
	/** the client's address, for the anonymous-token mint limit */
	clientIp?: (c: Context) => string | undefined;
	/** keep the process alive for work after the response (Workers `ctx.waitUntil`); Node needs nothing */
	waitUntil?: (c: Context, promise: Promise<unknown>) => void;
	/** one line per request, never with secrets; defaults to console.log of JSON */
	log?: (line: Record<string, unknown>) => void;
};

export type ServerOptions = {
	getServices: (c: Context) => Services | Promise<Services>;
	/** CORS origins; read once, so platforms pass them here rather than through services */
	corsOrigins: string[];
};

/** an estimate of prompt tokens from the characters of the prompt JSON: generous, since JSON keys and escapes count too */
export function estimatePromptTokens(chars: number): number {
	return Math.ceil(chars / 4);
}

/** the highest cost a call may reach on any of the alias's routes, held against caps while it runs */
export function estimateCost(routes: Route[], promptTokens: number, maxTokens: number): number {
	let max = 0;
	for (const r of routes) for (const rates of allRates(r.price)) max = Math.max(max, (promptTokens * rates.input + maxTokens * rates.output) / 1e6);
	return max;
}

function errorType(status: number): string {
	if (status === 401) return 'authentication_error';
	if (status === 429) return 'rate_limit_exceeded';
	if (status >= 500) return 'server_error';
	return 'invalid_request_error';
}

function errorResponse(config: Config | undefined, status: number, code: string, message?: string, headers?: Record<string, string>): Response {
	return new Response(
		JSON.stringify({error: {message: message ?? config?.messages[code] ?? code, type: errorType(status), code}}),
		{status, headers: {'content-type': 'application/json', ...headers}},
	);
}

function bearer(c: Context): string | undefined {
	const header = c.req.header('authorization');
	const match = header?.match(/^Bearer\s+(.+)$/i);
	return match?.[1]?.trim();
}

function constantTimeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

const tokenCache = new WeakMap<Config, HmacTokens>();
function tokensOf(services: Services): TokenVerifier & Partial<Pick<HmacTokens, 'issue'>> {
	if (services.tokens) return services.tokens;
	let tokens = tokenCache.get(services.config);
	if (!tokens) {
		tokens = new HmacTokens(services.config.auth.secrets, services.now);
		tokenCache.set(services.config, tokens);
	}
	return tokens;
}

function usageFromChars(promptChars: number, generatedChars: number): Usage {
	return {promptTokens: estimatePromptTokens(promptChars), completionTokens: Math.ceil(generatedChars / 4), cachedTokens: 0};
}

function generatedCharsOf(json: Record<string, unknown>): number {
	let n = 0;
	for (const choice of (json.choices as Array<{message?: Record<string, unknown>}>) ?? []) {
		const m = choice.message ?? {};
		for (const key of ['content', 'reasoning_content', 'reasoning']) if (typeof m[key] === 'string') n += (m[key] as string).length;
		for (const call of (m.tool_calls as Array<{function?: {arguments?: unknown}}>) ?? [])
			if (typeof call.function?.arguments === 'string') n += call.function.arguments.length;
	}
	return n;
}

export function createServer(options: ServerOptions) {
	const app = new Hono();

	app.use(
		'/*',
		cors({
			origin: options.corsOrigins.includes('*') ? '*' : options.corsOrigins,
			allowHeaders: ['authorization', 'content-type', 'x-game-id'],
			allowMethods: ['GET', 'POST', 'OPTIONS'],
			exposeHeaders: ['x-request-id', 'retry-after'],
			maxAge: 600,
		}),
	);

	app.get('/health', (c) => c.json({ok: true}));

	async function authenticate(c: Context, services: Services): Promise<Player | null> {
		const token = bearer(c);
		if (!token) return null;
		const player = await tokensOf(services).verify(token);
		if (!player) return null;
		return {...player, tier: player.tier || services.config.auth.defaultTier};
	}

	app.get('/v1/models', async (c) => {
		const services = await options.getServices(c);
		if (!(await authenticate(c, services))) return errorResponse(services.config, 401, 'unauthorized');
		return c.json({
			object: 'list',
			data: Object.keys(services.config.aliases).map((id) => ({id, object: 'model', created: 0, owned_by: 'llm-router'})),
		});
	});

	app.post('/v1/tokens/anonymous', async (c) => {
		const services = await options.getServices(c);
		const anonymous = services.config.auth.anonymous;
		const tokens = tokensOf(services);
		if (!anonymous?.enabled || !tokens.issue) return errorResponse(services.config, 404, 'not_found', 'Anonymous tokens are not enabled.');
		let body: {deviceId?: unknown};
		try {
			body = await c.req.json();
		} catch {
			body = {};
		}
		const deviceId = typeof body.deviceId === 'string' ? body.deviceId : '';
		if (deviceId.length < 8 || deviceId.length > 200)
			return errorResponse(services.config, 400, 'invalid_request', '`deviceId` must be a string of 8 to 200 characters.');
		const ip = services.clientIp?.(c) ?? 'unknown';
		if (!(await services.limits.mint(`ip:${ip}`, anonymous.perIpPerHour)))
			return errorResponse(services.config, 429, 'anonymous_mint_limited', undefined, {'retry-after': '3600'});
		const id = `anon:${(await sha256Hex(`device:${deviceId}`)).slice(0, 24)}`;
		const token = await tokens.issue({id, tier: anonymous.tier, ttlSeconds: anonymous.ttlSeconds});
		return c.json({token, playerId: id, tier: anonymous.tier, expiresIn: anonymous.ttlSeconds});
	});

	app.post('/v1/chat/completions', async (c) => {
		const services = await options.getServices(c);
		const {config} = services;
		const now = services.now ?? Date.now;
		const log = services.log ?? ((line) => console.log(JSON.stringify(line)));
		const started = now();
		const requestId = crypto.randomUUID();
		const idHeader = {'x-request-id': requestId};

		const player = await authenticate(c, services);
		if (!player) return errorResponse(config, 401, 'unauthorized', undefined, idHeader);

		let raw: unknown;
		try {
			raw = await c.req.json();
		} catch {
			return errorResponse(config, 400, 'invalid_request', 'The body is not valid JSON.', idHeader);
		}
		const clean = cleanRequest(raw, config);
		if (isHygieneError(clean)) return errorResponse(config, clean.status, clean.code, clean.message, idHeader);

		const gameHeader = c.req.header('x-game-id');
		const gameId = gameHeader && gameHeader.length <= 200 ? gameHeader : undefined;
		const routes = config.aliases[clean.alias]!;
		const maxTokens = clean.body.max_tokens as number;
		const promptEstimate = estimatePromptTokens(clean.promptChars);
		const admission = await services.limits.admit({
			playerId: player.id,
			tier: player.tier,
			gameId,
			estimate: {tokens: promptEstimate + maxTokens, costUsd: estimateCost(routes, promptEstimate, maxTokens)},
		});
		if (!admission.ok) {
			const {code, retryAfterSeconds} = admission.denial;
			log({at: new Date(started).toISOString(), id: requestId, player: player.id, alias: clean.alias, status: 429, outcome: 'limited', code});
			return errorResponse(config, 429, code, undefined, {...idHeader, 'retry-after': String(retryAfterSeconds)});
		}

		let settled = false;
		const finish = (record: Omit<RequestRecord, 'id' | 'ts' | 'player' | 'tier' | 'alias' | 'gameId' | 'stream' | 'latencyMs'>) => {
			if (settled) return;
			settled = true;
			const full: RequestRecord = {
				...record,
				id: requestId,
				ts: started,
				player: player.id,
				tier: player.tier,
				alias: clean.alias,
				gameId,
				stream: clean.stream,
				latencyMs: now() - started,
			};
			const work = (async () => {
				await services.limits.settle(admission.ticket, {tokens: full.promptTokens + full.completionTokens, costUsd: full.costUsd});
				await services.store.record(full);
			})().catch((error) => console.error(`llm-router: accounting failed for ${requestId}: ${(error as Error)?.message ?? error}`));
			services.waitUntil?.(c, work);
			log({
				at: new Date(started).toISOString(),
				id: requestId,
				player: player.id,
				alias: clean.alias,
				route: full.route,
				status: full.status,
				outcome: full.outcome,
				tokens: full.promptTokens + full.completionTokens,
				costUsd: Number(full.costUsd.toFixed(6)),
				latencyMs: full.latencyMs,
				failovers: full.failovers,
				...(full.error ? {error: full.error} : {}),
			});
		};
		const accounted = (route: Route, usage: Usage | null, fallback: Usage) => {
			const u = usage ?? fallback;
			const fromProvider = route.costFrom === 'provider' && usage?.providerCostUsd !== undefined;
			return {
				promptTokens: u.promptTokens,
				completionTokens: u.completionTokens,
				cachedTokens: u.cachedTokens,
				costUsd: fromProvider ? usage!.providerCostUsd! : costOf(u, route.price, started),
				providerCostUsd: usage?.providerCostUsd,
				usageEstimated: !usage,
			};
		};
		const none = {promptTokens: 0, completionTokens: 0, cachedTokens: 0, costUsd: 0, usageEstimated: false};

		let result;
		try {
			const user = (await sha256Hex(`${config.hygiene.userHashSalt}:${player.id}`)).slice(0, 32);
			result = await callRoutes({
				routes,
				body: clean.body,
				stream: clean.stream,
				user,
				breakers: services.breakers,
				timeoutMs: config.upstream.timeoutMs,
				totalTimeoutMs: config.upstream.totalTimeoutMs,
				signal: c.req.raw.signal,
				fetch: services.fetch ?? ((...args) => fetch(...args)),
				now,
			});
		} catch (error) {
			finish({...none, status: 500, outcome: 'upstream_error', failovers: 0, attempts: [], error: String(error).slice(0, 300)});
			throw error;
		}
		const failovers = Math.max(0, result.attempts.length - 1);

		if (result.kind === 'client_aborted') {
			finish({...none, status: 499, outcome: 'client_aborted', failovers, attempts: result.attempts});
			return errorResponse(config, 499, 'client_aborted', 'Request aborted.', idHeader);
		}
		if (result.kind === 'unavailable') {
			finish({...none, status: 502, outcome: 'upstream_error', failovers, attempts: result.attempts, error: result.error});
			return errorResponse(config, 502, 'upstream_unavailable', undefined, idHeader);
		}
		if (result.kind === 'client_error') {
			finish({...none, route: result.route.id, status: result.status, outcome: 'client_error', failovers, attempts: result.attempts});
			// the provider's own explanation of what was wrong with the request
			let message = 'The provider rejected the request.';
			try {
				const parsed = JSON.parse(result.text) as {error?: {message?: unknown}};
				if (typeof parsed.error?.message === 'string') message = parsed.error.message;
			} catch {
				if (result.text) message = result.text.slice(0, 500);
			}
			return errorResponse(config, result.status, 'provider_rejected', message, idHeader);
		}
		if (result.kind === 'json') {
			const usage = parseUsage(result.json.usage);
			finish({
				...accounted(result.route, usage, usageFromChars(clean.promptChars, generatedCharsOf(result.json))),
				route: result.route.id,
				status: 200,
				outcome: 'ok',
				failovers,
				attempts: result.attempts,
			});
			return new Response(result.text, {status: 200, headers: {'content-type': 'application/json', ...idHeader}});
		}
		const committed = result;
		const body = relayStream(committed.first, committed.reader, (end) => {
			committed.done();
			const outcome: Outcome = end.outcome;
			finish({
				...accounted(committed.route, end.usage, usageFromChars(clean.promptChars, end.generatedChars)),
				route: committed.route.id,
				status: 200,
				outcome,
				failovers,
				attempts: committed.attempts,
				error: end.error,
			});
		});
		return new Response(body, {
			status: 200,
			headers: {'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', ...idHeader},
		});
	});

	// ---------------------------------------------------------------- admin
	const admin = new Hono();
	admin.use('/*', async (c, next) => {
		const services = await options.getServices(c);
		const expected = services.config.auth.adminToken;
		const given = bearer(c);
		if (!expected) return errorResponse(services.config, 404, 'not_found', 'Admin endpoints are disabled.');
		if (!given || !constantTimeEqual(given, expected)) return errorResponse(services.config, 401, 'unauthorized', 'Admin token required.');
		await next();
	});
	admin.get('/report', async (c) => {
		const services = await options.getServices(c);
		const now = (services.now ?? Date.now)();
		const top = Math.min(100, Math.max(1, Number(c.req.query('top')) || 10));
		const [report, live] = await Promise.all([services.store.report(now, top), services.limits.totals()]);
		return c.json({...report, live, breakers: services.breakers.snapshot()});
	});
	admin.get('/games/:id', async (c) => {
		const services = await options.getServices(c);
		return c.json(await services.store.gameCost(c.req.param('id')));
	});
	admin.post('/routes/:id/down', async (c) => {
		const services = await options.getServices(c);
		const seconds = Math.max(1, Number(c.req.query('seconds')) || 600);
		services.breakers.markDown(c.req.param('id'), seconds * 1000);
		return c.json({route: c.req.param('id'), downForSeconds: seconds});
	});
	admin.post('/routes/:id/up', async (c) => {
		const services = await options.getServices(c);
		services.breakers.markUp(c.req.param('id'));
		return c.json({route: c.req.param('id'), up: true});
	});
	admin.post('/tokens', async (c) => {
		const services = await options.getServices(c);
		const tokens = tokensOf(services);
		if (!tokens.issue) return errorResponse(services.config, 404, 'not_found', 'This token verifier does not issue tokens.');
		const body = (await c.req.json().catch(() => ({}))) as {playerId?: unknown; tier?: unknown; ttlSeconds?: unknown};
		if (typeof body.playerId !== 'string' || !body.playerId) return errorResponse(services.config, 400, 'invalid_request', '`playerId` is required.');
		const tier = typeof body.tier === 'string' && body.tier ? body.tier : services.config.auth.defaultTier;
		const ttlSeconds = typeof body.ttlSeconds === 'number' && body.ttlSeconds > 0 ? body.ttlSeconds : 86400;
		return c.json({token: await tokens.issue({id: body.playerId, tier, ttlSeconds}), playerId: body.playerId, tier, expiresIn: ttlSeconds});
	});
	app.route('/admin', admin);

	app.notFound((c) => errorResponse(undefined, 404, 'not_found', 'Not found.'));
	app.onError((error, c) => {
		console.error(`llm-router: ${(error as Error)?.stack ?? error}`);
		return errorResponse(undefined, 500, 'internal_error', 'Internal error.');
	});
	return app;
}

export type App = ReturnType<typeof createServer>;
