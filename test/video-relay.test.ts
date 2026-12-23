import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter, getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import { type TestContext, test } from "node:test";
import { relayConfig, startRelay } from "../video-relay.ts";

const config = { address: "127.0.0.1", binary: process.execPath, port: 43210 };
const listen = `${config.address}:${config.port}`;

test("relay requires an executable, a concrete local IPv4 interface and an explicit unprivileged port", async (t) => {
	const spawn = t.mock.method(childProcess, "spawn", () => assert.fail("unexpected launch"));
	function set(key: string, value: string) {
		const previous = process.env[key];
		t.after(() => {
			if (previous === undefined) delete process.env[key];
			else process.env[key] = previous;
		});
		process.env[key] = value;
	}
	set("PI_BROWSER_MOQ_RELAY", config.binary);
	set("PI_BROWSER_MOQ_ADDRESS", config.address);
	set("PI_BROWSER_MOQ_PORT", String(config.port));
	assert.deepEqual(relayConfig(), config);
	for (const [key, values] of Object.entries({
		PI_BROWSER_MOQ_RELAY: ["", "moq-relay", import.meta.dirname],
		PI_BROWSER_MOQ_ADDRESS: ["", "0.0.0.0", "224.0.0.1", "255.255.255.255", "localhost", "127.1", "::1"],
		PI_BROWSER_MOQ_PORT: ["", "0", "1023", "65536", "1e4", "2000.5", "2000x"],
	})) {
		const valid = process.env[key];
		for (const value of values) {
			process.env[key] = value;
			assert.equal(relayConfig(), undefined);
		}
		process.env[key] = valid;
	}
	await assert.rejects(startRelay(config, AbortSignal.abort()));
	await assert.rejects(startRelay({ ...config, port: 0 }, new AbortController().signal));
	assert.equal(spawn.mock.callCount(), 0);
});

function fixture(t: TestContext, quic = listen) {
	const abort = new AbortController();
	t.after(() => abort.abort());
	const child = Object.assign(new EventEmitter(), { stderr: new PassThrough(), kill: t.mock.fn() });
	let callback = "";
	t.mock.method(childProcess, "spawn", (_: string, args: string[]) => {
		callback = args[args.indexOf("--auth-url") + 1];
		child.stderr.write(`listening addr=127.0.0.1:12345 kind="http"\nlistening addr=${quic} kind="quic"\n`);
		return child;
	});
	const request = fetch;
	const certificate = t.mock.method(globalThis, "fetch", () => Promise.resolve(new Response("a".repeat(64))));
	return {
		abort,
		certificate,
		child,
		start: () => startRelay(config, abort.signal),
		post: (body: object, url = callback) => request(url, { method: "POST", body: JSON.stringify(body) }),
		root: () => new URL(callback).origin,
	};
}

test("only matching WebTransport connections redeem one path-bound grant per role", async (t) => {
	const { start, post, root, child, abort } = fixture(t);
	const relay = await start();
	const publisher = new URL(relay.publisher.url);
	const viewer = new URL(relay.viewer.url);
	assert.ok(publisher.host === listen && publisher.pathname === viewer.pathname && publisher.search !== viewer.search);
	const event = {
		relay: "moq-relay/0.22.4",
		event: "connect",
		transport: "webtransport",
		alpn: "moqt-22",
		host: config.address,
		local: listen,
		path: viewer.pathname,
		query: viewer.search.slice(1),
	};
	assert.equal((await post(event, root())).status, 403);
	for (const change of [
		{ query: "" },
		{ path: "/" },
		{ event: "attach" },
		{ relay: "unknown" },
		{ alpn: "other" },
		{ local: "127.0.0.1:1234" },
		{ host: "localhost" },
		{ transport: "http" },
		{ transport: "websocket" },
	])
		assert.equal((await post({ ...event, ...change })).status, 403);
	const attempts = await Promise.all([post(event), post(event)]);
	assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 403]);
	assert.deepEqual(await attempts.find((r) => r.ok)?.json(), { subscribe: ["screen"] });
	const produce = { ...event, query: publisher.search.slice(1) };
	assert.deepEqual(await (await post(produce)).json(), { publish: ["screen"] });
	assert.equal((await post(produce)).status, 403);
	abort.abort();
	relay.close();
	assert.equal(child.kill.mock.callCount(), 1);
	await assert.rejects(post(event));
});

test("unexpected relay exit closes admission and releases the abort listener", async (t) => {
	const { start, child, post, abort } = fixture(t);
	await start();
	child.emit("exit", 1);
	assert.equal(getEventListeners(abort.signal, "abort").length, 0);
	await assert.rejects(post({}));
});

test("revocation while reading the pin never hands out credentials", async (t) => {
	const { abort, certificate, start, child, post } = fixture(t);
	certificate.mock.mockImplementation(() => {
		abort.abort();
		return Promise.resolve(new Response("a".repeat(64)));
	});
	await assert.rejects(start());
	assert.equal(child.kill.mock.callCount(), 1);
	await assert.rejects(post({}));
});

test("mismatched bound port fails closed", async (t) => {
	const { start, child, post } = fixture(t, "127.0.0.1:1234");
	await assert.rejects(start());
	assert.equal(child.kill.mock.callCount(), 1);
	await assert.rejects(post({}));
});
