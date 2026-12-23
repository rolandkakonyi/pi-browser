/// <reference lib="esnext.disposable" />
import assert from "node:assert/strict";
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
import { BrowserEngine } from "../engine.ts";
import { tabFor, until } from "../popup-cdp.ts";
import { readAction } from "../private-action.ts";
import type { Scope } from "../protocol.ts";
import { actionFixture } from "./popup/action.ts";

test("snapshot a flat local action and reject unsupported permissions, remote paths and symlinks", async (t) => {
	const { root, fixture } = await actionFixture(t);
	const path = join(fixture, "manifest.json");
	const manifest = JSON.parse(await readFile(path, "utf8"));
	await assert.rejects(readAction("relative"));
	for (const override of [
		{ manifest_version: 2 },
		{ permissions: ["activeTab", "tabs"] },
		{ permissions: ["scripting"] },
		{ host_permissions: ["<all_urls>"] },
		{ optional_permissions: ["clipboardRead"] },
		{ background: { service_worker: "popup.js" } },
		{ content_scripts: [] },
		{ action: { default_popup: "https://example.test/" } },
		{ action: { default_popup: "../popup.html" } },
		{ action: { default_popup: "missing.html" } },
	]) {
		await writeFile(path, JSON.stringify({ ...manifest, ...override }));
		await assert.rejects(readAction(fixture), /Unsupported/);
	}
	await writeFile(join(fixture, "menu.html"), "Menu");
	await writeFile(path, JSON.stringify({ ...manifest, action: { default_popup: "menu.html" } }));
	const action = await readAction(fixture);
	assert.equal(action.popup, "menu.html");
	await writeFile(path, "{}");
	await writeFile(join(fixture, "menu.html"), "Changed");
	const copy = await action.stage(join(root, "profile"));
	assert.equal(await readFile(join(copy, "menu.html"), "utf8"), "Menu");
	const staged = JSON.parse(await readFile(join(copy, "manifest.json"), "utf8"));
	assert.match(staged.content_security_policy.extension_pages, /default-src 'none'/);
	await symlink(root, join(fixture, "link"), "junction");
	await assert.rejects(readAction(fixture), /Unsupported action file/);
});

test("extension actions are off by default", async (t) => {
	const { root } = await actionFixture(t);
	const engine = new BrowserEngine(join(root, "profiles"), chromium);
	await using cleanup = new AsyncDisposableStack();
	cleanup.defer(() => engine.close());
	await assert.rejects(
		engine.run(
			{ agent: false, project: "project", conversation: "a", session: "a", folder: root },
			{ action: "openPopup", tab: "fake", url: "http://popup.test/", confirmAction: "fake" },
		),
		/private local owner/,
	);
});

