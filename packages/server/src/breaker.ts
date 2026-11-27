/**
 * Per-route circuit breaker: after `failures` consecutive failures a route is
 * skipped for `cooldownMs`; then it is tried again (half-open), and one more
 * failure opens it again at once. A route can also be marked down by hand.
 */
export class Breakers {
	private state = new Map<string, {failures: number; openUntil: number; forced: boolean}>();

	constructor(
		private readonly failures: number,
		private readonly cooldownMs: number,
		private readonly now: () => number = Date.now,
	) {}

	private get(id: string) {
		let s = this.state.get(id);
		if (!s) {
			s = {failures: 0, openUntil: 0, forced: false};
			this.state.set(id, s);
		}
		return s;
	}

	isOpen(id: string): boolean {
		const s = this.state.get(id);
		return !!s && s.openUntil > this.now();
	}

	success(id: string): void {
		const s = this.get(id);
		if (s.forced && s.openUntil > this.now()) return;
		s.failures = 0;
		s.openUntil = 0;
		s.forced = false;
	}

	failure(id: string): void {
		const s = this.get(id);
		s.failures++;
		if (s.failures >= this.failures) s.openUntil = Math.max(s.openUntil, this.now() + this.cooldownMs);
	}

	/** mark a route down for `ms` (operator action, or a test of failover) */
	markDown(id: string, ms: number): void {
		const s = this.get(id);
		s.openUntil = this.now() + ms;
		s.forced = true;
	}

	markUp(id: string): void {
		this.state.delete(id);
	}

	snapshot(): Record<string, {failures: number; openForMs: number; forced: boolean}> {
		const out: Record<string, {failures: number; openForMs: number; forced: boolean}> = {};
		for (const [id, s] of this.state) out[id] = {failures: s.failures, openForMs: Math.max(0, s.openUntil - this.now()), forced: s.forced};
		return out;
	}
}
