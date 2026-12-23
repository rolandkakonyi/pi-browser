import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import type { Browser, Page } from "playwright";

type Endpoint = { port: number; hash: string };
declare global {
	interface Window {
		publish(endpoint: Endpoint): Promise<string>;
		subscribe(endpoint: Endpoint): Promise<string>;
		video(surface: HTMLCanvasElement, update: (bytes?: number) => void, done: () => boolean): Promise<void>;
	}
}

const loopback = "127.0.0.1";
export async function bundle(deps: string) {
	const { build } = await import("esbuild");
	const result = await build({
		entryPoints: [join(import.meta.dirname, "client.js")],
		nodePaths: [resolve(deps, "node_modules")],
		bundle: true,
		format: "iife",
		write: false,
	});
	return result.outputFiles[0].text;
}

async function startRelay(deps: string) {
	const child = spawn(
		resolve(deps, "moq-relay"),
		[
			"--listen",
			"127.0.0.1:0",
			"--web-http-listen",
			"127.0.0.1:0",
			"--listen-tls-generate",
			loopback,
			"--auth-public",
			"demo",
			"--listen-version",
			"moq-transport-22",
		],
		{ env: {}, stdio: ["ignore", "pipe", "pipe"] },
	);
	let log = "";
	function collect(data: Buffer) {
		log += data.toString();
	}
	child.stdout.on("data", collect);
	child.stderr.on("data", collect);
	const close = () => {
		child.kill();
	};
	process.once("exit", close);
	try {
		await once(child, "spawn");
		for (let i = 0; i < 100 && child.exitCode === null; i++) {
			const text = stripVTControlCharacters(log);
			const http = text.match(/listening addr=127\.0\.0\.1:(\d+) kind="http"/)?.[1];
			const quic = text.match(/listening addr=127\.0\.0\.1:(\d+) kind="quic"/)?.[1];
			if (http && quic) {
				const response = await fetch(`http://${loopback}:${http}/certificate.sha256`, {
					signal: AbortSignal.timeout(2000),
					redirect: "error",
				});
				const hash = (await response.text()).trim();
				assert.match(hash, /^[0-9a-f]{64}$/i);
				return {
					port: Number(quic),
					hash,
					[Symbol.dispose]() {
						process.off("exit", close);
						close();
					},
				};
			}
			await delay(40);
		}
		throw new Error("Local moq-relay did not bind");
	} catch (error) {
		process.off("exit", close);
		close();
		throw error;
	}
}

// Only shape the receiver hop. Keep the opaque QUIC datagrams and their
// acknowledgments on loopback; a fixed subscriber shares one downlink FIFO.
export async function transport(deps: string, oneWay: number, mbps: number) {
	const relay = await startRelay(deps);
	const socket = createSocket("udp4");
	socket.bind(0, loopback);
	await once(socket, "listening");
	let viewer: number | undefined,
		available = 0,
		bytes = 0,
		dropped = 0;
	const timers = new Set<NodeJS.Timeout>();
	socket.on("message", (data, from) => {
		const down = from.port === relay.port;
		if (!down) viewer ??= from.port;
		if (!viewer || (!down && from.port !== viewer)) return;
		const now = performance.now();
		if (down && mbps) {
			if (available - now > 250) {
				dropped++;
				return;
			}
			available = Math.max(now, available) + (data.length * 8) / 1000 / mbps;
		}
		const target = down ? viewer : relay.port;
		const wait = oneWay + (down ? Math.max(available - now, 0) : 0);
		const send = () => {
			if (down) bytes += data.length;
			socket.send(data, target, loopback);
		};
		if (!wait) {
			send();
			return;
		}
		const timer = setTimeout(() => {
			timers.delete(timer);
			send();
		}, wait);
		timers.add(timer);
	});
	let failure: Error | undefined;
	return {
		async connect(source: Browser, pane: Page, js: string) {
			const publisher = await source.newPage();
			await publisher.goto(pane.url());
			for (const page of [publisher, pane]) {
				page.on("pageerror", (error) => {
					failure = error;
					console.error(error.message);
				});
				await page.addScriptTag({ content: js });
			}
			const version = await publisher.evaluate((opts) => window.publish(opts), {
				port: relay.port,
				hash: relay.hash,
			});
			assert.equal(
				await pane.evaluate((opts) => window.subscribe(opts), { port: socket.address().port, hash: relay.hash }),
				version,
			);
			return version;
		},
		get bytes() {
			return bytes;
		},
		get dropped() {
			return dropped;
		},
		check() {
			if (failure) throw failure;
		},
		[Symbol.dispose]() {
			for (const timer of timers) clearTimeout(timer);
			socket.close();
			relay[Symbol.dispose]();
		},
	};
}
