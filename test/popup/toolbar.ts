import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
import { BrowserEngine } from "../../engine.ts";
import type { Scope } from "../../protocol.ts";
import { tabFor, until } from "./chromium.ts";
import { toolbarTrial } from "./trial.ts";

test("a normal plugin cannot request an extension action", async (t) => {
	const { root } = await toolbarTrial(t);
	const engine = new BrowserEngine(join(root, "profiles"), chromium);
	t.after(() => engine.close());
	await assert.rejects(
		engine.run(
			{ agent: false, project: "project", conversation: "a", session: "a", folder: root },
			{ action: "openPopup", tab: "fake", url: "http://popup.test/" },
		),
		/private local owner/,
	);
});

test("bind a transient popup to one private conversation, page and pause", async (t) => {
	const { root, fixture } = await toolbarTrial(t);
	const engine = new BrowserEngine(join(root, "profiles"), chromium, undefined, fixture);
	t.after(() => engine.close());
	const a: Scope = { agent: false, project: "project", conversation: "a", session: "a", folder: root };
	const b = { ...a, conversation: "b", session: "b" };
	const state = async (scope: Scope) => (await engine.run(scope, { action: "state" })).state!;
	const launch = t.mock.method(chromium, "launchPersistentContext");
	const first = await state(a);
	const context = await launch.mock.calls[0].result!;
	const cdp = await context.browser()!.newBrowserCDPSession();
	const extensions = async () => (await cdp.send("Extensions.getExtensions")).extensions;
	const url = "http://popup.test/";
	await context.route("http://*.test/**", (route) =>
		route.fulfill({ contentType: "text/html", body: "<title>Initial</title>" }),
	);
	for (const scope of [a, b]) await engine.run({ ...scope, agent: true }, { action: "navigate", url });
	assert.equal(launch.mock.callCount(), 1);
	const [one, two] = context.pages();
	assert.notEqual((await tabFor(cdp, one)).windowId, (await tabFor(cdp, two)).windowId);
	const open = { action: "openPopup", tab: first.active, url } as const;
	const watch = () => until(async () => (await state(a)).popup, "first frame");
	assert.equal(first.toolbar, true);
	assert.deepEqual(await extensions(), []);
	for (const override of [
		{ agent: true },
		{ participant: true },
		{ locked: true },
		{ machine: "ssh" as Scope["machine"] },
	])
		await assert.rejects(engine.run({ ...a, ...override }, open), /owner/);
	await assert.rejects(engine.run(b, open), /page changed/);
	await engine.run(a, { action: "collaborate", enabled: true });
	assert.equal((await state(a)).control, "idle");
	await engine.run(a, open);
	const { id, jpeg, revision } = await watch();
	assert.ok(jpeg);
	const next = (await engine.run(a, { action: "state", popupSince: revision })).state?.popup;
	assert.ok(next);
	assert.equal(!!next.jpeg, next.revision !== revision);
	assert.equal((await state(b)).popup, undefined);
	assert.equal((await state(b)).control, "human");
	await assert.rejects(engine.run({ ...b, agent: true }, { action: "tabs" }), /human control/);
	await assert.rejects(engine.run(b, { action: "share", mode: "isolated" }), /popup/);
	await engine.run(b, { action: "dismissPopup", popup: id });
	assert.equal((await state(a)).popup?.id, id);
	await engine.run(b, { action: "resume" });
	assert.deepEqual(await extensions(), []);
	await engine.run(a, { action: "popupClick", popup: id, x: 40, y: 150 });
	assert.equal((await state(a)).control, "idle");
	await engine.run(a, open);
	assert.notEqual((await watch()).id, id);
	await engine.run(a, { action: "new", url });
	assert.equal((await state(a)).popup, undefined);
	assert.deepEqual(await extensions(), []);
	await engine.run(a, { action: "switch", tab: first.active });
	await engine.run(a, open);
	await watch();
	await engine.run(a, { action: "switch", tab: (await state(a)).tabs[1].id });
	assert.deepEqual(await extensions(), []);
	await engine.run(b, { action: "share", mode: "authenticated", confirmSignIns: true });
	const shared = { ...b, grant: engine.grantFor("b") };
	for (const scope of [a, shared, { ...shared, participant: true }]) {
		assert.equal((await state(scope)).toolbar, undefined);
		await assert.rejects(engine.run(scope, open), /private/);
	}
	await engine.run(shared, { action: "share", mode: "private" });
	assert.equal((await state(a)).toolbar, true);
	await engine.run(a, { action: "switch", tab: first.active });
	await engine.run(a, open);
	await watch();
	// Force cleanup's uninstall to fail: Chromium has already removed it.
	const closed = context.waitForEvent("close", { timeout: 5000 });
	await cdp.send("Extensions.uninstall", { id: (await extensions())[0].id });
	await closed;
	await engine.run(a, { action: "resume" });
	assert.equal((await state(a)).control, "idle");
});
