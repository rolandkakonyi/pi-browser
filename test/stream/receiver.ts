export type Mode = "poll" | "event" | "canvas" | "retina";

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
	const bitmap = mode === "canvas" || mode === "retina";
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
	function crop(image: CanvasImageSource) {
		g.drawImage(image, 0, 0, 1600, 1200);
		return g.getImageData(40, 70, 1260, 1100).data;
	}
	const a = crop(lossless),
		b = crop(surface);
	let error = 0;
	for (let i = 0; i < a.length; i++) if (i % 4 !== 3) error += (a[i] - b[i]) ** 2;
	const psnr = 10 * Math.log10(255 ** 2 / (error / (a.length * 0.75)));
	const still = canvas.toDataURL("image/png");
	// Sample one line through the centres of twelve 16 CSS pixel markers.
	canvas.width = 192;
	canvas.height = 1;
	function sample() {
		g.drawImage(surface, 0, 16 * scale, 192 * scale, 1, 0, 0, 192, 1);
		const line = g.getImageData(0, 0, 192, 1).data;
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
					return stats;
				}
				if (elapsed > duration + 7000) throw new Error("Missing key pixels");
			}
		},
	};
}
