#!/usr/bin/env node
import {readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {serve} from '@hono/node-server';
import {getConnInfo} from '@hono/node-server/conninfo';
import {
	Breakers,
	ConfigError,
	HmacTokens,
	Limits,
	LocalLimits,
	Store,
	createServer,
	parseConfig,
	resolveSecrets,
	type Config,
	type Services,
} from 'llm-router-app';
import {RemoteNodeSQLite} from 'remote-sql-node-sqlite';

const USAGE = `llm-router: an OpenAI-compatible router for game players

usage:
  llm-router serve        [--config router.json] [--db llm-router.db] [--port 8787] [--host 127.0.0.1]
  llm-router issue-token  [--config router.json] --player <id> [--tier <tier>] [--ttl <seconds>]
  llm-router report       [--db llm-router.db] [--top 10]
  llm-router game         [--db llm-router.db] --id <game id>

Every option can also come from the environment: LLM_ROUTER_CONFIG, LLM_ROUTER_DB,
PORT, HOST. LLM_ROUTER_TRUST_PROXY=1 takes the client address from X-Forwarded-For
(set it only behind a proxy you run).`;

function expand(path: string, base: string): string {
	return path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : resolve(base, path);
}

/** reads the JSON config and resolves its `*Env` / `*File` secrets (files relative to the config) */
export function loadConfig(path: string, env: Record<string, string | undefined> = process.env): Config {
	let text: string;
	try {
		text = readFileSync(path, 'utf8');
	} catch {
		throw new ConfigError(`cannot read config file ${path}`);
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		throw new ConfigError(`${path}: invalid JSON (${(error as Error).message})`);
	}
	const base = dirname(resolve(path));
	return parseConfig(resolveSecrets(raw, {env, readFile: (file) => readFileSync(expand(file, base), 'utf8')}));
}

function openStore(path: string): {db: RemoteNodeSQLite; store: Store} {
	const db = new RemoteNodeSQLite(path);
	return {db, store: new Store(db)};
}

async function serveCommand(values: Record<string, string | undefined>) {
	const config = loadConfig(values.config!);
	const {db, store} = openStore(values.db!);
	await store.setup();
	const limits = new Limits(config);
	limits.seed(await store.usageSnapshot(Date.now()));
	const trustProxy = process.env.LLM_ROUTER_TRUST_PROXY === '1';
	const services: Services = {
		config,
		store,
		limits: new LocalLimits(limits),
		breakers: new Breakers(config.breaker.failures, config.breaker.cooldownMs),
		clientIp: (c) => {
			if (trustProxy) {
				const forwarded = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
				if (forwarded) return forwarded;
			}
			try {
				return getConnInfo(c).remote.address;
			} catch {
				return undefined;
			}
		},
	};
	const app = createServer({getServices: () => services, corsOrigins: config.cors.origins});
	const port = Number(values.port);
	const server = serve({fetch: app.fetch, port, hostname: values.host}, (info) => {
		const aliases = Object.entries(config.aliases)
			.map(([alias, routes]) => `${alias} -> ${routes.map((r) => r.id).join(', ')}`)
			.join('; ');
		console.error(`llm-router listening on http://${values.host}:${info.port}/v1 (${aliases})`);
	});
	const sweep = setInterval(() => limits.sweep(), 60_000);
	sweep.unref();
	const stop = () => {
		clearInterval(sweep);
		server.close(() => {
			db.close();
			process.exit(0);
		});
		// in-flight streams get a few seconds to end
		setTimeout(() => process.exit(0), 10_000).unref();
	};
	process.on('SIGINT', stop);
	process.on('SIGTERM', stop);
}

async function main() {
	const [command, ...rest] = process.argv.slice(2);
	const {values} = parseArgs({
		args: rest,
		options: {
			config: {type: 'string', default: process.env.LLM_ROUTER_CONFIG ?? 'router.json'},
			db: {type: 'string', default: process.env.LLM_ROUTER_DB ?? 'llm-router.db'},
			port: {type: 'string', default: process.env.PORT ?? '8787'},
			host: {type: 'string', default: process.env.HOST ?? '127.0.0.1'},
			player: {type: 'string'},
			tier: {type: 'string'},
			ttl: {type: 'string', default: '86400'},
			top: {type: 'string', default: '10'},
			id: {type: 'string'},
		},
	});
	switch (command) {
		case 'serve':
			return serveCommand(values);
		case 'issue-token': {
			if (!values.player) throw new ConfigError('issue-token: --player is required');
			const config = loadConfig(values.config!);
			const tokens = new HmacTokens(config.auth.secrets);
			const token = await tokens.issue({id: values.player, tier: values.tier ?? config.auth.defaultTier, ttlSeconds: Number(values.ttl)});
			process.stdout.write(`${token}\n`);
			return;
		}
		case 'report': {
			const {db, store} = openStore(values.db!);
			await store.setup();
			console.log(JSON.stringify(await store.report(Date.now(), Number(values.top)), null, 2));
			db.close();
			return;
		}
		case 'game': {
			if (!values.id) throw new ConfigError('game: --id is required');
			const {db, store} = openStore(values.db!);
			await store.setup();
			console.log(JSON.stringify(await store.gameCost(values.id), null, 2));
			db.close();
			return;
		}
		default:
			console.error(USAGE);
			process.exit(command && command !== 'help' && command !== '--help' ? 1 : 0);
	}
}

main().catch((error) => {
	console.error(error instanceof ConfigError ? `llm-router: ${error.message}` : error);
	process.exit(1);
});
