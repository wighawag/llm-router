import type {Config} from './config.js';

/** body fields passed on to providers; anything else is dropped */
const ALLOWED_FIELDS = new Set([
	'model',
	'messages',
	'stream',
	'stream_options',
	'temperature',
	'top_p',
	'max_tokens',
	'stop',
	'tools',
	'tool_choice',
	'parallel_tool_calls',
	'response_format',
	'reasoning_effort',
	'seed',
	'presence_penalty',
	'frequency_penalty',
]);

export type CleanRequest = {
	alias: string;
	stream: boolean;
	/** the body without `model` and without the player id field: routes add those */
	body: Record<string, unknown>;
	promptChars: number;
};

export type HygieneError = {status: number; code: string; message: string};

/**
 * Validates and trims a chat completion request: a configured alias only,
 * `max_tokens` capped (and set when absent), a bounded prompt, only fields a
 * provider needs, one choice.
 */
export function cleanRequest(input: unknown, config: Pick<Config, 'aliases' | 'hygiene'>): CleanRequest | HygieneError {
	if (typeof input !== 'object' || input === null || Array.isArray(input))
		return {status: 400, code: 'invalid_request', message: 'The body must be a JSON object.'};
	const raw = input as Record<string, unknown>;
	const alias = raw.model;
	if (typeof alias !== 'string' || !Object.hasOwn(config.aliases, alias))
		return {
			status: 404,
			code: 'model_not_found',
			message: `Unknown model. Available: ${Object.keys(config.aliases).join(', ')}.`,
		};
	if (!Array.isArray(raw.messages) || raw.messages.length === 0)
		return {status: 400, code: 'invalid_request', message: '`messages` must be a non-empty array.'};
	if (raw.n !== undefined && raw.n !== 1) return {status: 400, code: 'invalid_request', message: 'Only n = 1 is supported.'};

	const promptChars = JSON.stringify(raw.messages).length + (raw.tools === undefined ? 0 : JSON.stringify(raw.tools).length);
	if (promptChars > config.hygiene.maxPromptChars)
		return {status: 413, code: 'prompt_too_large', message: `The prompt is too large (${promptChars} > ${config.hygiene.maxPromptChars} characters).`};

	const body: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(raw)) if (ALLOWED_FIELDS.has(key) && key !== 'model') body[key] = value;

	const asked = raw.max_tokens ?? raw.max_completion_tokens;
	const cap = config.hygiene.maxTokens;
	body.max_tokens = typeof asked === 'number' && Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), cap) : cap;

	const stream = raw.stream === true;
	if (stream) body.stream_options = {include_usage: true};
	else delete body.stream_options;
	body.stream = stream;
	return {alias, stream, body, promptChars};
}

export function isHygieneError(value: CleanRequest | HygieneError): value is HygieneError {
	return 'status' in value;
}
