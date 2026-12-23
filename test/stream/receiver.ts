export type Mode = "poll" | "event" | "canvas" | "retina" | "moq";

declare global {
	interface Window {
		press(): Promise<void>;
		startMotion(): void;
		stopMotion(): { frames: number; keys: string; width: number; height: number; rows: string };
	}
}

// Runs in an isolated receiver page. Measure distinct images available at
// animation ticks, not HTTP replies, decodes or physical monitor refreshes.
export async function receive({ mode, reference, duration }: { mode: Mode; reference: string; duration: number }) {
	const eventDriven = mode !== "poll";
	const scale = mode === "retina" ? 2 : 1;
	const bitmap = mode === "canvas" || mode === "retina" || mode === "moq";
	const surface = bitmap ? document.createElement("canvas") : new Image();
	surface.width = 800 * scale;
	surface.height = 600 * scale;
	surface.style.width = "800px";
	surface.style.height = "600px";
	document.body.append(surface);
	const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
	const nextFrame = () => new Promise(requestAnimationFrame);
	let done = false;
	let received = 0;
	let bytes = 0;
	let failure: unknown;
	async function pump() {
		if (mode === "moq" && surface instanceof HTMLCanvasElement) {
			await window.video(
				surface,
				(size) => {
					if (size === undefined) received++;
					else bytes += size;
				},
				() => done,
			);
			return;
		}
		// Mirror the pane's single in-flight state request and 30/5 Hz pacing.
		let revision = 0;
		let activeUntil = 0;
		while (!done) {
			const start = performance.now();
			const response = await fetch(`/frame?since=${revision}`);
			if (!response.ok) throw new Error(`Frame request: ${response.status}`);
			if (response.status !== 204) {
				revision = Number(response.headers.get("revision"));
				const blob = await response.blob();
				bytes += blob.size;
				if (surface instanceof HTMLCanvasElement) {
					const image = await createImageBitmap(blob);
					try {
						if (image.width !== surface.width || image.height !== surface.height)
							throw new Error("Wrong bitmap size");
						surface.getContext("2d")!.drawImage(image, 0, 0);
					} finally {
						image.close();
					}
				} else {
					const url = URL.createObjectURL(blob);
					try {
						surface.src = url;
						await surface.decode();
						if (surface.naturalWidth !== surface.width || surface.naturalHeight !== surface.height)
							throw new Error("Wrong image size");
					} finally {
						URL.revokeObjectURL(url);
					}
				}
				received++;
				activeUntil = performance.now() + 300;
			}
			if (!eventDriven)
				await sleep(Math.max(0, start + (performance.now() < activeUntil ? 1000 / 30 : 200) - performance.now()));
		}
	}
	const task = pump().catch((error) => {
		failure = error;
	});
	const deadline = performance.now() + 8000;
	while (!received) {
		if (failure) throw failure;
		if (performance.now() > deadline) throw new Error("First frame timed out");
		await nextFrame();
	}
	const lossless = new Image();
	lossless.src = `data:image/png;base64,${reference}`;
	await lossless.decode();
	const canvas = document.createElement("canvas");
	canvas.width = 1600;
	canvas.height = 1200;
	const g = canvas.getContext("2d", { willReadFrequently: true })!;
	function quality(image: CanvasImageSource, offset = 0) {
		// The rows move up by one CSS pixel per source tick. Align the
		// lossless 2x crop to the marker the receiver actually saw.
		const height = offset ? 680 : 1100;
		g.drawImage(lossless, 0, 0);
		const a = g.getImageData(40, 70 + 2 * offset, 1260, height).data;
		g.drawImage(image, 0, 0, 1600, 1200);
		const b = g.getImageData(40, 70, 1260, height).data;
		let error = 0;
		for (let i = 0; i < a.length; i++) if (i % 4 !== 3) error += (a[i] - b[i]) ** 2;
		return 10 * Math.log10(255 ** 2 / (error / (a.length * 0.75)));
	}
	const psnr = quality(surface);
	const still = canvas.toDataURL("image/png");
	// Sample one line through the centres of twelve 16 CSS pixel markers.
	const snapshot = document.createElement("canvas");
	snapshot.width = surface.width;
	snapshot.height = surface.height;
	const row = document.createElement("canvas");
	row.width = 192;
	row.height = 1;
	const scan = row.getContext("2d", { willReadFrequently: true })!;
	function sample() {
		scan.drawImage(surface, 0, 16 * scale, 192 * scale, 1, 0, 0, 192, 1);
		const line = scan.getImageData(0, 0, 192, 1).data;
		let value = 0;
		for (let i = 0; i < 12; i++) if (line[(i * 16 + 8) * 4] > 128) value += 1 << i;
		return value;
	}
	if (sample() !== 0) throw new Error("Nonzero initial marker");
	return {
		still,
		psnr,
		async measure() {
			const sent: number[] = [];
			const latency: number[] = [];
			let offset = 0;
			let changes = 0,
				previous = 0;
			const start = performance.now();
			const initialBytes = bytes,
				initialReceived = received;
			while (true) {
				await nextFrame();
				if (failure) throw failure;
				const marker = sample(),
					keys = marker >> 8;
				const now = performance.now(),
					elapsed = now - start;
				if ((marker & 255) !== previous) {
					changes++;
					previous = marker & 255;
					if (!offset && previous >= 60 && previous <= 190) {
						offset = previous;
						snapshot.getContext("2d")!.drawImage(surface, 0, 0);
					}
				}
				if (keys > latency.length) {
					if (keys !== latency.length + 1 || keys > sent.length)
						throw new Error(`Unexpected input marker: ${marker}, ${keys} keys, ${sent.length} sent`);
					latency.push(now - sent[keys - 1]);
				}
				if (sent.length < 5 && sent.length === latency.length && elapsed >= 250 + sent.length * 310) {
					sent.push(now);
					void window.press().catch((error) => {
						failure = error;
					});
				}
				if (elapsed >= duration && latency.length === 5) {
					done = true;
					const stats = {
						fps: (changes * 1000) / elapsed,
						changes,
						received: received - initialReceived,
						mbps: ((bytes - initialBytes) * 8) / elapsed / 1000,
						latency,
						elapsed,
					};
					await task;
					if (failure) throw failure;
					if (!offset) throw new Error("No motion sample");
					return { ...stats, movingPSNR: quality(snapshot, offset), offset };
				}
				if (elapsed > duration + 7000) throw new Error("Missing key pixels");
			}
		},
	};
}
