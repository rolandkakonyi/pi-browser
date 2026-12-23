// Optional: PI_BROWSER_MOQ_RELAY=/absolute/path/to/moq-relay node --test test/moq/relay-auth.ts
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { build } from "esbuild";
import { chromium } from "playwright";
import { startRelay, type VideoEndpoint } from "../../video-relay.ts";

declare global {
	interface Window {
		exerciseRelay(pair: { publisher: VideoEndpoint; viewer: VideoEndpoint }): Promise<number | undefined>;
	}
}

const address = "127.0.0.1";

async function temporaryPort() {
	const socket = createSocket("udp4");
	socket.bind(0, address);
	await once(socket, "listening");
	const { port } = socket.address();
	socket.close();
	await once(socket, "close");
	return port;
}

const client = `
import { Connection, Origin, Path, Time } from "@moq/net";
function dial({ url, hash }, wiring) {
	return Connection.connect({
		url: new URL(url), versions: ["moq-transport-22"],
		websocket: { enabled: false }, webtransport: { serverCertificateHashes: [{ value: hash }] }, ...wiring,
	});
}
async function denied(endpoint) {
	try {
		const session = await dial(endpoint, { consume: new Origin.Producer() });
		session.close();
	} catch (error) {
		if (String(error).includes("unauthorized")) return;
		throw new Error("Expected a relay refusal, not a transport failure");
	}
	throw new Error("Unauthorized connection admitted");
}
window.exerciseRelay = async ({ publisher, viewer }) => {
	const url = new URL(viewer.url);
	await denied({ ...viewer, url: url.origin + url.pathname });
	await denied({ ...viewer, url: url.origin + "/other" + url.search });
	const path = Path.from("screen");
	const source = new Origin.Producer();
	const sink = new Origin.Producer();
	const track = source.route(path).broadcast.createTrack("test", { timescale: Time.Timescale.MICRO });
	const producer = await dial(publisher, { publish: source.consume() });
	track.appendGroup({ payload: Uint8Array.of(42), timestamp: Time.Timestamp.fromMicros(1000) }).finish();
	const subscriber = await dial(viewer, { consume: sink });
	await denied(publisher);
	await denied(viewer);
	const broadcast = await sink.request(path).broadcast();
	const frame = await broadcast.track("test").subscribe().ordered().readFrame();
	subscriber.close();
	producer.close();
	return frame?.payload[0];
};`;

test(
	"moq-relay denies anonymous, wrong-path and replayed credentials but forwards a pinned frame",
	{ timeout: 15000 },
	async (t) => {
		const binary = process.env.PI_BROWSER_MOQ_RELAY;
		assert.ok(binary, "Set PI_BROWSER_MOQ_RELAY to a trusted moq-relay 0.22.4 executable");
		const { outputFiles } = await build({
			stdin: { contents: client, resolveDir: import.meta.dirname },
			bundle: true,
			write: false,
		});
		const browser = await chromium.launch({ channel: "chromium", chromiumSandbox: true });
		t.after(() => browser.close());
		const page = await browser.newPage();
		// Use a real loopback origin: intercepting this navigation broke the WebTransport handshake.
		const site = createServer((_, res) => res.end("loopback"));
		t.after(() => {
			site.close();
		});
		site.listen(0, address);
		await once(site, "listening");
		const bound = site.address();
		assert.ok(bound && typeof bound !== "string");
		await page.goto(`http://${address}:${bound.port}/`);
		await page.addScriptTag({ content: outputFiles[0].text });
		const port = await temporaryPort();
		const { publisher, viewer, close } = await startRelay({ binary, address, port }, t.signal);
		t.after(close);
		assert.ok(new URL(viewer.url).host === `${address}:${port}`);
		const byte = await page.evaluate((pair) => window.exerciseRelay(pair), { publisher, viewer });
		assert.equal(byte, 42);
	},
);
