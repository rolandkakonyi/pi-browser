import assert from "node:assert/strict";
import childProcess, { ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { BrowserEngine } from "../engine.ts";
import type { BrowserState, Command, Scope } from "../protocol.ts";

async function fixture(t: TestContext, idle?: number) {
	const root = await mkdtemp(join(tmpdir(), "pi-roam-browser-"));
	const folder = join(root, "project");
	await mkdir(folder);
	const engine = new BrowserEngine(join(root, "profiles"), chromium, idle);
	const server = createServer((req, res) => {
		if (req.url === "/file") {
			res.writeHead(200, { "content-disposition": "attachment; filename=demo.txt" });
			res.end("from Chromium");
			return;
		}
		res.writeHead(200, { "content-type": "text/html" });
		res.end(`<!doctype html><title>Browser test</title>
			<style>body{height:2500px}#button{display:block;color:rgb(10,20,30);width:100px;height:40px}</style>
			<button id="button" onclick="this.textContent='Done'">Start</button>
			<input id="text"><input type="file" id="file"><a href="/file" download>Download</a>
			<script>console.log('loaded')</script>`);
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	t.after(async () => {
		await engine.close();
		server.close();
		await rm(root, { recursive: true, force: true });
	});
	const address = server.address();
	assert(address && typeof address !== "string");
	const url = `http://127.0.0.1:${address.port}/`;
	const scope = { folder, conversation: "main", project: "project", agent: true };
	const run = (command: Command, override?: Partial<Scope>) => engine.run({ ...scope, ...override }, command);
	const human = (command: Command) => run(command, { agent: false });
	const state = async (since?: number) => (await human({ action: "state", since })).state!;
	const evaluate = async (script: string) => (await run({ action: "evaluate", script })).result;
	return { url, run, human, evaluate, state, engine, folder, root };
}

async function until(state: () => Promise<BrowserState>, matches: (snapshot: BrowserState) => boolean) {
	const deadline = Date.now() + 5000;
	do {
		const snapshot = await state();
		if (matches(snapshot)) return snapshot;
		await delay(30);
	} while (Date.now() < deadline);
	assert.fail("Timed out waiting for browser state");
}

test("pane measurements resize automatic tabs without taking over or replacing an agent's viewport", async (t) => {
	const { human, run, evaluate } = await fixture(t);
	const pane = { width: 509, height: 714 };
	const first = (await human({ action: "state", pane })).state!;
	assert.equal(first.control, "idle");
	assert.deepEqual(await evaluate("[innerWidth, innerHeight]"), [509, 714]);
	await run({ action: "resize", width: 375, height: 720 });
	const fixed = (await human({ action: "state", pane })).state!;
	assert.equal(fixed.fitPane, false);
	assert.deepEqual(await evaluate("[innerWidth, innerHeight]"), [375, 720]);
	await run({ action: "new" });
	assert.deepEqual((await human({ action: "state", pane })).state!.viewport, pane);
	await run({ action: "switch", tab: first.active });
	assert.equal((await human({ action: "state", pane })).state!.fitPane, false);
});

test("unchanged frames wait for new pixels, takeover or a bounded metadata refresh", async (t) => {
	const { engine, state, human, run, evaluate, folder } = await fixture(t);
	const scope = { project: "project", conversation: "main", agent: false, folder };
	const initial = await until(state, (s) => !!s.frame);
	const wait = (revision: number) => engine.waitForChange(scope, revision);
	assert.equal(wait(initial.revision - 1), undefined);
	assert.equal(engine.waitForChange({ ...scope, conversation: "other" }, initial.revision), undefined);
	// Freeze only the deadline: a slow renderer must not let the 200 ms
	// fallback satisfy the assertion about a pixel-driven wake.
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const viewers = [wait(initial.revision), wait(initial.revision)];
	assert.ok(viewers.every(Boolean));
	await evaluate("document.body.style.background = 'teal'");
	await Promise.all(viewers);
	const changed = await state(initial.revision);
	assert.ok(changed.frame);
	assert.ok(changed.revision > initial.revision);

	let refreshed = false;
	const quiet = wait(changed.revision)!.then(() => {
		refreshed = true;
	});
	t.mock.timers.tick(199);
	await Promise.resolve();
	assert.equal(refreshed, false);
	t.mock.timers.tick(1);
	await quiet;
	const paused = wait(changed.revision);
	assert.ok(paused);
	await human({ action: "takeover" });
	await paused;
	await assert.rejects(run({ action: "tabs" }), /human control/);
	const resumed = wait(changed.revision);
	assert.ok(resumed);
	await human({ action: "resume" });
	await resumed;
	assert.equal((await state()).control, "idle");
});

test("a delayed title does not block pane frames or supply an agent's tab list", async (t) => {
	const { url, run, state, evaluate } = await fixture(t);
	const launch = t.mock.method(chromium, "launchPersistentContext");
	await run({ action: "navigate", url });
	const context = await launch.mock.calls[0].result!;
	const pending = Promise.withResolvers<string>();
	const title = t.mock.method(context.pages()[0], "title", () => pending.promise, { times: 1 });
	const initial = await until(state, (s) => !!s.frame);
	assert.equal(initial.tabs[0].title, "");
	assert.equal(title.mock.callCount(), 1);
	pending.resolve("Browser test");
	await until(state, (s) => s.tabs[0].title === "Browser test");
	await evaluate('document.title = "Updated"');
	const tabs = (await run({ action: "tabs" })).result as BrowserState;
	assert.equal(tabs.tabs[0].title, "Updated");
	await until(state, (s) => s.tabs[0].title === "Updated");
});

test("screencast pixels match the viewport on high-density displays", async (t) => {
	const { state, evaluate, run } = await fixture(t);
	const launch = chromium.launchPersistentContext.bind(chromium);
	t.mock.method(chromium, "launchPersistentContext", (...[profile, options]: Parameters<typeof launch>) =>
		launch(profile, {
			...options,
			args: [...(options?.args ?? []), "--screen-info={1920x1080 devicePixelRatio=2}"],
		}),
	);
	const { frame, viewport } = await until(state, (s) => !!s.frame);
	const dimensions = (jpeg: string) =>
		evaluate(`(async () => {
		const image = new Image();
		image.src = "data:image/jpeg;base64,${jpeg}";
		await image.decode();
		return { width: image.naturalWidth, height: image.naturalHeight };
	})()`);
	const scale = process.env.PI_BROWSER_DEVICE_SCALE === "2" ? 2 : 1;
	assert.deepEqual(await dimensions(Buffer.from(frame!).toString("base64")), {
		width: viewport.width * scale,
		height: viewport.height * scale,
	});
	const screenshot = (await run({ action: "screenshot" })).screenshot!;
	assert.deepEqual(await dimensions(screenshot), viewport);

	const mobile = { width: 412, height: 674 };
	const { revision } = await state();
	await run({ action: "resize", ...mobile });
	const resized = await until(
		() => state(revision),
		(s) => !!s.frame,
	);
	assert.deepEqual(await dimensions(Buffer.from(resized.frame!).toString("base64")), {
		width: mobile.width * scale,
		height: mobile.height * scale,
	});
});

test("Chromium renders revisioned JPEG frames, accepts input and captures matching DOM, style and region data", async (t) => {
	const { url, run, human, state, evaluate } = await fixture(t);
	await run({ action: "navigate", url });
	const initial = await until(state, (s) => !!s.frame);
	assert.deepEqual([...initial.frame!.subarray(0, 3)], [0xff, 0xd8, 0xff]);
	await until(state, (s) => s.tabs[0].title === "Browser test");
	const after = await state(initial.revision);
	assert.equal(Boolean(after.frame), after.revision !== initial.revision);
	assert.match(String((await run({ action: "read" })).result), /Start/);
	await run({ action: "mouse", event: "click", x: 20, y: 20 });
	assert.equal(await evaluate("document.querySelector('#button').textContent"), "Done");
	await run({ action: "fill", selector: "#text", text: "abc" });
	await run({ action: "key", key: "ArrowLeft" });
	await run({ action: "type", text: "!" });
	assert.equal(await evaluate("document.querySelector('#text').value"), "ab!c");
	await run({ action: "resize", width: 375, height: 720 });
	assert.deepEqual(await evaluate("Promise.resolve([innerWidth,innerHeight])"), [375, 720]);
	await run({ action: "scroll", dx: 0, dy: 200 });
	await until(state, (s) => s.revision > initial.revision && s.scroll?.y === 200);
	await evaluate("scrollTo(0,0)");
	await until(state, (s) => s.scroll?.y === 0);
	assert.match((await run({ action: "screenshot" })).screenshot!, /^\/9j\//);
	const { annotation } = await human({ action: "annotate", x: 20, y: 20 });
	assert.match(annotation!.element!, /#button/);
	assert.equal(annotation!.styles!.color, "rgb(10, 20, 30)");
	assert.equal(annotation!.region.width, 100);
	assert.deepEqual(annotation!.viewport, { width: 375, height: 720 });
	assert.match(annotation!.screenshot, /^\/9j\//);
	const region = { x: 11, y: 15, width: 104, height: 67 };
	assert.deepEqual((await human({ action: "annotate", ...region })).annotation!.region, region);
});

test("discarding a pane gesture releases Chromium's mouse on the original tab without taking control back", async (t) => {
	const { human, run, state, url } = await fixture(t);
	await run({ action: "navigate", url });
	const first = (await state()).active;
	const down = () => human({ action: "mouse", event: "down", x: 250, y: 120 });
	async function buttons(send: typeof human) {
		await send({ action: "evaluate", script: "window.onmousemove = e => window.buttons = e.buttons; void 0" });
		await send({ action: "mouse", event: "move", x: 265, y: 120 });
		return (await send({ action: "evaluate", script: "window.buttons" })).result;
	}

	await down();
	assert.equal(await buttons(human), 1);
	await human({ action: "state", pane: { width: 520, height: 380 } });
	assert.equal(await buttons(human), 0);
	await down();
	await human({ action: "navigate", url: `${url}next` });
	assert.equal(await buttons(human), 0);
	await down();
	await human({ action: "new", url });
	const second = (await state()).active;
	await down();
	await human({ action: "switch", tab: first });
	assert.equal(await buttons(human), 0);
	await human({ action: "switch", tab: second });
	assert.equal(await buttons(human), 0);
	await down();
	await human({ action: "resume" });
	assert.equal(await buttons(run), 0);
	assert.equal((await state()).control, "idle");

	// Pane layout changes must leave the agent's own drag alone.
	await run({ action: "mouse", event: "down", x: 250, y: 120 });
	await human({ action: "state", pane: { width: 650, height: 420 } });
	assert.equal(await buttons(run), 1);
	await run({ action: "mouse", event: "up", x: 265, y: 120 });
});

test("a failed screencast start does not leave the tab permanently disconnected", async (t) => {
	const { run, state, url } = await fixture(t);
	const launch = t.mock.method(chromium, "launchPersistentContext");
	await run({ action: "navigate", url });
	const context = await launch.mock.calls[0].result!;
	const session = await context.newCDPSession(context.pages()[0]);
	t.mock.method(context, "newCDPSession", async () => session, { times: 1 });
	const detach = t.mock.method(session, "detach");
	const send = session.send.bind(session);
	t.mock.method(session, "send", async (...args: Parameters<typeof send>) => {
		if (args[0] === "Page.startScreencast") throw new Error("Not attached to an active page");
		return send(...args);
	});
	await assert.rejects(state(), /Not attached/);
	const restored = await until(state, (s) => !!s.frame);
	assert.equal(restored.tabs[0].url, url);
	assert.equal(detach.mock.callCount(), 1);
});

test("manual sign-in releases the project profile, stays private through exit, then resumes in the background", async (t) => {
	const { run, human, state, url, evaluate } = await fixture(t);
	const origin = new URL(url).origin;
	const desktop = { action: "desktop", origin } as const;
	const launch = t.mock.method(chromium, "launchPersistentContext");
	await run({ action: "navigate", url: `${url}login?private=ignored#secret` });
	await evaluate('localStorage.fixture="persistent"');
	await run({ action: "new" }, { conversation: "other" });
	const context = await launch.mock.calls[0].result!;
	await assert.rejects(run(desktop), /owner/);
	await assert.rejects(run({ action: "returnToPane" }), /owner/);
	await assert.rejects(human({ ...desktop, origin: "https://different.test" }), /site changed/);
	assert.equal(context.pages().length, 2);

	// The child is a stand-in. CI never needs an interactive display.
	if (process.platform === "linux" && process.env.DISPLAY === undefined) {
		process.env.DISPLAY = ":fixture";
		t.after(() => {
			delete process.env.DISPLAY;
		});
	}
	const child = new ChildProcess();
	const spawn = t.mock.method(childProcess, "spawn", () => child);
	await human(desktop);
	assert.equal(context.pages().length, 0);
	assert.equal(spawn.mock.callCount(), 1);
	const [exe, args] = spawn.mock.calls[0].arguments;
	spawn.mock.restore();
	assert.equal(exe, chromium.executablePath());
	assert(Array.isArray(args));
	assert.equal(args.at(-1), origin);
	assert(args.includes(`--user-data-dir=${launch.mock.calls[0].arguments[0]}`));
	assert(args.includes("--disable-extensions"));
	assert.doesNotMatch(args.join(" "), /private=ignored|#secret|--remote-debugging|--enable-automation|--no-sandbox/);
	child.emit("spawn");
	const paused = await state();
	assert.equal(paused.desktop, "open");
	assert.equal(paused.frame, undefined);
	assert.deepEqual(paused.tabs, []);
	await assert.rejects(human({ action: "resume" }), /Quit desktop/);
	await assert.rejects(human({ action: "returnToPane" }), /Quit desktop/);
	await assert.rejects(human({ action: "new" }), /Quit desktop/);
	await assert.rejects(run({ action: "tabs" }, { conversation: "other" }), /human control/);
	child.emit("close", 0, null);
	assert.equal((await state()).desktop, "closed");
	await assert.rejects(evaluate("document.title"), /human control/);
	assert.equal(launch.mock.callCount(), 1);
	await human({ action: "returnToPane" });
	assert.equal((await state()).tabs[0].url, url);
	await assert.rejects(run({ action: "screenshot" }), /human control/);
	await human({ action: "resume" });
	assert.equal(await evaluate("localStorage.fixture"), "persistent");
	assert.equal(launch.mock.calls[1].arguments[1]?.headless, true);
});

test("a sign-in popup opens in the same conversation and can return a result to its opener", async (t) => {
	const { url, run, state, evaluate, human } = await fixture(t);
	await run({ action: "navigate", url });
	const opener = (await state()).active;
	await evaluate(`window.addEventListener("message",e=>document.title=e.data);
		document.querySelector("button").onclick=()=>window.open("/signin","login","popup");true`);
	await human({ action: "mouse", event: "click", x: 20, y: 20 });
	const popup = await until(state, (s) => s.active !== opener && s.tabs.some((tab) => tab.url === `${url}signin`));
	assert.equal(popup.control, "human");
	await human({ action: "evaluate", script: 'window.opener.postMessage("Signed in",location.origin)' });
	await human({ action: "close", tab: popup.active });
	await until(state, (s) => s.active === opener && s.tabs[0].title === "Signed in");
});

test("page search wraps and private pane commands are not available to agents", async (t) => {
	const { run, url, human, state, evaluate } = await fixture(t);
	await run({ action: "navigate", url });
	await evaluate('document.body.innerHTML="<p>needle one</p><p>needle two</p>"');
	for (const action of ["image", "link", "context"] as const)
		await assert.rejects(run({ action, x: 0, y: 0 }), /owner/);
	await assert.rejects(run({ action: "selection" }), /owner/);
	await human({ action: "link", x: 0, y: 0 });
	assert.equal((await state()).control, "idle");
	for (const [backwards, expected] of [
		[false, "needle one"],
		[false, "needle two"],
		[false, "needle one"],
		[true, "needle two"],
	] as const) {
		assert.equal((await human({ action: "find", query: "NEEDLE", backwards })).result, true);
		assert.equal(
			(await human({ action: "evaluate", script: "getSelection().anchorNode.textContent" })).result,
			expected,
		);
	}
	assert.equal((await human({ action: "find", query: "missing" })).result, false);
});

test("project authentication persists, tabs are conversation-scoped and other profiles stay isolated", async (t) => {
	const { url, engine, state, run, evaluate } = await fixture(t);
	await run({ action: "new", url });
	const first = await state();
	assert.equal(first.tabs.length, 1);
	await evaluate('document.cookie="test=one; max-age=600"');
	await run({ action: "new", url: `${url}two` });
	assert.equal((await state()).tabs.length, 2);
	await run({ action: "switch", tab: first.active });
	assert.equal(await evaluate("location.href"), url);
	const other = { conversation: "other" };
	await run({ action: "navigate", url }, other);
	await assert.rejects(run({ action: "switch", tab: first.active }, other), /not found/);
	assert.equal((await run({ action: "evaluate", script: "document.cookie" }, other)).result, "test=one");
	await run({ action: "close", tab: first.active });
	assert.equal(await evaluate("location.pathname"), "/two");
	await engine.close();
	await run({ action: "navigate", url });
	assert.equal(await evaluate("document.cookie"), "test=one");
	const different = { project: "other" };
	await run({ action: "navigate", url }, different);
	assert.equal((await run({ action: "evaluate", script: "document.cookie" }, different)).result, "");
	await assert.rejects(run({ action: "navigate", url: "file:///etc/hosts" }), /HTTP/);
});

test("a private video source expires on a tab switch or grant change", async (t) => {
	const { engine, folder, state, human, run } = await fixture(t);
	const { active } = await until(state, (s) => !!s.frame);
	const owner = { project: "project", conversation: "main", agent: false, folder, session: "test" };
	assert.ok(engine.videoTab(owner, active));
	for (const change of [
		{ agent: true },
		{ participant: true },
		{ locked: true },
		{ conversation: "other" },
		{ project: "other" },
	]) {
		assert.equal(engine.videoTab({ ...owner, ...change }, active), undefined);
	}
	await assert.rejects(run({ action: "video", tab: active }), /reserved/);
	await human({ action: "new" });
	assert.equal(engine.videoTab(owner, active), undefined);
	await human({ action: "switch", tab: active });
	assert.ok(engine.videoTab(owner, active));
	await run({ action: "share", mode: "isolated" }, owner);
	assert.equal(engine.videoTab(owner, active), undefined);
	assert.equal(engine.videoTab({ ...owner, grant: engine.grantFor("test") }, active), undefined);
});

test("isolated sharing starts fresh, restricts participants and revokes their access", async (t) => {
	const { engine, run, human, state, evaluate, url } = await fixture(t);
	await run({ action: "navigate", url });
	await evaluate('localStorage.private="owner"');
	const privateTab = (await state()).active;
	const owner = { session: "session", agent: false };
	await run({ action: "share", mode: "isolated" }, owner);
	const grant = engine.grantFor("session")!;
	const member = { ...owner, grant, participant: true, noFiles: true };
	const shared = { ...owner, grant };
	const agent = { ...shared, agent: true };
	await run({ action: "navigate", url }, agent);
	assert.equal((await run({ action: "evaluate", script: "localStorage.private" }, agent)).result, undefined);
	const tab = (await run({ action: "state", pane: { width: 536, height: 619 } }, shared)).state!;
	assert.notEqual(tab.active, privateTab);
	const viewed = (await run({ action: "state", pane: { width: 633, height: 211 } }, member)).state!;
	assert.equal(viewed.active, tab.active);
	assert.deepEqual(viewed.viewport, tab.viewport);
	await run({ action: "mouse", event: "click", x: 20, y: 20 }, member);
	await assert.rejects(run({ action: "tabs" }), /human control/);
	await assert.rejects(run({ action: "resume" }, member), /Only the owner/);
	for (const target of [
		{ tab: privateTab, url },
		{ tab: tab.active, url: `${url}different` },
	]) {
		await assert.rejects(run({ action: "upload", selector: "#file", path: "input", target }, shared), /page changed/);
	}
	await assert.rejects(run({ action: "share", mode: "private" }, member), /Only the owner/);
	await assert.rejects(run({ action: "collaborate", enabled: true }, member), /Only the owner/);
	await assert.rejects(run({ action: "desktop", origin: url }, member), /private browser/);
	await assert.rejects(run({ action: "saveImage", x: 1, y: 1, path: "out" }, member), /hands-on/);
	await human({ action: "resume" });
	assert.equal(
		(await run({ action: "evaluate", script: "document.querySelector('button').textContent" }, agent)).result,
		"Done",
	);
	await run({ action: "share", mode: "private" }, shared);
	await assert.rejects(run({ action: "state" }, member), /sharing changed/);
	assert.equal(await evaluate("localStorage.private"), "owner");
	assert.equal((await state()).active, privateTab);
});

test("authenticated sharing needs confirmation and reuses only the profile, not private tabs", async (t) => {
	const { engine, run, state, evaluate, url } = await fixture(t);
	await run({ action: "navigate", url });
	await evaluate('localStorage.session="synthetic"');
	const original = (await state()).active;
	const owner = { session: "session", agent: false };
	const share = { action: "share", mode: "authenticated" } as const;
	await assert.rejects(run(share, owner), /Confirm sharing/);
	await run({ ...share, confirmSignIns: true }, owner);
	const grant = engine.grantFor("session")!;
	const shared = { ...owner, grant };
	const agent = { ...shared, agent: true };
	const guest = { ...shared, participant: true };
	const sharedTab = (await run({ action: "state" }, guest)).state!;
	assert.notEqual(sharedTab.active, original);
	await assert.rejects(run({ action: "switch", tab: original }, agent), /not found/);
	await run({ action: "navigate", url }, agent);
	assert.equal((await run({ action: "evaluate", script: "localStorage.session" }, agent)).result, "synthetic");
	await assert.rejects(
		run({ action: "desktop", origin: new URL(url).origin }, { agent: false, conversation: "sibling" }),
		/Stop sharing/,
	);
	const moved = { ...shared, revokeOnly: true };
	const setup = await run({ action: "state" }, moved);
	assert.equal(setup.sharing?.locked, true);
	assert.equal(setup.state, undefined);
	await assert.rejects(run({ action: "share", mode: "isolated" }, moved), /Stop sharing/);
	await run({ action: "share", mode: "private" }, moved);
	await assert.rejects(run({ action: "state" }, guest), /sharing changed/);
	assert.equal((await state()).active, original);
	assert.equal(await evaluate("localStorage.session"), "synthetic");
});

test("collaboration is opt-in per conversation, never resumes Pi and honors project pauses", async (t) => {
	const { run, human, url, evaluate, state } = await fixture(t);
	await run({ action: "navigate", url });
	const optIn = { action: "collaborate", enabled: true } as const;
	await assert.rejects(run(optIn), /reserved/);
	await human(optIn);
	await human({ action: "mouse", event: "click", x: 20, y: 20 });
	assert.equal(await evaluate("document.querySelector('button').textContent"), "Done");
	assert.equal((await state()).collaborative, true);
	await human({ action: "takeover" });
	await human(optIn);
	await assert.rejects(run({ action: "tabs" }, { conversation: "other" }), /human control/);
	await human({ action: "resume" });
	await run({ action: "new" }, { agent: false, conversation: "other" });
	await assert.rejects(run({ action: "tabs" }), /human control/);
});

test("takeover blocks all project agents, interrupts pending actions and discards private diagnostics on resume", async (t) => {
	const { url, run, human, state, evaluate } = await fixture(t);
	await run({ action: "navigate", url });
	const pending = assert.rejects(run({ action: "click", selector: "#missing" }), /human control/);
	await until(state, (s) => s.control === "agent");
	await human({ action: "key", key: "Tab" });
	await pending;
	assert.equal((await state()).control, "human");
	await assert.rejects(run({ action: "resume" }), /owner/);
	await assert.rejects(run({ action: "screenshot" }), /human control/);
	await assert.rejects(run({ action: "read" }, { conversation: "other" }), /human control/);
	await human({ action: "evaluate", script: `console.error('private'); fetch('/private').then(r=>r.text())` });
	for (const panel of ["console", "errors", "network"] as const) {
		assert.match(String((await human({ action: "diagnostics", panel })).result), /private/);
	}
	await human({ action: "resume" });
	assert.equal((await state()).control, "idle");
	for (const panel of ["console", "errors", "network"] as const) {
		assert.doesNotMatch(String((await run({ action: "diagnostics", panel })).result), /private/);
	}
	assert.match(String((await run({ action: "diagnostics", panel: "network" })).result), /GET 200 document/);
	assert.match(String((await run({ action: "diagnostics", panel: "console" })).result), /loaded/);
	assert.equal(await evaluate("performance.getEntriesByType('resource').some(r=>r.name.endsWith('private'))"), false);
});

test("a pending pane upload does not follow a participant to a different URL", async (t) => {
	const { run, url, folder, human, state, evaluate } = await fixture(t);
	await run({ action: "navigate", url });
	await human({ action: "collaborate", enabled: true });
	await writeFile(join(folder, "test.txt"), "synthetic");
	const target = { tab: (await state()).active, url };
	await evaluate("document.querySelector('#file').remove()");
	const upload = assert.rejects(
		human({ action: "upload", selector: "#file", path: "test.txt", target }),
		/page changed/,
	);
	await run({ action: "navigate", url: `${url}other` });
	await upload;
	assert.equal(await evaluate("document.querySelector('#file').files.length"), 0);
});

test("uploads and downloads are regular project files only, with no overwrite or symlink escape", async (t) => {
	const { url, root, folder, run, evaluate } = await fixture(t);
	await run({ action: "navigate", url });
	await writeFile(join(folder, "in.txt"), "from project");
	await writeFile(join(root, "out.txt"), "outside");
	await symlink(root, join(folder, "link"), "junction");
	const upload = (path: string) => run({ action: "upload", selector: "#file", path });
	const download = (path: string) => run({ action: "download", selector: "a", path });
	await assert.rejects(upload("link/out.txt"), /inside the project/);
	await assert.rejects(download("../bad.txt"), /inside the project/);
	await assert.rejects(download("link/bad.txt"), /inside the project/);
	await upload("in.txt");
	assert.equal(await evaluate("document.querySelector('#file').files[0].text()"), "from project");
	await download("out.txt");
	assert.equal(await readFile(join(folder, "out.txt"), "utf8"), "from Chromium");
	await assert.rejects(download("in.txt"), /EEXIST/);
	assert.equal(await readFile(join(folder, "in.txt"), "utf8"), "from project");
});

test("pane polling does not keep an idle profile alive or release takeover", async (t) => {
	const { url, state, human, run } = await fixture(t, 2000);
	// Chromium startup on a cold runner can take longer than the entire idle period.
	t.mock.timers.enable({ apis: ["setTimeout"] });
	await human({ action: "navigate", url });
	await human({ action: "takeover" });
	t.mock.timers.tick(1999);
	assert.equal((await state()).tabs.length, 1);
	t.mock.timers.tick(1);
	const closed = await state();
	assert.equal(closed.tabs.length, 0);
	assert.equal(closed.control, "human");
	await assert.rejects(run({ action: "new" }), /human control/);
	await human({ action: "resume" });
	await run({ action: "new" });
	assert.equal((await state()).tabs.length, 1);
});
