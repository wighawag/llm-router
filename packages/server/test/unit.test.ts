import {describe, expect, it} from 'vitest';
import {Breakers, HmacTokens, Limits, cleanRequest, costOf, parseConfig, parseUsage, resolveSecrets} from '../src/index.js';
import {candidateRoutes, upstreamBody} from '../src/upstream.js';
import {SECRET, testConfig} from './harness.js';

describe('cost', () => {
	it('reads OpenAI-style usage with cached tokens', () => {
		expect(parseUsage({prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: {cached_tokens: 40}})).toEqual({
			promptTokens: 100,
			completionTokens: 20,
			cachedTokens: 40,
		});
	});
	it('reads DeepSeek cache hits and OpenRouter cost', () => {
		expect(parseUsage({prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 30, cost: 0.0012})).toEqual({
			promptTokens: 100,
			completionTokens: 20,
			cachedTokens: 30,
			providerCostUsd: 0.0012,
		});
	});
	it('rejects junk', () => {
		expect(parseUsage(null)).toBeNull();
		expect(parseUsage({prompt_tokens: -5, completion_tokens: 'x'})).toEqual({promptTokens: 0, completionTokens: 0, cachedTokens: 0});
	});
	it('prices uncached, cached and output tokens separately', () => {
		// 2300 uncached at 0.2, 1000 cached at 0.02, 900 out at 0.8 per M
		const cost = costOf({promptTokens: 3300, completionTokens: 900, cachedTokens: 1000}, {input: 0.2, output: 0.8, cachedInput: 0.02});
		expect(cost).toBeCloseTo((2300 * 0.2 + 1000 * 0.02 + 900 * 0.8) / 1e6, 12);
	});
	it('applies time-of-day price windows (DeepSeek peak hours), wrapping midnight, by weekday', () => {
		const price = parseConfig({
			aliases: {
				a: [
					{
						provider: 'deepseek',
						baseUrl: 'http://x',
						model: 'm',
						price: {
							input: 1,
							output: 1,
							windows: [
								{days: ['mon', 'tue', 'wed', 'thu', 'fri'], start: '01:00', end: '04:00', input: 2, output: 2},
								{start: '22:00', end: '01:00', input: 3, output: 3},
							],
						},
					},
				],
			},
			auth: {secrets: [SECRET]},
		}).aliases.a![0]!.price;
		const usage = {promptTokens: 1e6, completionTokens: 0, cachedTokens: 0};
		expect(costOf(usage, price, Date.parse('2026-11-27T02:00:00Z'))).toBe(2); // a Friday, peak
		expect(costOf(usage, price, Date.parse('2026-11-28T02:00:00Z'))).toBe(1); // Saturday
		expect(costOf(usage, price, Date.parse('2026-11-27T04:00:00Z'))).toBe(1); // end is exclusive
		expect(costOf(usage, price, Date.parse('2026-11-27T23:30:00Z'))).toBe(3);
		expect(costOf(usage, price, Date.parse('2026-11-28T00:30:00Z'))).toBe(3);
		expect(() =>
			parseConfig({
				aliases: {a: [{provider: 'p', baseUrl: 'http://x', model: 'm', price: {input: 1, output: 1, windows: [{start: '25:00', end: '01:00', input: 1, output: 1}]}}]},
				auth: {secrets: [SECRET]},
			}),
		).toThrow(/HH:MM/);
	});
	it('prices cached tokens as input when no cached price is set', () => {
		expect(costOf({promptTokens: 1000, completionTokens: 0, cachedTokens: 500}, {input: 1, output: 2})).toBeCloseTo(0.001, 12);
	});
});

