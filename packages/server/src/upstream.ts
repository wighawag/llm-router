import type {Route} from './config.js';
import type {Breakers} from './breaker.js';
import type {Attempt} from './store.js';

/** upstream statuses that are the player's fault: returned as they are, no failover */
const CLIENT_ERRORS = new Set([400, 413, 422]);

export type CallOptions = {
	routes: Route[];
	/** the cleaned body, without `model` and the player field */
	body: Record<string, unknown>;
	stream: boolean;
	/** hashed player id for the provider's abuse handling */
	user: string;
	breakers: Breakers;
	timeoutMs: number;
	totalTimeoutMs: number;
	/** aborted when the player goes away */
	signal?: AbortSignal;
	fetch: typeof fetch;
	now: () => number;
};

export type Committed =
	| {kind: 'json'; route: Route; text: string; json: Record<string, unknown>; attempts: Attempt[]; done: () => void}
	| {
			kind: 'stream';
			route: Route;
			first: Uint8Array;
			reader: ReadableStreamDefaultReader<Uint8Array>;
			attempts: Attempt[];
			/** stop the timers and abort the upstream call if still open */
			done: () => void;
	  };

export type Failed =
	| {kind: 'client_error'; route: Route; status: number; text: string; attempts: Attempt[]}
	| {kind: 'unavailable'; attempts: Attempt[]; error: string}
	| {kind: 'client_aborted'; attempts: Attempt[]};

export function upstreamBody(route: Route, body: Record<string, unknown>, user: string): Record<string, unknown> {
	const out: Record<string, unknown> = {...route.extraBody, ...body, model: route.model};
	if (route.userField !== 'none') out[route.userField] = user;
	return out;
}

/** the routes to try, in order: those with an open breaker are skipped, unless every one is open */
export function candidateRoutes(routes: Route[], breakers: Breakers): Route[] {
	const closed = routes.filter((r) => !breakers.isOpen(r.id));
	return closed.length ? closed : routes;
}

function short(text: string): string {
	return text.replace(/\s+/g, ' ').slice(0, 300);
}

/**
 * Tries the alias's routes in order until one answers. A route fails over on
 * a connection error, a timeout, or any non-2xx status but 400/413/422 (those
 * are the request's fault and go back to the player). Nothing reaches the
 * player before a route is committed: a full JSON body when not streaming,
 * the first chunk of the body when streaming. After that there is no retry.
 */
export async function callRoutes(options: CallOptions): Promise<Committed | Failed> {
	const attempts: Attempt[] = [];
	let lastError = 'no route';
	for (const route of candidateRoutes(options.routes, options.breakers)) {
		if (options.signal?.aborted) return {kind: 'client_aborted', attempts};
		const started = options.now();
		const controller = new AbortController();
		let reason: 'timeout' | 'client' | undefined;
		const onClientAbort = () => {
			reason ??= 'client';
			controller.abort();
		};
		options.signal?.addEventListener('abort', onClientAbort, {once: true});
		const firstByteTimer = setTimeout(() => {
			reason ??= 'timeout';
			controller.abort();
		}, options.timeoutMs);
		const totalTimer = setTimeout(() => {
			reason ??= 'timeout';
			controller.abort();
		}, options.totalTimeoutMs);
		const done = () => {
			clearTimeout(firstByteTimer);
			clearTimeout(totalTimer);
			options.signal?.removeEventListener('abort', onClientAbort);
			controller.abort();
		};
		const fail = (error: string, status?: number) => {
			done();
			attempts.push({route: route.id, ok: false, status, error, latencyMs: options.now() - started});
			options.breakers.failure(route.id);
			lastError = `${route.id}: ${error}`;
		};
		try {
			const response = await options.fetch(`${route.baseUrl}/chat/completions`, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					accept: options.stream ? 'text/event-stream' : 'application/json',
					...route.headers,
					...(route.apiKey ? {authorization: `Bearer ${route.apiKey}`} : {}),
				},
				body: JSON.stringify(upstreamBody(route, options.body, options.user)),
				signal: controller.signal,
			});
			if (!response.ok) {
				const text = await response.text().catch(() => '');
				if (CLIENT_ERRORS.has(response.status)) {
					done();
					attempts.push({route: route.id, ok: false, status: response.status, error: short(text), latencyMs: options.now() - started});
					return {kind: 'client_error', route, status: response.status, text, attempts};
				}
				fail(`HTTP ${response.status} ${short(text)}`, response.status);
				continue;
			}
			if (!options.stream) {
				const text = await response.text();
				let json: unknown;
				try {
					json = JSON.parse(text);
				} catch {
					fail('invalid JSON body', response.status);
					continue;
				}
				if (typeof json !== 'object' || json === null || 'error' in json) {
					// some providers answer 200 with an error object
					fail(`error body ${short(text)}`, response.status);
					continue;
				}
				done();
				attempts.push({route: route.id, ok: true, status: response.status, latencyMs: options.now() - started});
				options.breakers.success(route.id);
				return {kind: 'json', route, text, json: json as Record<string, unknown>, attempts, done: () => {}};
			}
			if (!response.body) {
				fail('empty stream body', response.status);
				continue;
			}
			const reader = response.body.getReader();
			const first = await reader.read();
			if (first.done || !first.value?.length) {
				reader.cancel().catch(() => {});
				fail('stream ended before any byte', response.status);
				continue;
			}
			clearTimeout(firstByteTimer);
			attempts.push({route: route.id, ok: true, status: response.status, latencyMs: options.now() - started});
			options.breakers.success(route.id);
			return {kind: 'stream', route, first: first.value, reader, attempts, done};
		} catch (error) {
			if (reason === 'client') {
				done();
				attempts.push({route: route.id, ok: false, error: 'client aborted', latencyMs: options.now() - started});
				return {kind: 'client_aborted', attempts};
			}
			fail(reason === 'timeout' ? 'timeout' : `connection error: ${short((error as Error)?.message ?? String(error))}`);
		}
	}
	return {kind: 'unavailable', attempts, error: lastError};
}
