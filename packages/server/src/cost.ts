import {WEEKDAYS, type Price, type Rates} from './config.js';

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

function minutes(hhmm: string): number {
	return Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
}

/** the rates in force at `atMs` */
export function ratesAt(price: Price, atMs: number): Rates {
	if (!price.windows?.length) return price;
	const d = new Date(atMs);
	const day = WEEKDAYS[d.getUTCDay()]!;
	const now = d.getUTCHours() * 60 + d.getUTCMinutes();
	for (const w of price.windows) {
		if (w.days && !w.days.includes(day)) continue;
		const start = minutes(w.start);
		const end = minutes(w.end);
		const inside = end > start ? now >= start && now < end : now >= start || now < end;
		if (inside) return w;
	}
	return price;
}

/** every rate the price may charge, for a worst-case estimate */
export function allRates(price: Price): Rates[] {
	return [price, ...(price.windows ?? [])];
}

/** USD for one call, from its usage and the route's per-million prices at the time it started */
export function costOf(usage: Usage, price: Price, atMs: number = Date.now()): number {
	const rates = ratesAt(price, atMs);
	const uncached = usage.promptTokens - usage.cachedTokens;
	return (
		(uncached * rates.input + usage.cachedTokens * (rates.cachedInput ?? rates.input) + usage.completionTokens * rates.output) / 1e6
	);
}
