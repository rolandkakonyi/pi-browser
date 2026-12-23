/// <reference lib="esnext.disposable" />
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { ThingId } from "@earendil-works/pi-roam/v1";
import { Connection, piEnvDaemons } from "@earendil-works/pi-roam/v1/server";
import { chromium } from "playwright";
import { BrowserEngine } from "../engine.ts";
import type { Command, Scope } from "../protocol.ts";
import { remoteOrigin, remoteProxy } from "../remote-proxy.ts";

async function fixture(t: TestContext) {
	// TestContext.after runs in registration order. Release all profile and
	// working-directory handles before removing the fixture on Windows.
	const cleanup = new AsyncDisposableStack();
	t.after(() => cleanup.disposeAsync());
	const home = await mkdtemp(join(tmpdir(), "browser-ssh-"));
	cleanup.defer(() => rm(home, { recursive: true, force: true }));
	const daemon = piEnvDaemons().local;
	assert.ok(daemon);
	const connection = new Connection({ command: [daemon] });
	cleanup.defer(() => connection.close());
	const hits: string[] = [];
	const trapped: string[] = [];
	const trap = createServer((req, res) => {
		trapped.push(req.url!);
		res.end();
	});
	cleanup.defer(() => {
		trap.close();
	});
	trap.listen(0, "127.0.0.1");
	await once(trap, "listening");
	const trapAddress = trap.address();
	assert(trapAddress && typeof trapAddress !== "string");
	const other = `http://127.0.0.1:${trapAddress.port}/`;
	const server = createServer(async (req, res) => {
		hits.push(req.url!);
		assert.equal(req.headers["proxy-authorization"], undefined);
		if (req.url === "/redirect") return res.writeHead(302, { location: other }).end();
		if (req.url === "/post?q=1") {
			let data = "";
			for await (const chunk of req) data += chunk;
			return res.end(data);
		}
		res.writeHead(200, { "content-type": "text/html" }).end("<title>SSH fixture</title>");
	});
	cleanup.defer(() => {
		server.close();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert(address && typeof address !== "string");
	const origin = remoteOrigin(`http://localhost:${address.port}`);
	return { cleanup, home, host: { connection, home }, origin, hits, trapped, other };
}

function credentials(proxy: { username: string; password: string }) {
	return `Basic ${Buffer.from(`${proxy.username}:${proxy.password}`).toString("base64")}`;
}

test("remote proxy requires authentication and forwards HTTP only to its single approved remote origin", async (t) => {
	const { cleanup, host, origin, hits } = await fixture(t);
	const { proxy, close } = await remoteProxy(
		async () => host,
		origin,
		() => assert.fail("helper lost"),
	);
	cleanup.defer(close);
	async function post(path: string, auth = credentials(proxy)) {
		const req = request(proxy.server, {
			method: "POST",
			path,
			headers: { Host: new URL(path).host, "Proxy-Authorization": auth },
		});
		req.end("payload");
		const [reply] = await once(req, "response");
		let text = "";
		for await (const chunk of reply) text += chunk;
		return { status: reply.statusCode, text };
	}
	assert.equal((await post(origin.href, "wrong")).status, 407);
	assert.equal((await post(origin.href.replace("localhost", "127.0.0.1"))).status, 403);
	assert.equal((await post("http://localhost:9000/")).status, 403);
	assert.equal((await post("http://untrusted.invalid/")).status, 403);
	assert.deepEqual(hits, []);
	assert.deepEqual(await post(`${origin.href}post?q=1`), { status: 200, text: "payload" });
	assert.equal((await post(`${origin.href}redirect`)).status, 403);
	assert.deepEqual(hits, ["/post?q=1", "/redirect"]);
});

test("only an authenticated CONNECT to the approved HTTPS authority reaches the remote socket", async (t) => {
	const { cleanup, host, origin, hits } = await fixture(t);
	origin.protocol = "https:";
	const { proxy, close } = await remoteProxy(
		async () => host,
		origin,
		() => assert.fail("helper lost"),
	);
	cleanup.defer(close);
	async function tunnel(authority: string, auth = credentials(proxy)) {
		const socket = connect(Number(new URL(proxy.server).port), "127.0.0.1");
		socket.write(
			`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Authorization: ${auth}\r\n\r\nGET /tunnel HTTP/1.1\r\nHost: ${authority}\r\nConnection: close\r\n\r\n`,
		);
		let data = "";
		for await (const chunk of socket) data += chunk;
		return data;
	}
	assert.match(await tunnel(origin.host, "wrong"), /^HTTP\/1.1 407/);
	assert.match(await tunnel("localhost:9000"), /^HTTP\/1.1 403/);
	assert.deepEqual(hits, []);
	assert.match(await tunnel(origin.host), /SSH fixture/);
	assert.deepEqual(hits, ["/tunnel"]);
});

test("an existing CONNECT tunnel stops forwarding when the owner loses access", async (t) => {
	const { cleanup, host, origin, hits } = await fixture(t);
	origin.protocol = "https:";
	let permitted = true;
	const lost = t.mock.fn();
	const { proxy, close } = await remoteProxy(
		async () => {
			if (!permitted) throw new Error("Access revoked");
			return host;
		},
		origin,
		lost,
	);
	cleanup.defer(close);
	const socket = connect(Number(new URL(proxy.server).port), "127.0.0.1");
	cleanup.defer(() => {
		socket.destroy();
	});
	socket.write(
		`CONNECT ${origin.host} HTTP/1.1\r\nHost: ${origin.host}\r\nProxy-Authorization: ${credentials(proxy)}\r\n\r\nGET /first HTTP/1.1\r\nHost: ${origin.host}\r\n\r\n`,
	);
	let data = "";
	while (!data.includes("SSH fixture")) data += (await once(socket, "data"))[0];
	permitted = false;
	const ended = once(socket, "close");
	socket.write(`GET /second HTTP/1.1\r\nHost: ${origin.host}\r\nConnection: close\r\n\r\n`);
	await ended;
	assert.deepEqual(hits, ["/first"]);
	assert.equal(lost.mock.callCount(), 1);
});

const scope: Scope = {
	project: "project",
	conversation: "one",
	machine: "ssh" as ThingId,
	folder: "/fixture",
	agent: false,
};

test("only owner opt-in opens SSH; a disposable, proxied browser shares the project pause but not its data", async (t) => {
	const { cleanup, home, host, origin, hits, trapped, other } = await fixture(t);
	const engine = new BrowserEngine(join(home, "profiles"), chromium);
	cleanup.defer(() => engine.close());
	const launch = t.mock.method(chromium, "launchPersistentContext");
	const reach = t.mock.fn(async () => host);
	const local = { ...scope, machine: undefined, conversation: "local", agent: true };
	let grant: string | undefined;
	const owner = (command: Command) => engine.run(scope, command, reach, grant);
	const agent = (command: Command) => engine.run({ ...scope, agent: true }, command, reach);
	const approve = { action: "connect", machine: scope.machine!, origin: origin.origin } as const;
	const state = async () => (await engine.run(scope, { action: "state" }, reach)).state!;
	assert.equal((await owner({ action: "state" })).remote?.machine, scope.machine);
	await assert.rejects(agent(approve), /owner/);
	await assert.rejects(agent({ action: "tabs" }), /owner/);
	await assert.rejects(owner({ ...approve, machine: "other" }), /changed/);
	for (const invalid of [
		"http://untrusted.invalid:8080",
		"file:///tmp/fixture",
		"http://localhost:3000/path",
		"http://127.0.0.1:99999",
		"http://a@localhost:3000",
		"http://localhost:0",
	]) {
		await assert.rejects(owner({ ...approve, origin: invalid }), /loopback/);
	}
	assert.equal(reach.mock.callCount(), 0);
	assert.equal(launch.mock.callCount(), 0);
	await owner(approve);
	const first = await state();
	grant = first.remote!.id;
	await assert.rejects(engine.run(scope, { action: "state" }, reach, "stale"), /changed/);
	assert.equal(
		((await owner({ action: "tabs" })).result as { tabs: { title: string }[] }).tabs[0].title,
		"SSH fixture",
	);
	assert.equal(first.control, "human");
	assert.equal(launch.mock.calls[0].arguments[0], "");
	const options = launch.mock.calls[0].arguments[1]!;
	assert.equal(options.chromiumSandbox, true);
	assert.equal(options.acceptDownloads, false);
	assert.equal(options.proxy?.bypass, "<-loopback>");
	assert.ok(options.proxy?.password);
	await assert.rejects(engine.run(local, { action: "tabs" }), /human control/);
	await assert.rejects(engine.run(scope, { action: "resume" }, reach), /changed/);
	await owner({ action: "resume" });
	assert.equal(
		(await agent({ action: "evaluate", script: `fetch("${other}",{mode:"no-cors"}).then(()=>true,()=>false)` }))
			.result,
		false,
	);
	assert.equal((await agent({ action: "evaluate", script: "fetch('/redirect').then(r=>r.status)" })).result, 403);
	assert.deepEqual(trapped, []);
	await agent({ action: "evaluate", script: "localStorage.test='remote'" });
	await engine.run(local, { action: "navigate", url: origin.href });
	assert.equal((await engine.run(local, { action: "evaluate", script: "localStorage.test ?? null" })).result, null);
	await engine.run({ ...local, agent: false }, { action: "takeover" });
	await assert.rejects(agent({ action: "tabs" }), /human control/);
	await owner({ action: "resume" });
	for (const url of [
		"https://untrusted.invalid",
		"file:///dev/null",
		"http://localhost:9000",
		`blob:${origin.href}`,
	]) {
		await assert.rejects(agent({ action: "navigate", url }), /approved/);
	}
	await assert.rejects(agent({ action: "upload", selector: "input", path: "demo" }), /unavailable/);
	await assert.rejects(agent({ action: "download", selector: "a", path: "demo" }), /unavailable/);
	await assert.rejects(owner({ action: "saveImage", x: 1, y: 1, path: "image.png" }), /unavailable/);
	await assert.rejects(owner({ action: "desktop", origin: origin.origin }), /unavailable/);
	await assert.rejects(agent({ action: "disconnect" }), /owner/);
	assert.ok(hits.includes("/"));
	await owner({ action: "takeover" });
	await owner({ action: "disconnect" });
	const disconnected = await engine.run(scope, { action: "state" }, reach);
	assert.equal(disconnected.remote?.machine, scope.machine);
	assert.equal(disconnected.remote?.paused, true);
	await engine.run(scope, { action: "resume" }, reach, scope.machine);
	assert.equal((await engine.run(scope, { action: "state" }, reach)).remote?.paused, false);
	await assert.rejects(agent({ action: "tabs" }), /owner/);
});

test("SSH never falls back to local loopback when the stdio helper fails", async (t) => {
	const { cleanup, home, host, origin, hits } = await fixture(t);
	const engine = new BrowserEngine(join(home, "profiles"), chromium);
	cleanup.defer(() => engine.close());
	const reach = async () => host;
	await engine.run(scope, { action: "connect", machine: scope.machine!, origin: origin.origin }, reach);
	const grant = (await engine.run(scope, { action: "state" }, reach)).state!.remote!.id;
	await host.connection.close();
	await assert.rejects(engine.run(scope, { action: "navigate", url: `${origin.href}probe` }, reach, grant));
	assert(!hits.includes("/probe"));
	assert.ok((await engine.run(scope, { action: "state" }, reach)).remote);
});

test("SSH approvals end on location or connection changes; stale pane input cannot launch local Chromium", async (t) => {
	const { cleanup, home, host, origin } = await fixture(t);
	const engine = new BrowserEngine(join(home, "profiles"), chromium);
	cleanup.defer(() => engine.close());
	const launch = t.mock.method(chromium, "launchPersistentContext");
	const reach = async () => host;
	const approve = { action: "connect", machine: scope.machine!, origin: origin.origin } as const;
	await engine.run(scope, approve, reach);
	const grant = (await engine.run(scope, { action: "state" }, reach)).state!.remote!.id;
	const local = { ...scope, machine: undefined };
	await assert.rejects(engine.run(local, { action: "state" }), /changed/);
	await assert.rejects(engine.run(local, { action: "type", text: "stale" }, undefined, grant), /changed/);
	assert.equal(launch.mock.callCount(), 1);
	assert.ok((await engine.run(scope, { action: "state" }, reach)).remote);
	await engine.run(scope, approve, reach);
	const replacement = await fixture(t);
	await assert.rejects(
		engine.run(scope, { action: "state" }, async () => replacement.host),
		/changed/,
	);
	assert.ok((await engine.run(scope, { action: "state" }, reach)).remote);
});

function probe(server: string, auth: string, origin: URL) {
	const req = request(server, { path: origin.href, headers: { Host: origin.host, "Proxy-Authorization": auth } });
	req.end();
	return once(req, "response");
}

test("a background request after access is revoked cannot start a helper", async (t) => {
	const { cleanup, host, origin, hits } = await fixture(t);
	let allowed = true;
	const lost = t.mock.fn();
	const { proxy, close } = await remoteProxy(
		async () => {
			if (!allowed) throw new Error("Access revoked");
			return host;
		},
		origin,
		lost,
	);
	cleanup.defer(close);
	const requests = t.mock.method(host.connection, "request");
	allowed = false;
	await assert.rejects(probe(proxy.server, credentials(proxy), origin));
	assert.equal(lost.mock.callCount(), 1);
	assert.equal(requests.mock.callCount(), 0);
	assert.deepEqual(hits, []);
});

test("restarting the daemon on the same connection cannot carry over SSH approval", async (t) => {
	const { cleanup, home, origin, hits } = await fixture(t);
	const daemon = piEnvDaemons().local!;
	let interrupt: () => void;
	const connection = new Connection({
		transport: async (token, events) => {
			const child = spawn(daemon, ["serve", "--token", token], { cwd: home });
			const exited = once(child, "exit");
			child.stdout.on("data", events.data);
			child.stderr.resume();
			interrupt = () => events.end("fixture lost transport");
			return {
				write(bytes) {
					child.stdin.write(bytes);
				},
				async close() {
					child.stdin.end();
					await exited;
				},
			};
		},
	});
	cleanup.defer(() => connection.close());
	const lost = t.mock.fn();
	const { proxy, close } = await remoteProxy(async () => ({ connection, home }), origin, lost);
	cleanup.defer(close);
	const before = await connection.session();
	interrupt!();
	assert.notEqual(await connection.session(), before);
	await assert.rejects(probe(proxy.server, credentials(proxy), origin));
	assert.equal(lost.mock.callCount(), 1);
	assert.deepEqual(hits, []);
});
