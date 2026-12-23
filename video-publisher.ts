// Runs in a separate, disposable Chromium process. The page has no network
// route for reading pixels: it can only ask its private Playwright binding.
/// <reference lib="esnext" />
import { type Group, Origin, Path, Time } from "@moq/net";
import { codec, connect } from "./video-network.ts";
import type { VideoEndpoint } from "./video-relay.ts";

export type Capture = { jpeg: string; bitrate: number; revision: number };
declare global {
	interface Window {
		captureNext: (since: number) => Promise<Capture | null>;
		stopPublishing: () => Promise<void>;
		startPublishing: (endpoint: VideoEndpoint) => Promise<void>;
	}
}

window.startPublishing = async (endpoint) => {
	const origin = new Origin.Producer();
	const broadcast = origin.route(Path.from("screen")).broadcast;
	const track = broadcast.createTrack("h264", { timescale: Time.Timescale.MICRO });
	if (!track) throw new Error("Cannot publish browser track");
	const session = await connect(endpoint, { publish: origin.consume() });
	const fail = () => void window.stopPublishing();
	void session.closed.then(fail);
	let group: Group.Producer | undefined;
	const encoder = new VideoEncoder({
		output(chunk) {
			const payload = new Uint8Array(chunk.byteLength);
			chunk.copyTo(payload);
			const frame = { payload, timestamp: Time.Timestamp.fromMicros(chunk.timestamp) };
			if (chunk.type === "key") {
				group?.finish();
				group = track.appendGroup(frame);
			} else group?.writeFrame(frame);
		},
		error: fail,
	});
	const demand = track.demand();
	async function encode() {
		while (!demand.wanted.peek()) await new Promise((r) => setTimeout(r, 20));
		let since = 0,
			lastKey = -Infinity,
			configured = "";
		let latest: Capture | undefined;
		while (demand.wanted.peek()) {
			if (encoder.encodeQueueSize > 1) await encoder.flush();
			// A realtime encoder may drop a delta, including the final scroll
			// position. After one quiet, authorized wait, send a fresh keyframe.
			const changeFrame = await window.captureNext(since);
			const next = changeFrame ?? latest;
			if (!next) continue;
			latest = changeFrame ?? undefined;
			const image = await createImageBitmap(new Blob([Uint8Array.fromBase64(next.jpeg)], { type: "image/jpeg" }));
			const now = performance.now();
			// Baseline AVC needs even dimensions. Keep odd CSS sizes on the server:
			// only the decoded image gets stretched by at most one pixel.
			const width = image.width + (image.width % 2),
				height = image.height + (image.height % 2);
			const frame = new VideoFrame(image, { timestamp: Math.round(now * 1000) });
			image.close();
			try {
				const key = [width, height, next.bitrate].join(":");
				const change = key !== configured;
				if (change) {
					if (width * height > 1920 * 1088) throw new Error("Video too large");
					const config: VideoEncoderConfig = {
						codec,
						width,
						height,
						bitrate: next.bitrate,
						framerate: 60,
						latencyMode: "realtime",
						hardwareAcceleration: "prefer-hardware",
						avc: { format: "annexb" },
					};
					if (!(await VideoEncoder.isConfigSupported(config)).supported)
						config.hardwareAcceleration = "no-preference";
					encoder.configure(config);
					configured = key;
				}
				const keyFrame = !changeFrame || change || now - lastKey >= 500;
				encoder.encode(frame, { keyFrame });
				since = next.revision;
				if (keyFrame) lastKey = now;
				if (change || !changeFrame) await encoder.flush();
			} finally {
				frame.close();
			}
		}
		fail();
	}
	void encode().catch(fail);
};
