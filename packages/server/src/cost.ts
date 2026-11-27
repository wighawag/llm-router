import type {Price} from './config.js';

export type Usage = {
	promptTokens: number;
	completionTokens: number;
	/** prompt tokens served from the provider's cache (part of promptTokens) */
	cachedTokens: number;
	/** what the provider itself says the call cost, when it says (OpenRouter's `usage.cost`) */
	providerCostUsd?: number;
};

function count(value: unknown): number {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Reads an OpenAI-style `usage` object. Cached prompt tokens come as
 * `prompt_tokens_details.cached_tokens` (OpenAI, OpenRouter, DeepInfra) or
 * `prompt_cache_hit_tokens` (DeepSeek).
 */
export function parseUsage(usage: unknown): Usage | null {
	if (typeof usage !== 'object' || usage === null) return null;
	const u = usage as Record<string, unknown>;
	const details = (typeof u.prompt_tokens_details === 'object' && u.prompt_tokens_details) as Record<string, unknown> | false;
	const promptTokens = count(u.prompt_tokens);
	const cached = Math.min(promptTokens, count(details ? details.cached_tokens : undefined) || count(u.prompt_cache_hit_tokens));
	const result: Usage = {promptTokens, completionTokens: count(u.completion_tokens), cachedTokens: cached};
	if (typeof u.cost === 'number' && Number.isFinite(u.cost)) result.providerCostUsd = u.cost;
	return result;
}

/** USD for one call, from its usage and the route's per-million prices */
export function costOf(usage: Usage, price: Price): number {
	const uncached = usage.promptTokens - usage.cachedTokens;
	return (
		(uncached * price.input + usage.cachedTokens * (price.cachedInput ?? price.input) + usage.completionTokens * price.output) / 1e6
	);
}
