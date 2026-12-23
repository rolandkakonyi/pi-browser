import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type Browser, chromium } from "playwright";
import { bundle, transport } from "../moq/relay.ts";
import { type Mode, receive } from "./receiver.ts";

const moq = process.argv.find((arg) => arg.startsWith("--moq="))?.slice(6);
const client = moq ? await bundle(moq) : undefined;
const directory = await mkdtemp(join(tmpdir(), "browser-stream-"));
console.log("Results:", directory);
const viewport = { width: 800, height: 600 };
const fixture = await readFile(join(import.meta.dirname, "fixture.html"), "utf8");
const options = { channel: "chromium", chromiumSandbox: true, headless: true };
const links = {
	local: { oneWay: 0, mbps: 0 },
	near: { oneWay: 8, mbps: 0 },
	distant: { oneWay: 25, mbps: 0 },
	constrained: { oneWay: 25, mbps: 5 },
};
type Link = keyof typeof links;

async function meter(browser: Browser) {
	const session = await browser.newBrowserCDPSession();
	return async () => {
		const { processInfo } = await session.send("SystemInfo.getProcessInfo");
		return processInfo.reduce((sum, p) => sum + p.cpuTime, 0);
	};
}

async function trial(mode: Mode, link: Link, iteration: number) {
	const { oneWay, mbps } = links[link];
	using video = mode === "moq" && moq ? await transport(moq, oneWay, mbps) : undefined;
	const scale = mode === "retina" ? 2 : 1;
	let revision = 0;
	let latest: Buffer | undefined;
	let wake: (() => void) | undefined;
	// Synthetic frames only. Model link delay and serialization separately
	// from encoding, using a single loopback binary response at a time.
	let pending = false;
	let overlap = false;
	await using server = createServer(async (req, res) => {
		res.setHeader("Cache-Control", "no-store");
		if (req.url === "/") {
			res.setHeader("Content-Type", "text/html");
			res.end("<!doctype html><body style='margin:0'>");
			return;
		}
		if (!req.url?.startsWith("/frame?since=")) {
			res.writeHead(404).end();
			return;
		}
		if (pending) {
			overlap = true;
			res.writeHead(409).end();
			return;
		}
		pending = true;
		const since = Number(req.url.split("=")[1]);
		if (oneWay && !video) await delay(oneWay);
		if (mode !== "poll" && since === revision) {
			await new Promise<void>((resolve) => {
				const timeout = setTimeout(resolve, 200);
				wake = () => {
					clearTimeout(timeout);
					resolve();
				};
			});
			wake = undefined;
		}
		const frame = since === revision ? undefined : latest;
		const number = revision;
		const ms = video ? 0 : oneWay + (mbps && frame ? (frame.length * 8) / 1000 / mbps : 0);
		if (ms) await delay(ms);
		if (frame)
			res.writeHead(200, { "Content-Type": "image/jpeg", revision: number, "Content-Length": frame.length }).end(
				frame,
			);
		else res.writeHead(204).end();
		pending = false;
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert(address && typeof address !== "string");
	await using source = await chromium.launch({ ...options, args: [`--force-device-scale-factor=${scale}`] });
	const page = await source.newPage({ viewport, deviceScaleFactor: scale });
	await page.setContent(fixture);
	const cdp = await page.context().newCDPSession(page);
	await cdp.send("Emulation.setVisibleSize", viewport);
	cdp.on("Page.screencastFrame", ({ sessionId, data }) => {
		void cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
		latest = Buffer.from(data, "base64");
		revision++;
		wake?.();
	});
	await cdp.send("Page.startScreencast", { format: "jpeg", quality: 88 });

	await using viewer = await chromium.launch(options);
	const pane = await viewer.newPage({ viewport, deviceScaleFactor: 2 });
	await pane.goto(`http://127.0.0.1:${address.port}/`);
	await pane.exposeFunction("press", async () => {
		if (oneWay) await delay(oneWay);
		await page.keyboard.press("x");
	});
	const version =
		video && client
			? await Promise.race([
					video.connect(source, pane, client),
					delay(12000, 0, { ref: false }).then(() => {
						throw new Error("MoQ handshake timed out");
					}),
				])
			: undefined;
	const receiver = await pane.evaluateHandle(receive, { mode, reference, duration: 2200 });
	const psnr = await receiver.evaluate((r) => r.psnr);
	if (iteration === 0 && link === "local") {
		const still = await receiver.evaluate((r) => r.still);
		await writeFile(join(directory, `${mode}.png`), Buffer.from(still.split(",")[1], "base64"));
	}
	const cpu = await meter(source),
		clientCpu = await meter(viewer);
	const before = (await cpu()) + (await clientCpu());
	const start = performance.now();
	const first = revision;
	const firstBytes = video?.bytes ?? 0;
	await page.evaluate(() => window.startMotion());
	const motion = await Promise.race([
		receiver.evaluate((r) => r.measure()),
		delay(15000, 0, { ref: false }).then(() => {
			throw new Error("Stream measurement timed out");
		}),
	]);
	const { frames, ...result } = await page.evaluate(() => window.stopMotion());
	const elapsed = performance.now() - start;
	const cores = (((await cpu()) + (await clientCpu()) - before) * 1000) / elapsed;
	video?.check();
	assert(!overlap);
	assert.equal(result.keys, "xxxxx");
	assert.equal(result.width, viewport.width);
	assert.equal(result.height, viewport.height);
	assert(motion.changes > 0);
	assert(Number.isFinite(psnr) && Number.isFinite(motion.movingPSNR));
	if (video) assert(video.bytes > firstBytes);
	// Canonical application result; JPEG quality and frame counts are separate observations.
	const output_hash = createHash("sha256").update(JSON.stringify(result)).digest("hex");
	const sorted = motion.latency.toSorted((a, b) => a - b);
	const sample = {
		mode,
		link,
		iteration,
		attempt_id: randomUUID(),
		output_hash,
		host: hostname(),
		context: `Node ${process.version} ${process.arch}, Chromium ${source.version()}, 800x600, viewer DPR 2, JPEG 88, ${link}`,
		...motion,
		version,
		udpMbps: video ? ((video.bytes - firstBytes) * 8) / 1000 / elapsed : undefined,
		dropped: video?.dropped,
		psnr,
		cores,
		sourceFps: (frames * 1000) / elapsed,
		cdpFps: ((revision - first) * 1000) / elapsed,
		keyMs: sorted[2],
		worstMs: sorted.at(-1),
	};
	console.log(
		link,
		iteration,
		mode,
		"fps",
		motion.fps.toFixed(1),
		"key ms",
		sample.keyMs.toFixed(1),
		"Mbps",
		motion.mbps.toFixed(1),
		"PSNR",
		psnr.toFixed(1),
	);
	return sample;
}

async function lossless() {
	await using browser = await chromium.launch({ ...options, args: ["--force-device-scale-factor=2"] });
	const page = await browser.newPage({ viewport, deviceScaleFactor: 2 });
	await page.setContent(fixture);
	const image = await page.screenshot({ path: join(directory, "reference.png") });
	assert.equal(image.readUInt32BE(16), viewport.width * 2);
	return image.toString("base64");
}
const reference = await lossless();
type Sample = Awaited<ReturnType<typeof trial>>;
const warmups: Sample[] = [],
	runs: Sample[] = [];
for (const link of ["local", "near", "distant", "constrained"] as const) {
	const modes: Mode[] = moq
		? ["event", "moq"]
		: link === "local"
			? ["poll", "event", "canvas", "retina"]
			: ["poll", "event"];
	const count = process.argv.includes("--quick") ? 0 : 5;
	for (let i = 0; i <= count; i++) {
		for (const mode of modes) {
			const sample = await trial(mode, link, i);
			if (warmups.length) assert.equal(sample.output_hash, warmups[0].output_hash);
			(i === 0 ? warmups : runs).push(sample);
			await writeFile(join(directory, "results.json"), JSON.stringify({ warmups, runs }, null, 2));
		}
	}
}
