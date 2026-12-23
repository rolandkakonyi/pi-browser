import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type IncomingMessage, request } from "node:http";
import type { Socket } from "node:net";
import { Duplex } from "node:stream";
import { type Connection, openProcess } from "@earendil-works/pi-roam/v1/server";

export type RemoteHost = { connection: Connection; home: string };

export function remoteOrigin(value: string) {
	const url = URL.parse(value);
	if (!url || !/^https?:\/\/(localhost|127\.0\.0\.1):[1-9]\d{0,4}\/?$/.test(value))
		throw new Error("Enter a remote loopback origin such as http://localhost:3000");
	return url;
}

export function allowed(url: URL | null, origin: string) {
	return (
		!!url &&
		(url.protocol === "http:" || url.protocol === "https:") &&
		!url.username &&
		!url.password &&
		url.origin === origin
	);
}

// One connection per process. No shell, remote listener, file installation or destination from request headers.
const helper = `
const socket = require('node:net').connect(Number(process.argv[1]), '127.0.0.1');
socket.setTimeout(30000, () => socket.destroy());
socket.on('error', () => { process.exitCode = 1; });
socket.on('close', () => process.stdin.destroy());
process.stdin.pipe(socket).pipe(process.stdout);
`;

function tunnel(
	{ connection, home }: RemoteHost,
	port: string,
	lost: () => void,
	authorizeWrite?: () => Promise<void>,
) {
	const program = openProcess(connection, {
		cwd: home,
		argv: ["node", "-e", helper, port],
		onStdout: (bytes) => {
			// pi-env's stdout callback has no pause. Never buffer an unlimited response behind a slow client.
			if (pipe.readableLength > 4 * 1024 * 1024) pipe.destroy();
			else if (!pipe.destroyed) pipe.push(bytes);
		},
	});
	const pipe = new Duplex({
		read() {},
		write(chunk, _encoding, done) {
			void program
				.then(async (child) => {
					// CONNECT carries opaque, possibly multiplexed requests. Check every
					// outbound write, including redirects on an already-open TLS connection.
					if (authorizeWrite) await authorizeWrite();
					if (!pipe.destroyed) child.write(chunk);
				})
				.then(
					() => done(),
					(error) => {
						done(error);
						if (authorizeWrite) lost();
					},
				);
		},
		final(done) {
			program.then((child) => {
				child.closeStdin();
				done();
			}, done);
		},
		destroy(error, done) {
			void program.then(
				(child) => child.close(),
				() => {},
			);
			done(error);
		},
	});
	function unavailable() {
		pipe.destroy(new Error("Remote helper unavailable"));
		lost();
	}
	void program.then(
		(child) =>
			child.exited.then(
				(code) => {
					if (code === 0) pipe.push(null);
					else pipe.destroy(new Error("Remote connection failed"));
				},
				() => {
					// Closing the client deliberately kills the process, which rejects exited too.
					if (!pipe.destroyed) unavailable();
				},
			),
		unavailable,
	);
	return pipe;
}

function headers(input: IncomingHttpHeaders) {
	const output = { ...input };
	for (const name of [
		"connection",
		"keep-alive",
		"proxy-authorization",
		"proxy-authenticate",
		"proxy-connection",
		"te",
		"trailer",
		"transfer-encoding",
		"upgrade",
		...(input.connection?.split(",") ?? []),
	]) {
		delete output[name.trim().toLowerCase()];
	}
	return output;
}

/** Proxy only a single approved HTTP origin or a single HTTPS CONNECT authority. */
export async function remoteProxy(reach: () => Promise<RemoteHost>, origin: URL, lost: () => void) {
	const host = await reach();
	const { connection } = host;
	const [session, info] = await Promise.all([connection.session(), connection.info()]);
	let closed = false;
	// openProcess calls info() then request() without a session. Either can normally reconnect.
	// Use the approved hello and pin the actual dispatch, not just a preflight check.
	async function authorize() {
		const current = await reach();
		if (closed || current.connection !== connection || current.home !== host.home)
			throw new Error("Remote authorization expired");
	}
	const dispatch: Connection["request"] = async (op, json, options) => {
		if (op === "process") await authorize();
		return connection.request(op, json, { ...options, session });
	};
	const pinned = new Proxy(connection, {
		get(_target, key) {
			if (key === "info") return async () => info;
			if (key === "request") return dispatch;
			throw new Error("Unsupported remote operation");
		},
	});
	const approved = { connection: pinned, home: host.home };
	const username = "browser";
	const password = randomBytes(32).toString("hex");
	const expected = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
	const challenge = { "Proxy-Authenticate": 'Basic realm="Browser"' };
	const port = origin.port || (origin.protocol === "https:" ? "443" : "80");
	function authorized(req: IncomingMessage) {
		return req.headers["proxy-authorization"] === expected;
	}
	const server = createServer((req, res) => {
		if (!authorized(req)) return res.writeHead(407, challenge).end();
		const url = URL.parse(req.url ?? "");
		if (
			!url ||
			url.protocol !== "http:" ||
			!allowed(url, origin.origin) ||
			req.headers.host !== origin.host ||
			req.headers.upgrade
		)
			return res.writeHead(403).end();
		const upstream = request(
			{
				method: req.method,
				path: url.pathname + url.search,
				headers: { ...headers(req.headers), host: origin.host, connection: "close" },
				createConnection: () => tunnel(approved, port, lost),
			},
			(reply) => {
				const location = reply.headers.location;
				if (reply.statusCode === 407 || (location && !allowed(URL.parse(location, url), origin.origin))) {
					reply.destroy();
					res.writeHead(403).end();
					return;
				}
				res.writeHead(reply.statusCode ?? 502, headers(reply.headers));
				reply.on("error", () => res.destroy()).pipe(res);
			},
		);
		upstream.on("error", () => res.destroy());
		res.on("close", () => upstream.destroy());
		req.pipe(upstream);
	});
	server.on("connect", (req, socket, head) => {
		if (!authorized(req))
			return socket.end(
				'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Browser"\r\nConnection: close\r\n\r\n',
			);
		if (origin.protocol !== "https:" || req.url !== `${origin.hostname}:${port}`)
			return socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
		const pipe = tunnel(approved, port, lost, authorize);
		socket.on("close", () => pipe.destroy());
		pipe.on("error", () => socket.destroy());
		socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
		if (head.length) pipe.write(head);
		socket.pipe(pipe).pipe(socket);
	});
	const sockets = new Set<Socket>();
	server.maxConnections = 32;
	server.setTimeout(30_000);
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.on("error", () => socket.destroy());
		socket.on("close", () => sockets.delete(socket));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Remote proxy failed to bind");
	return {
		host,
		proxy: { server: `http://127.0.0.1:${address.port}`, username, password, bypass: "<-loopback>" },
		close() {
			closed = true;
			server.close();
			for (const socket of sockets) socket.destroy();
		},
	};
}