describe('auth', () => {
	it('issues and verifies tokens', async () => {
		const tokens = new HmacTokens([SECRET]);
		const token = await tokens.issue({id: 'p1', tier: 'premium', ttlSeconds: 60});
		expect(await tokens.verify(token)).toMatchObject({id: 'p1', tier: 'premium'});
	});
	it('refuses expired, tampered and foreign tokens', async () => {
		let now = 1_000_000;
		const tokens = new HmacTokens([SECRET], () => now);
		const token = await tokens.issue({id: 'p1', tier: 't', ttlSeconds: 60});
		const [v, payload, sig] = token.split('.');
		const forged = btoa(JSON.stringify({sub: 'admin', tier: 't', exp: 9e9})).replace(/=+$/, '');
		expect(await tokens.verify(`${v}.${forged}.${sig}`)).toBeNull();
		expect(await tokens.verify(`${v}.${payload}.${sig!.slice(0, -2)}xx`)).toBeNull();
		expect(await tokens.verify('garbage')).toBeNull();
		expect(await new HmacTokens(['another-secret-another-secret-another']).verify(token)).toBeNull();
		now += 61_000;
		expect(await tokens.verify(token)).toBeNull();
	});
	it('verifies with every secret during a rotation, signs with the first', async () => {
		const old = new HmacTokens([SECRET]);
		const rotated = new HmacTokens(['new-secret-new-secret-new-secret-0123', SECRET]);
		expect(await rotated.verify(await old.issue({id: 'p', tier: '', ttlSeconds: 60}))).not.toBeNull();
		expect(await old.verify(await rotated.issue({id: 'p', tier: '', ttlSeconds: 60}))).toBeNull();
	});
});

describe('config', () => {
	it('resolves secrets from env and files, never keeping the reference', () => {
		const raw = resolveSecrets(
			{
				aliases: {a: [{provider: 'x', baseUrl: 'https://x/v1/', model: 'm', apiKeyEnv: 'X_KEY', price: {input: 1, output: 2}}]},
				auth: {secretsFile: '/secrets'},
			},
			{env: {X_KEY: ' sk-123 \n'}, readFile: () => `${SECRET}\n${SECRET}x\n`},
		);
		const config = parseConfig(raw);
		expect(config.aliases.a![0]).toMatchObject({apiKey: 'sk-123', baseUrl: 'https://x/v1', id: 'x:m', userField: 'user'});
		expect(config.auth.secrets).toEqual([SECRET, `${SECRET}x`]);
		expect(config.hygiene.maxTokens).toBe(1200);
	});
	it('names the missing variable', () => {
		expect(() => resolveSecrets({apiKeyEnv: 'NOPE'}, {env: {}})).toThrow(/NOPE/);
		expect(() => resolveSecrets({apiKeyFile: '/x'}, {env: {}})).toThrow(/not available/);
	});
	it('wants a long secret', () => {
		expect(() => testConfig([{id: 'a', baseUrl: 'http://a'}], {auth: {secrets: ['short']}})).toThrow(/32/);
	});
});

