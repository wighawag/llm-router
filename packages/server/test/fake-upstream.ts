import {createServer, type IncomingMessage, type Server, type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';

/**
 * A fake OpenAI-compatible provider. The first path segment picks a behaviour,
 * so each route of a test config can point at a differently broken provider:
 * `http://127.0.0.1:<port>/<mode>/v1`.
 *
 * Modes: ok, fail500, fail429, bad400, hang, slow (answers after 200 ms),
 * error200 (200 with an error body), stream-break (two chunks then a reset),
 * empty-stream, billed (ok, with OpenRouter's `usage.cost` of $0.50).
 */
export type FakeCall = {mode: string; body: Record<string, unknown>; headers: IncomingMessage['headers']};

export type FakeUpstream = {
	port: number;
	url: (mode: string) => string;
	calls: FakeCall[];
	callsTo: (mode: string) => number;
	close: () => Promise<void>;
};

export const USAGE = {prompt_tokens: 3300, completion_tokens: 900, prompt_tokens_details: {cached_tokens: 1000}};

function readBody(req: IncomingMessage): Promise<string> {
	return new Promise((resolve) => {
		let data = '';
		req.on('data', (chunk) => (data += chunk));
		req.on('end', () => resolve(data));
	});
}

function completion(model: string, content: string, billed: boolean) {
	return {
		id: 'chatcmpl-fake',
		object: 'chat.completion',
		created: 1,
		model,
		choices: [{index: 0, message: {role: 'assistant', content}, finish_reason: 'stop'}],
		usage: billed ? {...USAGE, cost: 0.5} : USAGE,
	};
}

function sse(res: ServerResponse, event: unknown) {
	res.write(`data: ${JSON.stringify(event)}\n\n`);
}

export async function startFakeUpstream(): Promise<FakeUpstream> {
	const calls: FakeCall[] = [];
	const hanging = new Set<ServerResponse>();
	const server: Server = createServer(async (req, res) => {
		const mode = (req.url ?? '/').split('/')[1] ?? 'ok';
		const text = await readBody(req);
		let body: Record<string, unknown> = {};
		try {
			body = JSON.parse(text);
		} catch {
			// not JSON
		}
		calls.push({mode, body, headers: req.headers});
		const model = String(body.model);
		const stream = body.stream === true;
		if (mode === 'fail500') return res.writeHead(500, {'content-type': 'application/json'}).end('{"error":{"message":"boom"}}');
		if (mode === 'fail429') return res.writeHead(429, {'content-type': 'application/json'}).end('{"error":{"message":"slow down"}}');
		if (mode === 'bad400') return res.writeHead(400, {'content-type': 'application/json'}).end('{"error":{"message":"bad schema"}}');
		if (mode === 'error200') return res.writeHead(200, {'content-type': 'application/json'}).end('{"error":{"message":"overloaded"}}');
		if (mode === 'hang') {
			hanging.add(res);
			res.on('close', () => hanging.delete(res));
			return;
		}
		if (mode === 'slow') await new Promise((r) => setTimeout(r, 200));
		if (!stream) {
			res.writeHead(200, {'content-type': 'application/json'});
			return res.end(JSON.stringify(completion(model, `hello from ${mode}`, mode === 'billed')));
		}
		res.writeHead(200, {'content-type': 'text/event-stream'});
		if (mode === 'empty-stream') return res.end();
		const base = {id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 1, model};
		sse(res, {...base, choices: [{index: 0, delta: {role: 'assistant', content: 'hel'}}]});
		sse(res, {...base, choices: [{index: 0, delta: {content: 'lo'}}]});
		if (mode === 'stream-break') {
			await new Promise((r) => setTimeout(r, 20));
			res.socket?.destroy();
			return;
		}
		sse(res, {...base, choices: [{index: 0, delta: {}, finish_reason: 'stop'}]});
		const options = body.stream_options as {include_usage?: boolean} | undefined;
		if (options?.include_usage) sse(res, {...base, choices: [], usage: USAGE});
		res.end('data: [DONE]\n\n');
	});
	server.keepAliveTimeout = 1000;
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const port = (server.address() as AddressInfo).port;
	return {
		port,
		url: (mode) => `http://127.0.0.1:${port}/${mode}/v1`,
		calls,
		callsTo: (mode) => calls.filter((c) => c.mode === mode).length,
		close: () =>
			new Promise<void>((resolve) => {
				for (const res of hanging) res.socket?.destroy();
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

/** a port nothing listens on, for connection-refused routes */
export async function closedPort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const port = (server.address() as AddressInfo).port;
	await new Promise<void>((resolve) => server.close(() => resolve()));
	return port;
}
