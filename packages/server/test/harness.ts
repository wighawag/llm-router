import {RemoteNodeSQLite} from 'remote-sql-node-sqlite';
import {Breakers, HmacTokens, Limits, LocalLimits, Store, createServer, parseConfig, type Config, type Services} from '../src/index.js';

export const SECRET = 'test-secret-test-secret-test-secret-0123';
export const ADMIN = 'admin-token-for-tests';

export type RouteSpec = {
	id: string;
	baseUrl: string;
	price?: {input: number; output: number; cachedInput?: number};
	userField?: string;
	costFrom?: string;
};

export function testConfig(routes: RouteSpec[], overrides: Record<string, unknown> = {}): Config {
	return parseConfig({
		aliases: {
			'game-default': routes.map((r) => ({
				id: r.id,
				provider: r.id,
				baseUrl: r.baseUrl,
				model: `model-${r.id}`,
				apiKey: `key-${r.id}`,
				price: r.price ?? {input: 0.2, output: 0.8, cachedInput: 0.02},
				userField: r.userField,
				costFrom: r.costFrom,
			})),
		},
		auth: {secrets: [SECRET], adminToken: ADMIN, anonymous: {enabled: true, tier: 'trial', ttlSeconds: 3600, perIpPerHour: 2}},
		limits: {},
		budget: {},
		breaker: {failures: 3, cooldownMs: 60000},
		upstream: {timeoutMs: 500, totalTimeoutMs: 5000},
		cors: {origins: ['https://game.example']},
		...overrides,
	});
}

export type Harness = {
	app: ReturnType<typeof createServer>;
	services: Services;
	store: Store;
	limits: Limits;
	logs: Record<string, unknown>[];
	token: (playerId?: string, tier?: string) => Promise<string>;
	chat: (body: Record<string, unknown>, init?: {token?: string; headers?: Record<string, string>}) => Promise<Response>;
	/** wait for the accounting writes that follow responses */
	settle: () => Promise<void>;
};

export async function harness(config: Config): Promise<Harness> {
	const db = new RemoteNodeSQLite(':memory:');
	const store = new Store(db);
	await store.setup();
	const limits = new Limits(config);
	const pending: Promise<unknown>[] = [];
	const logs: Record<string, unknown>[] = [];
	const tokens = new HmacTokens(config.auth.secrets);
	const services: Services = {
		config,
		store,
		limits: new LocalLimits(limits),
		breakers: new Breakers(config.breaker.failures, config.breaker.cooldownMs),
		clientIp: () => '203.0.113.7',
		waitUntil: (_c, p) => pending.push(p),
		log: (line) => logs.push(line),
	};
	const app = createServer({getServices: () => services, corsOrigins: config.cors.origins});
	const token = (playerId = 'player-1', tier = 'default') => tokens.issue({id: playerId, tier, ttlSeconds: 3600});
	return {
		app,
		services,
		store,
		limits,
		logs,
		token,
		async chat(body, init = {}) {
			return app.request('/v1/chat/completions', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					authorization: `Bearer ${init.token ?? (await token())}`,
					...init.headers,
				},
				body: JSON.stringify(body),
			});
		},
		async settle() {
			while (pending.length) await Promise.all(pending.splice(0));
		},
	};
}

export const MESSAGES = [
	{role: 'system', content: 'You are an empire.'},
	{role: 'user', content: 'Your move.'},
];
