import {afterAll, beforeAll, describe, expect, it} from 'vitest';
import {closedPort, startFakeUpstream, USAGE, type FakeUpstream} from './fake-upstream.js';
import {ADMIN, MESSAGES, harness, testConfig} from './harness.js';

let fake: FakeUpstream;
let deadPort: number;
beforeAll(async () => {
	fake = await startFakeUpstream();
	deadPort = await closedPort();
});
afterAll(async () => {
	await fake?.close();
});

const PRICE = {input: 0.2, output: 0.8, cachedInput: 0.02};
const EXPECTED_COST = ((USAGE.prompt_tokens - 1000) * 0.2 + 1000 * 0.02 + USAGE.completion_tokens * 0.8) / 1e6;

async function readAll(response: Response): Promise<string> {
	return await response.text();
}

describe('chat completions through the router', () => {
	it('answers, keeps the provider key on the server and accounts the call', async () => {
		const h = await harness(testConfig([{id: 'a', baseUrl: fake.url('ok'), price: PRICE}]));
		const before = fake.calls.length;
		const response = await h.chat(
			{model: 'game-default', messages: MESSAGES, max_tokens: 99999, user: 'leak', metadata: {x: 1}},
			{headers: {'x-game-id': 'game-1'}},
		);
		expect(response.status).toBe(200);
		const json = (await response.json()) as {choices: Array<{message: {content: string}}>};
		expect(json.choices[0]!.message.content).toBe('hello from ok');
		const call = fake.calls[before]!;
		expect(call.headers.authorization).toBe('Bearer key-a');
		expect(call.body).toMatchObject({model: 'model-a', max_tokens: 1200});
		expect(call.body.user).toMatch(/^[0-9a-f]{32}$/);
		expect(call.body.user).not.toContain('player-1');
		expect('metadata' in call.body).toBe(false);
		await h.settle();
		const game = await h.store.gameCost('game-1');
		expect(game).toMatchObject({requests: 1, promptTokens: 3300, completionTokens: 900, cachedTokens: 1000, failovers: 0});
		expect(game.costUsd).toBeCloseTo(EXPECTED_COST, 12);
		expect(JSON.stringify(h.logs)).not.toContain('key-a');
	});

	it('takes the provider-reported cost when the route says so, and records it either way', async () => {
		const h = await harness(
			testConfig([{id: 'or', baseUrl: fake.url('billed'), price: PRICE, costFrom: 'provider'}]),
		);
		await h.chat({model: 'game-default', messages: MESSAGES}, {headers: {'x-game-id': 'billed-1'}});
		const p = await harness(testConfig([{id: 'or', baseUrl: fake.url('billed'), price: PRICE}]));
		await p.chat({model: 'game-default', messages: MESSAGES}, {headers: {'x-game-id': 'billed-2'}});
		await h.settle();
		await p.settle();
		expect(await h.store.gameCost('billed-1')).toMatchObject({costUsd: 0.5, providerCostUsd: 0.5});
		const priced = await p.store.gameCost('billed-2');
		expect(priced.providerCostUsd).toBe(0.5);
		expect(priced.costUsd).toBeCloseTo(EXPECTED_COST, 12);
	});

	it('401 without a valid token, 404 for an unknown alias', async () => {
		const h = await harness(testConfig([{id: 'a', baseUrl: fake.url('ok')}]));
		const none = await h.app.request('/v1/chat/completions', {method: 'POST', body: '{}'});
		expect(none.status).toBe(401);
		expect(await none.json()).toMatchObject({error: {code: 'unauthorized', type: 'authentication_error'}});
		expect((await h.chat({model: 'game-default', messages: MESSAGES}, {token: 'v1.abc.def'})).status).toBe(401);
		const unknown = await h.chat({model: 'gpt-5', messages: MESSAGES});
		expect(unknown.status).toBe(404);
		expect(await unknown.json()).toMatchObject({error: {code: 'model_not_found'}});
	});

	it('lists only the aliases', async () => {
		const h = await harness(testConfig([{id: 'a', baseUrl: fake.url('ok')}]));
		const response = await h.app.request('/v1/models', {headers: {authorization: `Bearer ${await h.token()}`}});
		expect(await response.json()).toMatchObject({data: [{id: 'game-default'}]});
	});
});