test("bind a transient popup to one private conversation, page and pause", async (t) => {
	const { root, fixture } = await actionFixture(t);
	const action = await readAction(fixture);
	let streaming: string | undefined;
	const engine = new BrowserEngine(
		join(root, "profiles"),
		chromium,
		undefined,
		action,
		(project) => streaming === project,
	);
	// actionFixture registered directory removal first. Release Chromium’s
	// profile lock before the test runner starts those FIFO after hooks.
	await using cleanup = new AsyncDisposableStack();
	cleanup.defer(() => engine.close());
	const a: Scope = { agent: false, project: "project", conversation: "a", session: "a", folder: root };
	const b = { ...a, conversation: "b", session: "b" };
	let popupId: string | undefined;
	const state = async (scope: Scope) => (await engine.run(scope, { action: "state", popupId })).state!;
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
	const open = { action: "openPopup", tab: first.active, url, confirmAction: action.info.id } as const;
	const launchPopup = async () => {
		popupId = (await engine.run(a, open)).popupId;
		assert.ok(popupId);
		return until(async () => (await state(a)).popup, "first frame");
	};
	streaming = a.project;
	assert.equal((await state(b)).toolbar, undefined);
	await assert.rejects(engine.run(a, open), /private/);
	streaming = undefined;
	const otherTab = (await state(b)).active;
	assert.ok(engine.videoTab(b, otherTab));
	assert.deepEqual(first.toolbar, action.info);
	assert.equal(first.toolbar?.name, "Popup probe");
	await assert.rejects(engine.run(a, { ...open, confirmAction: "stale" }), /Confirm/);
	assert.deepEqual(await extensions(), []);
	for (const override of [
		{ agent: true },
		{ participant: true },
		{ noFiles: true },
		{ locked: true },
		{ machine: "ssh" as Scope["machine"] },
	])
		await assert.rejects(engine.run({ ...a, ...override }, open), /owner/);
	await assert.rejects(engine.run(b, open), /page changed/);
	await engine.run(a, { action: "collaborate", enabled: true });
	assert.equal((await state(a)).control, "idle");
	const { id, jpeg, revision } = await launchPopup();
	assert.equal(engine.videoTab(b, otherTab), undefined);
	assert.ok(jpeg);
	assert.equal((await engine.run(a, { action: "state" })).state?.popup, undefined);
	const snapshot = await state(a);
	assert.equal(snapshot.popup?.width, 336);
	assert.equal(engine.waitForChange(a, snapshot.revision, id, revision - 1), undefined);
	// Freeze the idle metadata timeout: a changed popup on a quiet page must
	// wake the same frame request, not require a separate stream or timer.
	t.mock.timers.enable({ apis: ["setTimeout"] });
	try {
		const wait = engine.waitForChange(a, snapshot.revision, id, snapshot.popup.revision);
		assert.ok(wait);
		await engine.run(a, { action: "popupClick", popup: id, x: 80, y: 65 });
		await wait;
	} finally {
		t.mock.timers.reset();
	}
	assert.notEqual((await state(a)).popup?.revision, snapshot.popup.revision);
	await one.evaluate(() => {
		document.body.innerHTML = "<input autofocus>";
		document.querySelector("input")!.focus();
	});
	await engine.run(a, { action: "type", text: "Not for the page" });
	await engine.run(a, { action: "popupKey", popup: id, key: "Q" });
	assert.equal(await one.locator("input").inputValue(), "");
	const next = (await engine.run(a, { action: "state", popupId, popupSince: revision })).state?.popup;
	assert.ok(next);
	assert.equal(!!next.jpeg, next.revision !== revision);
	assert.equal((await state(b)).popup, undefined);
	assert.equal((await state(b)).control, "human");
	await assert.rejects(engine.run({ ...b, agent: true }, { action: "tabs" }), /human control/);
	await assert.rejects(engine.run(b, { action: "share", mode: "isolated" }), /popup/);
	await assert.rejects(engine.run(b, { action: "share", mode: "authenticated", confirmSignIns: true }), /popup/);
	await assert.rejects(engine.run(b, { ...open, tab: (await state(b)).active }), /existing/);
	await engine.run(b, { action: "dismissPopup", popup: id });
	assert.equal((await state(a)).popup?.id, id);
	await engine.run(b, { action: "resume" });
	assert.ok(engine.videoTab(b, otherTab));
	assert.deepEqual(await extensions(), []);
	await engine.run(a, { action: "popupClick", popup: id, x: 40, y: 150 });
	assert.equal((await state(a)).control, "idle");
	assert.notEqual((await launchPopup()).id, id);
	await engine.run(a, { action: "new", url });
	assert.equal((await state(a)).popup, undefined);
	assert.deepEqual(await extensions(), []);
	await engine.run(a, { action: "switch", tab: first.active });
	await launchPopup();
	await engine.run(a, { action: "switch", tab: (await state(a)).tabs[1].id });
	assert.deepEqual(await extensions(), []);
	await engine.run(b, { action: "share", mode: "authenticated", confirmSignIns: true });
	const shared = { ...b, grant: engine.grantFor("b") };
	for (const scope of [a, shared, { ...shared, participant: true }]) {
		assert.equal((await state(scope)).toolbar, undefined);
		await assert.rejects(engine.run(scope, open), /private/);
	}
	await engine.run(shared, { action: "share", mode: "private" });
	assert.deepEqual((await state(a)).toolbar, action.info);
	await engine.run(a, { action: "switch", tab: first.active });
	await launchPopup();
	await engine.run(a, { action: "navigate", url });
	assert.deepEqual(await extensions(), []);
	// Fail the popup's own uninstall. A competing uninstall can close the
	// context before Chromium acknowledges the test command on Windows.
	const browser = context.browser()!;
	const rootSession = await browser.newBrowserCDPSession();
	t.mock.method(browser, "newBrowserCDPSession", async () => rootSession, { times: 1 });
	const send = rootSession.send.bind(rootSession);
	let failed = false;
	t.mock.method(rootSession, "send", async (...args: Parameters<typeof send>) => {
		if (args[0] === "Extensions.uninstall") {
			failed = true;
			throw new Error("Uninstall failed");
		}
		return send(...args);
	});
	const final = await launchPopup();
	const closed = context.waitForEvent("close", { timeout: 5000 });
	await assert.rejects(engine.run(a, { action: "dismissPopup", popup: final.id }), /Action closed/);
	assert.ok(failed);
	await closed;
	const profile = launch.mock.calls[0].arguments[0];
	assert.ok(!(await readdir(profile)).includes("Pi Browser Action"));
	// Simulate staging files left by a process exit, then acquire the profile again.
	await mkdir(join(profile, "Pi Browser Action"));
	await engine.run(a, { action: "new" });
	assert.ok(!(await readdir(profile)).includes("Pi Browser Action"));
	await engine.run(a, { action: "resume" });
	assert.equal((await state(a)).control, "idle");
});
