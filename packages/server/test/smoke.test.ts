/**
 * Opt-in smoke test against a real provider (OpenRouter), through the whole
 * router: one plain call, one streamed call, one forced failover.
 *
 *   LLM_ROUTER_SMOKE=1 OPENROUTER_API_KEY=$(cat ~/.config/openrouter/key) pnpm vitest run test/smoke.test.ts
 *
 * Costs a few hundredths of a cent. The route is pinned to one OpenRouter
 * endpoint so its prices are known, and the router's own cost is checked
 * against the `usage.cost` OpenRouter reports.
 */
import {describe, expect, it} from 'vitest';
import {closedPort} from './fake-upstream.js';
import {harness} from './harness.js';
import {SECRET, ADMIN} from './harness.js';
import {parseConfig} from '../src/index.js';

const key = process.env.OPENROUTER_API_KEY;
const enabled = process.env.LLM_ROUTER_SMOKE === '1' && !!key;

/** OpenRouter's Cloudflare endpoint for this model, prices as listed on 2026-11-27 */
export const OPENROUTER_ROUTE = {
	id: 'openrouter',
	provider: 'openrouter',
	baseUrl: 'https://openrouter.ai/api/v1',
	model: 'deepseek/deepseek-v4.1-flash-1017',
	price: {input: 0.075, output: 0.3, cachedInput: 0.003},
	extraBody: {provider: {order: ['cloudflare'], allow_fallbacks: false}, usage: {include: true}},
};

describe.skipIf(!enabled)('smoke: OpenRouter through the router', () => {
	it('answers plain and streamed calls, fails over from a dead route, and accounts within 5% of OpenRouter', async () => {
		const dead = await closedPort();
		const config = parseConfig({
			aliases: {
				'game-default': [
					{id: 'dead', provider: 'dead', baseUrl: `http://127.0.0.1:${dead}/v1`, model: 'x', price: {input: 1, output: 1}},
					{...OPENROUTER_ROUTE, apiKey: key},
				],
			},
			auth: {secrets: [SECRET], adminToken: ADMIN},
			upstream: {timeoutMs: 30000, totalTimeoutMs: 60000},
		});
		const h = await harness(config);
		const messages = [{role: 'user', content: 'Reply with the single word: pong'}];

		const plain = await h.chat({model: 'game-default', messages, max_tokens: 50, reasoning_effort: 'none'}, {headers: {'x-game-id': 'smoke'}});
		const plainText = await plain.text();
		expect(plain.status, plainText).toBe(200);
		expect(plainText.toLowerCase()).toContain('pong');

		const streamed = await h.chat({model: 'game-default', messages, max_tokens: 50, stream: true, reasoning_effort: 'none'}, {headers: {'x-game-id': 'smoke'}});
		const streamText = await streamed.text();
		expect(streamed.status).toBe(200);
		expect(streamText).toContain('data:');
		expect(streamText).toContain('[DONE]');

		await h.settle();
		const game = await h.store.gameCost('smoke');
		console.log('smoke game', game);
		expect(game.requests).toBe(2);
		expect(game.failovers).toBeGreaterThanOrEqual(1);
		expect(game.providerCostUsd).not.toBeNull();
		expect(Math.abs(game.costUsd - game.providerCostUsd!)).toBeLessThanOrEqual(0.05 * game.providerCostUsd! + 1e-9);
	}, 120_000);
});
