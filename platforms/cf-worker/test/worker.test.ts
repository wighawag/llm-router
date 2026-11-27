import {env, exports} from 'cloudflare:workers';
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {RemoteD1} from 'remote-sql-d1';
import {Store} from 'llm-router-app';

const USAGE = {prompt_tokens: 1000, completion_tokens: 500};

beforeAll(async () => {
	await new Store(new RemoteD1((env as unknown as {DB: D1Database}).DB)).setup();
});

/** the providers: `down.test` fails, `up.test` answers, both seen through the worker's global fetch */
function mockProviders() {
	const real = globalThis.fetch;
	const calls: Array<{url: string; body: Record<string, unknown>; auth: string | null}> = [];
	vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		if (!url.startsWith('https://down.test') && !url.startsWith('https://up.test')) return real(input, init);
		const body = JSON.parse(String(init?.body ?? '{}'));
		calls.push({url, body, auth: new Headers(init?.headers).get('authorization')});
		if (url.startsWith('https://down.test')) return new Response('{"error":{"message":"down"}}', {status: 503});
		return Response.json({id: 'x', object: 'chat.completion', model: body.model, choices: [{index: 0, message: {role: 'assistant', content: 'hi'}}], usage: USAGE});
	});
	return calls;
}

afterEach(() => vi.restoreAllMocks());

async function adminToken(playerId: string, tier: string): Promise<string> {
	const response = await exports.default.fetch('https://router.test/admin/tokens', {
		method: 'POST',
		headers: {authorization: 'Bearer worker-admin', 'content-type': 'application/json'},
		body: JSON.stringify({playerId, tier}),
	});
	return ((await response.json()) as {token: string}).token;
}

function chat(token: string) {
	return exports.default.fetch('https://router.test/v1/chat/completions', {
		method: 'POST',
		headers: {authorization: `Bearer ${token}`, 'content-type': 'application/json'},
		body: JSON.stringify({model: 'game-default', messages: [{role: 'user', content: 'move'}]}),
	});
}

describe('llm-router on Workers', () => {
	it('answers through the second route when the first is down, with the key from a Worker secret', async () => {
		const calls = mockProviders();
		const response = await chat(await adminToken('alice', 'default'));
		expect(response.status).toBe(200);
		expect(((await response.json()) as {choices: Array<{message: {content: string}}>}).choices[0]!.message.content).toBe('hi');
		expect(calls.map((c) => c.url)).toEqual(['https://down.test/v1/chat/completions', 'https://up.test/v1/chat/completions']);
		expect(calls[1]).toMatchObject({auth: 'Bearer sk-up', body: {model: 'm-up', max_tokens: 1200}});
	});

	it('keeps limit state in the Durable Object, across requests', async () => {
		mockProviders();
		const token = await adminToken('bob', 'trial');
		const statuses = [];
		for (let i = 0; i < 4; i++) statuses.push((await chat(token)).status);
		expect(statuses).toEqual([200, 200, 200, 429]);
		const limited = await chat(token);
		expect(await limited.json()).toMatchObject({error: {code: 'rate_limited'}});
	});

	it('accounts calls in D1 and reports them', async () => {
		mockProviders();
		await chat(await adminToken('carol', 'default'));
		// accounting runs in waitUntil: give it a moment
		await new Promise((r) => setTimeout(r, 100));
		const report = (await (await exports.default.fetch('https://router.test/admin/report', {headers: {authorization: 'Bearer worker-admin'}})).json()) as {
			topPlayers: Array<{player: string; costUsd: number}>;
			live: {dayCostUsd: number};
		};
		const carol = report.topPlayers.find((p) => p.player === 'carol');
		expect(carol?.costUsd).toBeCloseTo((1000 * 0.2 + 500 * 0.8) / 1e6, 12);
		expect(report.live.dayCostUsd).toBeGreaterThan(0);
	});

	it('mints anonymous trial tokens', async () => {
		const response = await exports.default.fetch('https://router.test/v1/tokens/anonymous', {
			method: 'POST',
			headers: {'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.1'},
			body: JSON.stringify({deviceId: 'device-123456'}),
		});
		expect(await response.json()).toMatchObject({tier: 'trial'});
	});

	it('refuses requests without a player token', async () => {
		const response = await exports.default.fetch('https://router.test/v1/chat/completions', {method: 'POST', body: '{}'});
		expect(response.status).toBe(401);
	});
});