describe('failover', () => {
	for (const [mode, label] of [
		['fail500', '5xx'],
		['fail429', '429'],
		['hang', 'a timeout'],
		['error200', 'a 200 with an error body'],
	] as const) {
		it(`moves to the next route on ${label}`, async () => {
			const h = await harness(
				testConfig([
					{id: 'first', baseUrl: fake.url(mode)},
					{id: 'second', baseUrl: fake.url('ok')},
				]),
			);
			const response = await h.chat({model: 'game-default', messages: MESSAGES}, {headers: {'x-game-id': `g-${mode}`}});
			expect(response.status).toBe(200);
			await h.settle();
			expect(await h.store.gameCost(`g-${mode}`)).toMatchObject({failovers: 1});
			const report = await h.store.report(Date.now());
			expect(report.routes).toEqual(
				expect.arrayContaining([
					expect.objectContaining({route: 'first', failures: 1}),
					expect.objectContaining({route: 'second', failures: 0}),
				]),
			);
		});
	}

	it('moves to the next route on a connection error', async () => {
		const h = await harness(
			testConfig([
				{id: 'dead', baseUrl: `http://127.0.0.1:${deadPort}/v1`},
				{id: 'ok', baseUrl: fake.url('ok')},
			]),
		);
		expect((await h.chat({model: 'game-default', messages: MESSAGES})).status).toBe(200);
	});

	it('does not fail over on a 400: the request is at fault', async () => {
		const h = await harness(
			testConfig([
				{id: 'strict', baseUrl: fake.url('bad400')},
				{id: 'ok', baseUrl: fake.url('ok')},
			]),
		);
		const before = fake.callsTo('ok');
		const response = await h.chat({model: 'game-default', messages: MESSAGES});
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({error: {code: 'provider_rejected', message: 'bad schema'}});
		expect(fake.callsTo('ok')).toBe(before);
	});

	it('502 with the documented error when every route fails', async () => {
		const h = await harness(
			testConfig([
				{id: 'x', baseUrl: fake.url('fail500')},
				{id: 'y', baseUrl: `http://127.0.0.1:${deadPort}/v1`},
			]),
		);
		const response = await h.chat({model: 'game-default', messages: MESSAGES});
		expect(response.status).toBe(502);
		expect(await response.json()).toMatchObject({error: {code: 'upstream_unavailable'}});
	});

	it('opens the breaker after repeated failures and stops calling the route', async () => {
		const h = await harness(
			testConfig([
				{id: 'flaky', baseUrl: fake.url('fail500')},
				{id: 'ok', baseUrl: fake.url('ok')},
			]),
		);
		const before = fake.callsTo('fail500');
		for (let i = 0; i < 6; i++) expect((await h.chat({model: 'game-default', messages: MESSAGES})).status).toBe(200);
		expect(fake.callsTo('fail500') - before).toBe(3);
		expect(h.services.breakers.isOpen('flaky')).toBe(true);
	});

	it('an operator can mark a route down and up', async () => {
		const h = await harness(
			testConfig([
				{id: 'primary', baseUrl: fake.url('ok')},
				{id: 'backup', baseUrl: fake.url('slow')},
			]),
		);
		const auth = {authorization: `Bearer ${ADMIN}`};
		expect((await h.app.request('/admin/routes/primary/down?seconds=60', {method: 'POST'})).status).toBe(401);
		expect((await h.app.request('/admin/routes/primary/down?seconds=60', {method: 'POST', headers: auth})).status).toBe(200);
		const before = fake.callsTo('slow');
		expect((await h.chat({model: 'game-default', messages: MESSAGES})).status).toBe(200);
		expect(fake.callsTo('slow')).toBe(before + 1);
		await h.app.request('/admin/routes/primary/up', {method: 'POST', headers: auth});
		expect((await h.chat({model: 'game-default', messages: MESSAGES})).status).toBe(200);
		expect(fake.callsTo('slow')).toBe(before + 1);
	});
});

