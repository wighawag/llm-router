import {cloudflareTest} from '@cloudflare/vitest-plugin';
import {defineConfig} from 'vitest/config';

/** a config for the tests: the provider is mocked, limits are small enough to hit */
const TEST_CONFIG = {
	aliases: {
		'game-default': [
			{id: 'down', provider: 'down', baseUrl: 'https://down.test/v1', model: 'm-down', apiKeyEnv: 'DOWN_KEY', price: {input: 1, output: 1}},
			{id: 'up', provider: 'up', baseUrl: 'https://up.test/v1', model: 'm-up', apiKeyEnv: 'UP_KEY', price: {input: 0.2, output: 0.8}},
		],
	},
	auth: {secretsEnv: 'ROUTER_SECRET', adminTokenEnv: 'ADMIN_TOKEN', anonymous: {enabled: true, tier: 'trial', ttlSeconds: 3600, perIpPerHour: 5}},
	limits: {trial: {requestsPerMinute: 3}},
	budget: {dailyUsd: 10},
	cors: {origins: ['https://game.example']},
};

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: {configPath: './wrangler.toml'},
			miniflare: {
				bindings: {
					LLM_ROUTER_CONFIG: JSON.stringify(TEST_CONFIG),
					ROUTER_SECRET: 'worker-test-secret-worker-test-secret-0',
					ADMIN_TOKEN: 'worker-admin',
					DOWN_KEY: 'sk-down',
					UP_KEY: 'sk-up',
				},
			},
		}),
	],
	test: {include: ['test/**/*.test.ts']},
});
