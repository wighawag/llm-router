import {ConfigError} from './config.js';

/** fields that hold secrets: each may instead be given as `<field>Env` (an environment variable name) or `<field>File` (a path) */
const SECRET_FIELDS = new Set(['apiKey', 'secrets', 'adminToken', 'userHashSalt']);

export type SecretSources = {
	env: Record<string, unknown>;
	/** reads a secret file; absent on platforms without a file system (Workers), where `*File` is an error */
	readFile?: (path: string) => string;
};

/**
 * Replaces `<field>Env` / `<field>File` references in a raw config by the
 * secret they point to, so the config file itself never holds a key.
 * Several secrets in one variable or file (`secrets`, for rotation) are comma
 * or newline separated.
 */
export function resolveSecrets(value: unknown, sources: SecretSources, where = 'config'): unknown {
	if (Array.isArray(value)) return value.map((v, i) => resolveSecrets(v, sources, `${where}[${i}]`));
	if (typeof value !== 'object' || value === null) return value;
	const out: Record<string, unknown> = {};
	for (const [key, v] of Object.entries(value)) {
		const field = key.replace(/(Env|File)$/, '');
		if (field !== key && SECRET_FIELDS.has(field)) {
			if (typeof v !== 'string') throw new ConfigError(`${where}.${key}: expected a string`);
			let secret: string;
			if (key.endsWith('Env')) {
				const fromEnv = sources.env[v];
				if (typeof fromEnv !== 'string' || !fromEnv) throw new ConfigError(`${where}.${key}: environment variable ${v} is not set`);
				secret = fromEnv.trim();
			} else {
				if (!sources.readFile) throw new ConfigError(`${where}.${key}: secret files are not available on this platform, use ${field}Env`);
				try {
					secret = sources.readFile(v).trim();
				} catch {
					throw new ConfigError(`${where}.${key}: cannot read ${v}`);
				}
			}
			out[field] = field === 'secrets' ? secret.split(/[,\n]/).map((s) => s.trim()).filter(Boolean) : secret;
			continue;
		}
		out[key] = resolveSecrets(v, sources, `${where}.${key}`);
	}
	return out;
}