describe('streaming', () => {
	it('relays the stream and accounts its usage', async () => {
		const h = await harness(testConfig([{id: 'a', baseUrl: fake.url('ok'), price: PRICE}]));
		const response = await h.chat({model: 'game-default', messages: MESSAGES, stream: true}, {headers: {'x-game-id': 's1'}});
		expect(response.status).toBe(200);
		expect(response.headers.get('content-type')).toMatch(/event-stream/);
		const text = await readAll(response);
		expect(text).toContain('"content":"hel"');
		expect(text).toContain('[DONE]');
		await h.settle();
		const game = await h.store.gameCost('s1');
		expect(game).toMatchObject({promptTokens: 3300, completionTokens: 900});
		expect(game.costUsd).toBeCloseTo(EXPECTED_COST, 12);
	});

	it('fails over when a stream ends before its first byte', async () => {
		const h = await harness(
			testConfig([
				{id: 'empty', baseUrl: fake.url('empty-stream')},
				{id: 'ok', baseUrl: fake.url('ok')},
			]),
		);
		const response = await h.chat({model: 'game-default', messages: MESSAGES, stream: true});
		expect(await readAll(response)).toContain('[DONE]');
	});

	it('never retries a stream that already sent output: it ends with an error event', async () => {
		const h = await harness(
			testConfig([
				{id: 'breaks', baseUrl: fake.url('stream-break')},
				{id: 'ok', baseUrl: fake.url('ok')},
			]),
		);
		const before = fake.callsTo('ok');
		const response = await h.chat({model: 'game-default', messages: MESSAGES, stream: true}, {headers: {'x-game-id': 'broken'}});
		expect(response.status).toBe(200);
		const text = await readAll(response);
		expect(text).toContain('"content":"hel"');
		expect(text).toContain('upstream_stream_failed');
		expect(text).not.toContain('[DONE]');
		expect(fake.callsTo('ok')).toBe(before);
		await h.settle();
		const [line] = h.logs.filter((l) => l.outcome === 'stream_failed');
		expect(line).toBeDefined();
		const game = await h.store.gameCost('broken');
		// no usage came back: estimated from the characters, never zero
		expect(game.promptTokens).toBeGreaterThan(0);
		expect(game.completionTokens).toBeGreaterThan(0);
	});
});

