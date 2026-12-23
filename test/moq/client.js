// Bundled only into the two disposable loopback pages, never into the page being captured.
import { Connection, Origin, Path, Time } from "@moq/net";

const codec = "avc1.42001f";
const path = Path.from("screen");
async function dial({ port, hash }, wiring) {
	const session = await Connection.connect({
		url: new URL(`https://127.0.0.1:${port}/demo`),
		versions: ["moq-transport-22"],
		websocket: { enabled: false },
		webtransport: { serverCertificateHashes: [{ value: hash }] },
		...wiring,
	});
	if (session.transport !== "webtransport" || session.version !== "moq-transport-22")
		throw new Error("Unexpected MoQ negotiation");
	return session;
}

window.publish = async (options) => {
	const origin = new Origin.Producer();
	const route = origin.route(path);
	const track = route.broadcast.createTrack("h264", { timescale: Time.Timescale.MICRO });
	const session = await dial(options, { publish: origin.consume() });
	const config = {
		codec,
		width: 800,
		height: 600,
		bitrate: 2500000,
		framerate: 60,
		latencyMode: "realtime",
		hardwareAcceleration: "prefer-hardware",
		avc: { format: "annexb" },
	};
	if (!(await VideoEncoder.isConfigSupported(config)).supported)
		throw new Error("No hardware-preferred AVC configuration");
	let group;
	const fail = (error) => {
		throw error;
	};
	const encoder = new VideoEncoder({
		output(chunk) {
			const payload = new Uint8Array(chunk.byteLength);
			chunk.copyTo(payload);
			const frame = { payload, timestamp: Time.Timestamp.fromMicros(chunk.timestamp) };
			if (chunk.type === "key") {
				group?.finish();
				group = track.appendGroup(frame);
			} else group.writeFrame(frame);
		},
		error: fail,
	});
	encoder.configure(config);
	const demand = track.demand();
	async function encode() {
		while (!demand.wanted.peek()) await new Promise((r) => setTimeout(r, 10));
		let revision = 0,
			count = 0;
		while (true) {
			const response = await fetch(`/frame?since=${revision}`);
			if (!response.ok) throw new Error(`Capture: ${response.status}`);
			if (response.status === 204) continue;
			revision = Number(response.headers.get("revision"));
			const blob = await response.blob();
			if (encoder.encodeQueueSize > 1) continue;
			const image = await createImageBitmap(blob);
			const frame = new VideoFrame(image, { timestamp: Math.round(performance.now() * 1000) });
			image.close();
			encoder.encode(frame, { keyFrame: count++ % 30 === 0 });
			frame.close();
			if (count === 1) await encoder.flush();
		}
	}
	void encode();
	return session.version;
};

window.subscribe = async (options) => {
	const origin = new Origin.Producer();
	const session = await dial(options, { consume: origin });
	const broadcast = await origin.request(path).broadcast();
	const reader = broadcast.track("h264").subscribe().ordered();
	window.video = async (surface, update, done) => {
		const ctx = surface.getContext("2d");
		const decoder = new VideoDecoder({
			output(frame) {
				ctx.drawImage(frame, 0, 0);
				frame.close();
				update();
			},
			error(error) {
				throw error;
			},
		});
		decoder.configure({ codec, optimizeForLatency: true });
		while (!done()) {
			const item = await reader.readFrame();
			if (!item) throw new Error("Video track ended");
			update(item.payload.length);
			decoder.decode(
				new EncodedVideoChunk({
					type: item.frame === 0 ? "key" : "delta",
					timestamp: item.timestamp.as(Time.Timescale.MICRO),
					data: item.payload,
				}),
			);
		}
	};
	return session.version;
};
