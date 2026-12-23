import { Origin, Path, Time } from "@moq/net";
import { codec, connect } from "./video-network.ts";
import type { VideoEndpoint } from "./video-relay.ts";

declare global {
	interface Window {
		playBrowserVideo: (endpoint: VideoEndpoint) => void;
	}
}
window.playBrowserVideo = (endpoint) => {
	const controller = new AbortController();
	const { signal } = controller;
	const fail = () => {
		if (signal.aborted) return;
		controller.abort();
		parent.postMessage({ kind: "failed" }, location.origin);
	};
	async function receive() {
		const canvas = document.querySelector("canvas")!;
		const ctx = canvas.getContext("2d", { alpha: false });
		if (!ctx) throw new Error("No canvas");
		canvas.addEventListener("contextlost", fail, { signal });
		const origin = new Origin.Producer();
		const session = await connect(endpoint, { consume: origin }, signal);
		signal.addEventListener("abort", () => session.abort(), { once: true });
		void session.closed.then(fail);
		const broadcast = await origin.request(Path.from("screen")).broadcast();
		signal.throwIfAborted();
		const reader = broadcast.track("h264").subscribe().ordered();
		const decoder = new VideoDecoder({
			output: (frame) => {
				try {
					if (signal.aborted) return;
					if (canvas.width !== frame.displayWidth) canvas.width = frame.displayWidth;
					if (canvas.height !== frame.displayHeight) canvas.height = frame.displayHeight;
					ctx.drawImage(frame, 0, 0);
					parent.postMessage({ kind: "pixel", timestamp: frame.timestamp / 1000 }, location.origin);
				} finally {
					frame.close();
				}
			},
			error: fail,
		});
		signal.addEventListener(
			"abort",
			() => {
				if (decoder.state !== "closed") decoder.close();
			},
			{ once: true },
		);
		decoder.configure({ codec, optimizeForLatency: true });
		while (!signal.aborted) {
			const item = await reader.readFrame();
			if (!item) break;
			// A single QUIC group can deliver a burst of dependent delta frames.
			// Let the decoder drain instead of dropping one and breaking the chain.
			if (decoder.decodeQueueSize >= 8) {
				await new Promise<void>((resolve) => {
					const resume = () => {
						signal.removeEventListener("abort", resume);
						resolve();
					};
					signal.addEventListener("abort", resume, { once: true });
					decoder.addEventListener("dequeue", resume, { once: true, signal });
				});
				signal.throwIfAborted();
			}
			decoder.decode(
				new EncodedVideoChunk({
					type: item.frame === 0 ? "key" : "delta",
					timestamp: item.timestamp.as(Time.Timescale.MICRO),
					data: item.payload,
				}),
			);
		}
	}
	void receive().then(fail, fail);
};
