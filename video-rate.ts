// Measure *growth* in end-to-end delay, not wall-clock latency. Sender and
// viewer monotonic clocks have unrelated origins.
export class DelayMeter {
	private best = Infinity;
	private bestAt = 0;
	private peak?: number;
	sample(senderMs: number, now: number) {
		const delta = now - senderMs;
		if (delta < this.best || now - this.bestAt >= 60000) {
			this.best = delta;
			this.bestAt = now;
		}
		this.peak = Math.max(this.peak ?? 0, delta - this.best);
	}
	read() {
		if (this.peak === undefined) return;
		const lag = Math.min(60000, Math.round(this.peak));
		this.peak = undefined;
		return lag;
	}
}

const rates = [500_000, 900_000, 1_500_000, 2_500_000, 4_000_000, 6_000_000];
export class VideoRate {
	private level = 3;
	private goodSince?: number;
	private lastChange = -Infinity;
	get bitrate() {
		return rates[this.level];
	}
	feedback(lag: number | undefined, now: number) {
		if (lag === undefined) {
			this.goodSince = undefined;
			return;
		}
		if (lag >= 100 && this.level > 0 && now - this.lastChange >= 500) {
			this.level--;
			this.lastChange = now;
			this.goodSince = undefined;
		} else if (lag > 30) {
			this.goodSince = undefined;
		} else if (this.goodSince === undefined) {
			this.goodSince = now;
		} else if (this.level < rates.length - 1 && now - this.goodSince >= 4000) {
			this.level++;
			this.lastChange = now;
			this.goodSince = undefined;
		}
	}
}