describe('hygiene', () => {
	const config = testConfig([{id: 'a', baseUrl: 'http://a'}], {hygiene: {maxTokens: 1200, maxPromptChars: 1000}});
	it('caps max_tokens, sets it when absent, strips unknown fields', () => {
		const clean = cleanRequest(
			{model: 'game-default', messages: [{role: 'user', content: 'hi'}], max_tokens: 5000, user: 'x', logit_bias: {1: 2}, temperature: 0.3},
			config,
		);
		expect(clean).toMatchObject({alias: 'game-default', stream: false, body: {max_tokens: 1200, temperature: 0.3, stream: false}});
		expect('user' in (clean as {body: object}).body).toBe(false);
		expect('logit_bias' in (clean as {body: object}).body).toBe(false);
		expect('model' in (clean as {body: object}).body).toBe(false);
		expect(cleanRequest({model: 'game-default', messages: [{role: 'user', content: 'hi'}]}, config)).toMatchObject({body: {max_tokens: 1200}});
		expect(cleanRequest({model: 'game-default', messages: [{role: 'user', content: 'hi'}], max_completion_tokens: 300}, config)).toMatchObject({
			body: {max_tokens: 300},
		});
	});
	it('asks providers for usage when streaming', () => {
		expect(cleanRequest({model: 'game-default', messages: [{role: 'user', content: 'hi'}], stream: true}, config)).toMatchObject({
			stream: true,
			body: {stream_options: {include_usage: true}},
		});
	});
	it('refuses unknown aliases, oversized prompts and n > 1', () => {
		expect(cleanRequest({model: 'gpt-4', messages: [{role: 'user', content: 'x'}]}, config)).toMatchObject({status: 404, code: 'model_not_found'});
		expect(cleanRequest({model: 'game-default', messages: [{role: 'user', content: 'x'.repeat(2000)}]}, config)).toMatchObject({
			status: 413,
		});
		expect(cleanRequest({model: 'game-default', messages: [{role: 'user', content: 'x'}], n: 3}, config)).toMatchObject({status: 400});
		expect(cleanRequest({model: 'game-default', messages: []}, config)).toMatchObject({status: 400});
	});
	it('names the player field per route', () => {
		const [route] = testConfig([{id: 'ds', baseUrl: 'http://ds', userField: 'user_id'}]).aliases['game-default']!;
		expect(upstreamBody(route!, {messages: []}, 'hash')).toEqual({messages: [], model: 'model-ds', user_id: 'hash'});
	});
});

describe('breaker', () => {
	it('opens after repeated failures, half-opens after the cooldown', () => {
		let now = 0;
		const b = new Breakers(3, 1000, () => now);
		b.failure('a');
		b.failure('a');
		expect(b.isOpen('a')).toBe(false);
		b.failure('a');
		expect(b.isOpen('a')).toBe(true);
		now = 1001;
		expect(b.isOpen('a')).toBe(false);
		b.failure('a'); // the trial call fails: open again at once
		expect(b.isOpen('a')).toBe(true);
		now = 2100;
		b.success('a');
		b.failure('a');
		expect(b.isOpen('a')).toBe(false);
	});
	it('skips open routes, but tries all when all are open', () => {
		const b = new Breakers(1, 1000);
		const routes = testConfig([
			{id: 'a', baseUrl: 'http://a'},
			{id: 'b', baseUrl: 'http://b'},
		]).aliases['game-default']!;
		b.markDown('a', 1000);
		expect(candidateRoutes(routes, b).map((r) => r.id)).toEqual(['b']);
		b.failure('b');
		expect(candidateRoutes(routes, b).map((r) => r.id)).toEqual(['a', 'b']);
		b.markUp('a');
		expect(candidateRoutes(routes, b).map((r) => r.id)).toEqual(['a']);
	});
	it('a marked-down route stays down through a success', () => {
		const b = new Breakers(3, 1000);
		b.markDown('a', 1000);
		b.success('a');
		expect(b.isOpen('a')).toBe(true);
	});
});

