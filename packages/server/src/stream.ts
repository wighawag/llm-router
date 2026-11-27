import {parseUsage, type Usage} from './cost.js';

export type StreamEnd = {
	outcome: 'ok' | 'stream_failed' | 'client_aborted';
	usage: Usage | null;
	/** characters of generated text seen, to estimate tokens when no usage came */
	generatedChars: number;
	error?: string;
};

/** watches SSE `data:` lines go by for the usage chunk and the generated text */
class SseWatcher {
	private buffer = '';
	private decoder = new TextDecoder();
	usage: Usage | null = null;
	generatedChars = 0;

	push(chunk: Uint8Array): void {
		this.buffer += this.decoder.decode(chunk, {stream: true});
		let newline: number;
		while ((newline = this.buffer.indexOf('\n')) >= 0) {
			const line = this.buffer.slice(0, newline).trim();
			this.buffer = this.buffer.slice(newline + 1);
			if (!line.startsWith('data:')) continue;
			const data = line.slice(5).trim();
			if (!data || data === '[DONE]') continue;
			let event: {usage?: unknown; choices?: Array<{delta?: Record<string, unknown>}>};
			try {
				event = JSON.parse(data);
			} catch {
				continue;
			}
			if (event.usage) this.usage = parseUsage(event.usage) ?? this.usage;
			for (const choice of event.choices ?? []) {
				const delta = choice.delta ?? {};
				for (const key of ['content', 'reasoning_content', 'reasoning'])
					if (typeof delta[key] === 'string') this.generatedChars += (delta[key] as string).length;
				if (Array.isArray(delta.tool_calls))
					for (const call of delta.tool_calls as Array<{function?: {arguments?: unknown}}>)
						if (typeof call.function?.arguments === 'string') this.generatedChars += call.function.arguments.length;
			}
		}
	}
}

const encoder = new TextEncoder();

/**
 * Relays an upstream SSE body to the player, byte for byte, from its first
 * chunk on. A failure after that cannot fail over (the player already has
 * output), so it ends the stream with an OpenAI-style error event.
 * `onEnd` is called exactly once.
 */
export function relayStream(
	first: Uint8Array,
	reader: ReadableStreamDefaultReader<Uint8Array>,
	onEnd: (end: StreamEnd) => void,
): ReadableStream<Uint8Array> {
	const watcher = new SseWatcher();
	let ended = false;
	const end = (outcome: StreamEnd['outcome'], error?: string) => {
		if (ended) return;
		ended = true;
		onEnd({outcome, usage: watcher.usage, generatedChars: watcher.generatedChars, error});
	};
	return new ReadableStream<Uint8Array>({
		start(controller) {
			watcher.push(first);
			controller.enqueue(first);
		},
		async pull(controller) {
			try {
				const {done, value} = await reader.read();
				if (done) {
					controller.close();
					end('ok');
					return;
				}
				watcher.push(value);
				controller.enqueue(value);
			} catch (error) {
				const message = (error as Error)?.message ?? String(error);
				try {
					controller.enqueue(
						encoder.encode(
							`\n\ndata: ${JSON.stringify({error: {message: 'The provider stream broke off.', type: 'upstream_error', code: 'upstream_stream_failed'}})}\n\n`,
						),
					);
					controller.close();
				} catch {
					// the player is gone too
				}
				end('stream_failed', message.slice(0, 300));
			}
		},
		cancel() {
			reader.cancel().catch(() => {});
			end('client_aborted');
		},
	});
}