describe('limits over HTTP', () => {
	it('requests per minute give the documented 429', async () => {
		const h = await harness(testConfig([{id: 'a', baseUrl: fake.url('ok')}], {limits: {default: {requestsPerMinute: 2}}}));
		expect((await h.chat({model: 'game-default', messages: MESSAGES})).status).toBe(200);
		expect((await h.chat({model: 'game-default', messages: MESSAGES})).status).toBe(200);
		const limited = await h.chat({model: 'game-default', messages: MESSAGES});
		expect(limited.status).toBe(429);
		expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0);
		expect(await limited.json()).toEqual({
			error: {code: 'rate_limited', type: 'rate_limit_exceeded', message: 'Too many requests, slow down a little.'},
		});
	});

	it('games per day: "free LLM games for today used up"', async () => {
		const h = await harness(testConfig([{id: 'a', baseUrl: fake.url('ok')}], {limits: {trial: {gamesPerDay: 1}}}));
		const token = await h.token('anon-1', 'trial');
		expect((await h.chat({model: 'game-default', messages: MESSAGES}, {token, headers: {'x-game-id': 'one'}})).status).toBe(200);
		expect((await h.chat({model: 'game-default', messages: MESSAGES}, {token, headers: {'x-game-id': 'one'}})).status).toBe(200);
		const next = await h.chat({model: 'game-default', messages: MESSAGES}, {token, headers: {'x-game-id': 'two'}});
		expect(next.status).toBe(429);
		expect(await next.json()).toMatchObject({error: {code: 'daily_games_exhausted', message: 'Free LLM games for today used up.'}});
		// a premium player is not affected
		expect((await h.chat({model: 'game-default', messages: MESSAGES}, {headers: {'x-game-id': 'two'}})).status).toBe(200);
	});

	it('concurrent requests per player', async () => {
		const h = await harness(testConfig([{id: 'a', baseUrl: fake.url('slow')}], {limits: {default: {concurrent: 2}}}));
		const statuses = await Promise.all([1, 2, 3].map(() => h.chat({model: 'game-default', messages: MESSAGES}).then((r) => r.status)));
		expect(statuses.sort()).toEqual([200, 200, 429]);
	});

	it('the global budget stops everyone, and in-flight calls cannot push spend past it by more than one estimate', async () => {
		const cap = 0.01;
		const h = await harness(testConfig([{id: 'a', baseUrl: fake.url('slow'), price: PRICE}], {budget: {dailyUsd: cap}}));
		// a prompt the size the fake bills for (3,300 tokens), so the estimate is an honest upper bound of each call
		const messages = [{role: 'user', content: 'x'.repeat(13_200)}];
		const estimate = (Math.ceil(JSON.stringify(messages).length / 4) * PRICE.input + 1200 * PRICE.output) / 1e6;
		expect(estimate).toBeGreaterThanOrEqual(EXPECTED_COST);
		const responses = await Promise.all(
			Array.from({length: 40}, async (_, i) => h.chat({model: 'game-default', messages}, {token: await h.token(`p${i}`)})),
		);
		await h.settle();
		const ok = responses.filter((r) => r.status === 200).length;
		const limited = responses.filter((r) => r.status === 429);
		// all 40 were in flight together, yet only those whose estimates fit under the cap went out
		expect(ok).toBe(Math.floor(cap / estimate));
		expect(limited.length).toBe(40 - ok);
		expect(await limited[0]!.json()).toMatchObject({error: {code: 'global_budget_exhausted', type: 'rate_limit_exceeded'}});
		const spent = (await h.store.report(Date.now())).spend.todayUsd;
		expect(spent).toBeLessThanOrEqual(cap + estimate);
		expect(spent).toBeLessThanOrEqual(cap);
		expect(spent).toBeCloseTo(ok * EXPECTED_COST, 12);
	});

	it('the monthly budget too, with its own reset', async () => {
		const h = await harness(testConfig([{id: 'a', baseUrl: fake.url('ok'), price: PRICE}], {budget: {monthlyUsd: 0.001}}));
		expect((await h.chat({model: 'game-default', messages: MESSAGES})).status).toBe(200);
		await h.settle();
		const next = await h.chat({model: 'game-default', messages: MESSAGES});
		expect(next.status).toBe(429);
		expect(await next.json()).toMatchObject({
			error: {code: 'global_budget_exhausted', message: 'LLM play is unavailable for now, the shared budget is used up. Try again later.'},
		});
	});

	it('cost per player per day', async () => {
		const h = await harness(testConfig([{id: 'a', baseUrl: fake.url('ok'), price: PRICE}], {limits: {default: {costPerDayUsd: EXPECTED_COST}}}));
		expect((await h.chat({model: 'game-default', messages: MESSAGES})).status).toBe(200);
		await h.settle();
		const next = await h.chat({model: 'game-default', messages: MESSAGES});
		expect(next.status).toBe(429);
		expect(await next.json()).toMatchObject({error: {code: 'daily_cost_exhausted'}});
	});
});

