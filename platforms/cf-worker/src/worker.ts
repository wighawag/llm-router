import {DurableObject} from 'cloudflare:workers';
import {RemoteD1} from 'remote-sql-d1';
import {
	Breakers,
	Limits,
	Store,
	createServer,
	parseConfig,
	resolveSecrets,
	type Admission,
	type AdmitRequest,
	type Amount,
	type Config,
	type LimitTotals,
	type LimitsBackend,
	type Services,
} from 'llm-router-app';

export type CloudflareEnv = {
	DB: D1Database;
	LIMITS: DurableObjectNamespace<LimitsObject>;
	/**
	 * the router config (the same JSON as the Node config file), as a JSON
	 * string or a `[vars]` object; secrets in it are `*Env` references to
	 * Worker secrets (`wrangler secret put`), since Workers have no files
	 */
	LLM_ROUTER_CONFIG: string | Record<string, unknown>;
	[secret: string]: unknown;
};

/** parsed once per isolate (and again only when the config var changes, which is a new deployment anyway) */
let cached: {raw: unknown; config: Config} | undefined;
function configOf(env: CloudflareEnv): Config {
	if (cached && cached.raw === env.LLM_ROUTER_CONFIG) return cached.config;
	const raw = typeof env.LLM_ROUTER_CONFIG === 'string' ? JSON.parse(env.LLM_ROUTER_CONFIG) : env.LLM_ROUTER_CONFIG;
	const config = parseConfig(resolveSecrets(raw, {env}));
	cached = {raw: env.LLM_ROUTER_CONFIG, config};
	return config;
}

/**
 * All limit state in one Durable Object: Workers isolates share no memory,
 * so per-player windows, concurrency slots, held estimates and the global
 * budget need one place that sees every request. It is the same `Limits`
 * class the Node process keeps in memory, seeded from D1 when the object
 * starts (after a deploy, or after it was evicted while idle).
 */
export class LimitsObject extends DurableObject<CloudflareEnv> {
	private limits: Limits | undefined;

	constructor(ctx: DurableObjectState, env: CloudflareEnv) {
		super(ctx, env);
		ctx.blockConcurrencyWhile(async () => {
			const config = configOf(env);
			const limits = new Limits(config);
			limits.seed(await new Store(new RemoteD1(env.DB)).usageSnapshot(Date.now()));
			this.limits = limits;
		});
	}

	async admit(request: AdmitRequest): Promise<Admission> {
		return this.limits!.admit(request);
	}
	async settle(ticket: string, actual: Amount): Promise<void> {
		this.limits!.settle(ticket, actual);
	}
	async totals(): Promise<LimitTotals> {
		return this.limits!.totals();
	}
	async mint(key: string, perHour: number): Promise<boolean> {
		return this.limits!.mint(key, perHour);
	}
}

/** the Worker side of the Durable Object: every call is one RPC */
class DurableLimits implements LimitsBackend {
	constructor(private readonly stub: DurableObjectStub<LimitsObject>) {}
	admit(request: AdmitRequest): Promise<Admission> {
		return this.stub.admit(request) as Promise<Admission>;
	}
	settle(ticket: string, actual: Amount): Promise<void> {
		return this.stub.settle(ticket, actual);
	}
	totals(): Promise<LimitTotals> {
		return this.stub.totals() as Promise<LimitTotals>;
	}
	mint(key: string, perHour: number): Promise<boolean> {
		return this.stub.mint(key, perHour);
	}
}

/** circuit breakers per isolate: each isolate learns a route is down on its own (best effort, see README) */
let breakers: {config: Config; breakers: Breakers} | undefined;

function servicesOf(env: CloudflareEnv): Services {
	const config = configOf(env);
	if (!breakers || breakers.config !== config)
		breakers = {config, breakers: new Breakers(config.breaker.failures, config.breaker.cooldownMs)};
	return {
		config,
		store: new Store(new RemoteD1(env.DB)),
		limits: new DurableLimits(env.LIMITS.get(env.LIMITS.idFromName('global'))),
		breakers: breakers.breakers,
		clientIp: (c) => c.req.header('cf-connecting-ip') ?? undefined,
		waitUntil: (c, promise) => c.executionCtx.waitUntil(promise),
	};
}

let app: ReturnType<typeof createServer> | undefined;

export default {
	fetch(request: Request, env: CloudflareEnv, ctx: ExecutionContext): Response | Promise<Response> {
		// CORS origins come from the config, so the app is built on the first request
		app ??= createServer({getServices: (c) => servicesOf(c.env as CloudflareEnv), corsOrigins: configOf(env).cors.origins});
		return app.fetch(request, env, ctx);
	},
} satisfies ExportedHandler<CloudflareEnv>;