describe('limits', () => {
	const none = {tokens: 0, costUsd: 0};
	const at = (iso: string) => {
		let now = Date.parse(iso);
		return {now: () => now, set: (s: string) => (now = Date.parse(s)), add: (ms: number) => (now += ms)};
	};

	it('requests per minute', () => {
		const clock = at('2026-11-27T10:00:00Z');
		const limits = new Limits({limits: {free: {requestsPerMinute: 2}}, budget: {}}, clock.now);
		const a = limits.admit({playerId: 'p', tier: 'free', estimate: none});
		const b = limits.admit({playerId: 'p', tier: 'free', estimate: none});
		expect(a.ok && b.ok).toBe(true);
		const c = limits.admit({playerId: 'p', tier: 'free', estimate: none});
		expect(c).toMatchObject({ok: false, denial: {code: 'rate_limited'}});
		expect(limits.admit({playerId: 'other', tier: 'free', estimate: none}).ok).toBe(true);
		clock.add(60_001);
		expect(limits.admit({playerId: 'p', tier: 'free', estimate: none}).ok).toBe(true);
	});

	it('concurrent requests, freed by settle', () => {
		const limits = new Limits({limits: {free: {concurrent: 1}}, budget: {}});
		const a = limits.admit({playerId: 'p', tier: 'free', estimate: none});
		expect(limits.admit({playerId: 'p', tier: 'free', estimate: none})).toMatchObject({ok: false, denial: {code: 'too_many_concurrent'}});
		if (a.ok) limits.settle(a.ticket, none);
		expect(limits.admit({playerId: 'p', tier: 'free', estimate: none}).ok).toBe(true);
	});

	it('tokens and cost per day, reset at UTC midnight', () => {
		const clock = at('2026-11-27T23:59:00Z');
		const limits = new Limits({limits: {free: {tokensPerDay: 10_000, costPerDayUsd: 1}}, budget: {}}, clock.now);
		const a = limits.admit({playerId: 'p', tier: 'free', estimate: {tokens: 100, costUsd: 0.01}});
		if (a.ok) limits.settle(a.ticket, {tokens: 10_000, costUsd: 0.01});
		expect(limits.admit({playerId: 'p', tier: 'free', estimate: {tokens: 100, costUsd: 0.01}})).toMatchObject({
			ok: false,
			denial: {code: 'daily_tokens_exhausted', retryAfterSeconds: 60},
		});
		clock.set('2026-11-28T00:00:01Z');
		const b = limits.admit({playerId: 'p', tier: 'free', estimate: {tokens: 100, costUsd: 0.01}});
		expect(b.ok).toBe(true);
		if (b.ok) limits.settle(b.ticket, {tokens: 1, costUsd: 1});
		expect(limits.admit({playerId: 'p', tier: 'free', estimate: none})).toMatchObject({ok: false, denial: {code: 'daily_cost_exhausted'}});
	});

	it('games per day count distinct game ids', () => {
		const limits = new Limits({limits: {free: {gamesPerDay: 2}}, budget: {}});
		for (const game of ['g1', 'g1', 'g2', 'g2', 'g1']) expect(limits.admit({playerId: 'p', tier: 'free', gameId: game, estimate: none}).ok).toBe(true);
		expect(limits.admit({playerId: 'p', tier: 'free', gameId: 'g3', estimate: none})).toMatchObject({
			ok: false,
			denial: {code: 'daily_games_exhausted'},
		});
		// requests without a game id are not counted as games
		expect(limits.admit({playerId: 'p', tier: 'free', estimate: none}).ok).toBe(true);
	});

	it('a tier without limits is unlimited', () => {
		const limits = new Limits({limits: {free: {requestsPerMinute: 0}}, budget: {}});
		expect(limits.admit({playerId: 'p', tier: 'premium', estimate: none}).ok).toBe(true);
		expect(limits.admit({playerId: 'p', tier: 'free', estimate: none}).ok).toBe(false);
	});

	it('the global daily and monthly budgets stop everyone', () => {
		const clock = at('2026-11-30T12:00:00Z');
		const limits = new Limits({limits: {}, budget: {dailyUsd: 1, monthlyUsd: 1.5}}, clock.now);
		const a = limits.admit({playerId: 'p1', tier: 'x', estimate: {tokens: 0, costUsd: 0.1}});
		if (a.ok) limits.settle(a.ticket, {tokens: 0, costUsd: 1});
		expect(limits.admit({playerId: 'p2', tier: 'x', estimate: {tokens: 0, costUsd: 0.1}})).toMatchObject({
			ok: false,
			denial: {code: 'global_budget_exhausted', retryAfterSeconds: 12 * 3600},
		});
		clock.set('2026-11-30T23:59:59Z');
		expect(limits.admit({playerId: 'p2', tier: 'x', estimate: none}).ok).toBe(false);
		clock.set('2026-12-01T00:00:01Z');
		expect(limits.admit({playerId: 'p2', tier: 'x', estimate: none}).ok).toBe(true);
	});

	it('monthly budget across days', () => {
		const clock = at('2026-11-10T12:00:00Z');
		const limits = new Limits({limits: {}, budget: {monthlyUsd: 1}}, clock.now);
		const a = limits.admit({playerId: 'p', tier: 'x', estimate: none});
		if (a.ok) limits.settle(a.ticket, {tokens: 0, costUsd: 1});
		clock.set('2026-11-11T12:00:00Z');
		expect(limits.admit({playerId: 'p', tier: 'x', estimate: none})).toMatchObject({ok: false, denial: {code: 'global_budget_exhausted'}});
	});

	it('in-flight estimates are held against the cap: N concurrent calls overshoot by at most their estimate error', () => {
		const cap = 1;
		const estimate = 0.03;
		const limits = new Limits({limits: {}, budget: {dailyUsd: cap}});
		const tickets: string[] = [];
		for (let i = 0; i < 1000; i++) {
			const a = limits.admit({playerId: `p${i % 7}`, tier: 'x', estimate: {tokens: 0, costUsd: estimate}});
			if (a.ok) tickets.push(a.ticket);
		}
		// only as many as fit under the cap are in flight
		expect(tickets.length).toBe(Math.floor(cap / estimate));
		// each costs its full estimate
		for (const t of tickets) limits.settle(t, {tokens: 0, costUsd: estimate});
		expect(limits.totals().dayCostUsd).toBeLessThanOrEqual(cap + 1e-9);
		expect(limits.totals().heldCostUsd).toBeCloseTo(0, 9);
	});

	it('settling replaces the estimate by the real cost, freeing headroom', () => {
		const limits = new Limits({limits: {}, budget: {dailyUsd: 1}});
		const a = limits.admit({playerId: 'p', tier: 'x', estimate: {tokens: 0, costUsd: 0.9}});
		expect(limits.admit({playerId: 'q', tier: 'x', estimate: {tokens: 0, costUsd: 0.2}}).ok).toBe(false);
		if (a.ok) limits.settle(a.ticket, {tokens: 0, costUsd: 0.1});
		expect(limits.admit({playerId: 'q', tier: 'x', estimate: {tokens: 0, costUsd: 0.2}}).ok).toBe(true);
	});

	it('seeds from persisted usage', () => {
		const clock = at('2026-11-27T10:00:00Z');
		const limits = new Limits({limits: {free: {gamesPerDay: 1}}, budget: {dailyUsd: 5}}, clock.now);
		limits.seed({day: '2026-11-27', month: '2026-11', dayCostUsd: 5, monthCostUsd: 7, players: [{player: 'p', tokens: 1, costUsd: 1, games: ['g']}]});
		expect(limits.totals()).toMatchObject({dayCostUsd: 5, monthCostUsd: 7});
		expect(limits.admit({playerId: 'p', tier: 'free', estimate: none})).toMatchObject({ok: false, denial: {code: 'global_budget_exhausted'}});
	});

	it('drops tickets that are never settled', () => {
		const clock = at('2026-11-27T10:00:00Z');
		const limits = new Limits({limits: {free: {concurrent: 1}}, budget: {}}, clock.now, 1000);
		expect(limits.admit({playerId: 'p', tier: 'free', estimate: none}).ok).toBe(true);
		clock.add(20_000);
		expect(limits.admit({playerId: 'p', tier: 'free', estimate: none}).ok).toBe(true);
	});

	it('limits anonymous mints per key per hour', () => {
		const clock = at('2026-11-27T10:00:00Z');
		const limits = new Limits({limits: {}, budget: {}}, clock.now);
		expect(limits.mint('ip', 2) && limits.mint('ip', 2)).toBe(true);
		expect(limits.mint('ip', 2)).toBe(false);
		clock.add(3_600_001);
		expect(limits.mint('ip', 2)).toBe(true);
	});
});