describe('anonymous trial tokens', () => {
	it('mints a trial token per device, limited per address', async () => {
		const h = await harness(testConfig([{id: 'a', baseUrl: fake.url('ok')}]));
		const mint = (deviceId: string) =>
			h.app.request('/v1/tokens/anonymous', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({deviceId})});
		const first = (await (await mint('device-aaaa-1')).json()) as {token: string; playerId: string; tier: string};
		expect(first.tier).toBe('trial');
		expect(first.playerId).toMatch(/^anon:[0-9a-f]{24}$/);
		expect((await h.chat({model: 'game-default', messages: MESSAGES}, {token: first.token})).status).toBe(200);
		expect((await mint('device-aaaa-2')).status).toBe(200);
		const third = await mint('device-aaaa-3');
		expect(third.status).toBe(429);
		expect(await third.json()).toMatchObject({error: {code: 'anonymous_mint_limited'}});
		expect((await mint('short')).status).toBe(400);
	});
});

describe('CORS', () => {
	it('allows the configured origins only', async () => {
		const h = await harness(testConfig([{id: 'a', baseUrl: fake.url('ok')}]));
		const preflight = (origin: string) =>
			h.app.request('/v1/chat/completions', {
				method: 'OPTIONS',
				headers: {origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type'},
			});
		const good = await preflight('https://game.example');
		expect(good.headers.get('access-control-allow-origin')).toBe('https://game.example');
		expect(good.headers.get('access-control-allow-headers')).toMatch(/authorization/);
		const bad = await preflight('https://evil.example');
		expect(bad.headers.get('access-control-allow-origin')).toBeNull();
	});
});

describe('admin', () => {
	it('reports spend, top players and route error rates, behind the admin token', async () => {
		const h = await harness(
			testConfig([
				{id: 'down', baseUrl: fake.url('fail500')},
				{id: 'up', baseUrl: fake.url('ok'), price: PRICE},
			]),
		);
		await h.chat({model: 'game-default', messages: MESSAGES}, {token: await h.token('alice')});
		await h.chat({model: 'game-default', messages: MESSAGES}, {token: await h.token('alice')});
		await h.chat({model: 'game-default', messages: MESSAGES}, {token: await h.token('bob')});
		await h.settle();
		expect((await h.app.request('/admin/report')).status).toBe(401);
		const report = (await (await h.app.request('/admin/report', {headers: {authorization: `Bearer ${ADMIN}`}})).json()) as {
			spend: {todayUsd: number};
			topPlayers: Array<{player: string; requests: number}>;
			routes: Array<{route: string; errorRate: number}>;
		};
		expect(report.spend.todayUsd).toBeCloseTo(3 * EXPECTED_COST, 12);
		expect(report.topPlayers[0]).toMatchObject({player: 'alice', requests: 2});
		expect(report.routes.find((r) => r.route === 'down')!.errorRate).toBe(1);
		expect(report.routes.find((r) => r.route === 'up')!.errorRate).toBe(0);
	});

	it('issues player tokens for a game backend', async () => {
		const h = await harness(testConfig([{id: 'a', baseUrl: fake.url('ok')}]));
		const issued = (await (
			await h.app.request('/admin/tokens', {
				method: 'POST',
				headers: {authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json'},
				body: JSON.stringify({playerId: 'carol', tier: 'premium', ttlSeconds: 60}),
			})
		).json()) as {token: string};
		expect((await h.chat({model: 'game-default', messages: MESSAGES}, {token: issued.token})).status).toBe(200);
	});
});

describe('concurrency', () => {
	it('serves 300 calls in flight at once', async () => {
		const h = await harness(testConfig([{id: 'a', baseUrl: fake.url('slow')}]));
		const token = await h.token();
		const started = Date.now();
		const statuses = await Promise.all(
			Array.from({length: 300}, () => h.chat({model: 'game-default', messages: MESSAGES}, {token}).then((r) => r.status)),
		);
		const elapsed = Date.now() - started;
		expect(statuses.every((s) => s === 200)).toBe(true);
		// each call waits 200 ms upstream: served together, not one after another
		expect(elapsed).toBeLessThan(3000);
	});
});
