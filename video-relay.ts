import childProcess, { type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { on, once } from "node:events";
import { accessSync, constants, statSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { isAbsolute } from "node:path";
import type { Readable } from "node:stream";
import { stripVTControlCharacters } from "node:util";

export type RelayConfig = { binary: string; address: string; port: number };
export type VideoEndpoint = { url: string; hash: string };

const loopback = "127.0.0.1";

function valid({ binary, address, port }: RelayConfig) {
	if (!Number.isInteger(port) || port < 1024 || port > 65535) return false;
	if (!isAbsolute(binary) || !isIPv4(address) || address.startsWith("0.") || parseInt(address, 10) >= 224)
		return false;
	try {
		accessSync(binary, constants.X_OK);
		return (
			statSync(binary).isFile() &&
			Object.values(networkInterfaces()).some((list) => list?.some((ip) => ip.address === address))
		);
	} catch {
		return false;
	}
}

export function relayConfig(): RelayConfig | undefined {
	const { PI_BROWSER_MOQ_RELAY: binary, PI_BROWSER_MOQ_ADDRESS: address, PI_BROWSER_MOQ_PORT: text } = process.env;
	if (!binary || !address || !text || !/^[1-9]\d{3,4}$/.test(text)) return;
	const config = { binary, address, port: Number(text) };
	if (valid(config)) return config;
}

function secret() {
	return randomBytes(32).toString("base64url");
}

function admission(address: string, listen: string) {
	const callback = `/${secret()}`;
	const path = `/${secret()}`;
	const publisher = `token=${secret()}`;
	const viewer = `token=${secret()}`;
	// moq-relay 0.22.4 roots the grant at the connection path. Its HTTP
	// /fetch and /announced requests also send connect events; never grant those.
	const grants = new Map([
		[publisher, { publish: ["screen"] }],
		[viewer, { subscribe: ["screen"] }],
	]);
	async function redeem(req: IncomingMessage) {
		if (req.method !== "POST" || req.url !== callback) return;
		const length = Number(req.headers["content-length"]);
		if (!length || length > 4096) return;
		let body = "";
		for await (const chunk of req) body += chunk;
		const event = JSON.parse(body);
		if (
			event.relay !== "moq-relay/0.22.4" ||
			event.event !== "connect" ||
			event.transport !== "webtransport" ||
			event.alpn !== "moqt-22" ||
			event.host !== address ||
			event.local !== listen ||
			event.path !== path
		)
			return;
		const grant = grants.get(event.query);
		grants.delete(event.query);
		return grant;
	}
	const server = createServer(async (req, res) => {
		const grant = await redeem(req).catch(() => undefined);
		if (grant) res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(grant));
		else res.writeHead(403).end();
	});
	server.maxConnections = 16;
	server.setTimeout(3000);
	return { server, callback, path, publisher, viewer };
}

async function certificatePort(stderr: Readable, listen: string, signal: AbortSignal) {
	let startup = "";
	for await (const [chunk] of on(stderr, "data", { signal })) {
		startup += chunk;
		const text = stripVTControlCharacters(startup);
		const http = text.match(/listening addr=127\.0\.0\.1:(\d+) kind="http"/)?.[1];
		const quic = text.match(/listening addr=([\d.]+:\d+) kind="quic"/)?.[1];
		if (quic && quic !== listen) break;
		if (http && quic) {
			stderr.resume();
			return http;
		}
		if (startup.length > 8192) break;
	}
	throw new Error("Unexpected relay startup");
}

export async function startRelay(config: RelayConfig, signal: AbortSignal) {
	signal.throwIfAborted();
	if (!valid(config)) throw new Error("Invalid browser relay configuration");
	const { binary, address, port } = config;
	const listen = `${address}:${port}`;
	const auth = admission(address, listen);
	const closed = new AbortController();
	const startup = AbortSignal.any([closed.signal, AbortSignal.timeout(3000)]);
	let child: ChildProcess | undefined;
	function close() {
		if (closed.signal.aborted) return;
		closed.abort();
		auth.server.closeAllConnections();
		child?.kill("SIGKILL");
		process.off("exit", close);
		signal.removeEventListener("abort", close);
	}
	process.once("exit", close);
	signal.addEventListener("abort", close, { once: true });
	auth.server.on("error", close);
	try {
		auth.server.listen({ host: loopback, port: 0, signal: closed.signal });
		await once(auth.server, "listening", { signal: startup });
		startup.throwIfAborted();
		const bound = auth.server.address();
		if (!bound || typeof bound === "string") throw new Error("Cannot bind relay authorization");
		child = childProcess.spawn(
			binary,
			[
				"--listen",
				listen,
				"--web-http-listen",
				`${loopback}:0`,
				"--web-ws=false",
				"--listen-tls-generate",
				address,
				"--auth-url",
				`http://${loopback}:${bound.port}${auth.callback}`,
				"--listen-version",
				"moq-transport-22",
				"--drain-timeout",
				"0s",
			],
			{
				env: { RUST_LOG: "off,moq_relay::web=info,moq_relay::relay=info" },
				stdio: ["ignore", "ignore", "pipe"],
			},
		);
		child.on("error", close).once("exit", close);
		const http = await certificatePort(child.stderr!.on("error", close), listen, startup);
		const response = await fetch(`http://${loopback}:${http}/certificate.sha256`, {
			signal: startup,
			redirect: "error",
		});
		const hash = (await response.text()).trim();
		if (!response.ok || !/^[0-9a-f]{64}$/i.test(hash)) throw new Error("Invalid relay certificate pin");
		startup.throwIfAborted();
		const endpoint = (query: string): VideoEndpoint => ({ url: `https://${listen}${auth.path}?${query}`, hash });
		return { publisher: endpoint(auth.publisher), viewer: endpoint(auth.viewer), close };
	} catch {
		close();
		throw new Error("Could not start browser relay");
	}
}
