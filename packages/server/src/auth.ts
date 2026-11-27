/**
 * Player tokens: `v1.<payload>.<signature>`, where payload is base64url JSON
 * `{sub, tier, exp}` and signature is base64url HMAC-SHA256 over `v1.<payload>`.
 * Web Crypto only, so it runs on Node and Workers alike.
 *
 * Issuing is pluggable: anything that implements `TokenVerifier` can replace
 * this (a game backend's JWT, a session lookup); the router only needs a
 * player id and a tier out of a bearer string.
 */

export type Player = {id: string; tier: string; exp: number};

export interface TokenVerifier {
	verify(token: string): Promise<Player | null>;
}

const encoder = new TextEncoder();

export function base64url(bytes: Uint8Array): string {
	let binary = '';
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> | null {
	if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
	try {
		const binary = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
		return bytes;
	} catch {
		return null;
	}
}

async function hmacKey(secret: string): Promise<CryptoKey> {
	return crypto.subtle.importKey('raw', encoder.encode(secret), {name: 'HMAC', hash: 'SHA-256'}, false, ['sign', 'verify']);
}

export async function sha256Hex(text: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
	return Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
}

export class HmacTokens implements TokenVerifier {
	private keys: Promise<CryptoKey[]>;
	private now: () => number;

	/** `secrets[0]` signs; every secret verifies, so a new secret can be rolled in before the old one is dropped */
	constructor(secrets: string[], now: () => number = Date.now) {
		if (secrets.length === 0) throw new Error('HmacTokens: no secret');
		this.keys = Promise.all(secrets.map(hmacKey));
		this.now = now;
	}

	async issue(player: {id: string; tier: string; ttlSeconds: number}): Promise<string> {
		const payload = base64url(
			encoder.encode(JSON.stringify({sub: player.id, tier: player.tier, exp: Math.floor(this.now() / 1000) + player.ttlSeconds})),
		);
		const [key] = await this.keys;
		const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key!, encoder.encode(`v1.${payload}`)));
		return `v1.${payload}.${base64url(signature)}`;
	}

	async verify(token: string): Promise<Player | null> {
		const parts = token.split('.');
		if (parts.length !== 3 || parts[0] !== 'v1') return null;
		const signature = fromBase64url(parts[2]!);
		const payloadBytes = fromBase64url(parts[1]!);
		if (!signature || !payloadBytes) return null;
		const signed = encoder.encode(`v1.${parts[1]}`);
		let valid = false;
		for (const key of await this.keys) {
			// crypto.subtle.verify compares in constant time
			if (await crypto.subtle.verify('HMAC', key, signature, signed)) {
				valid = true;
				break;
			}
		}
		if (!valid) return null;
		let payload: {sub?: unknown; tier?: unknown; exp?: unknown};
		try {
			payload = JSON.parse(new TextDecoder().decode(payloadBytes));
		} catch {
			return null;
		}
		if (typeof payload.sub !== 'string' || !payload.sub || typeof payload.exp !== 'number') return null;
		if (payload.exp * 1000 <= this.now()) return null;
		return {id: payload.sub, tier: typeof payload.tier === 'string' && payload.tier ? payload.tier : '', exp: payload.exp};
	}
}
