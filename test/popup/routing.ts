import assert from "node:assert/strict";
import { attach, fixture, launch, tabFor, until } from "./chromium.ts";

type Tab = { windowId: number; index: number; id: number; active: boolean };

// One persistent context per case: both conversations share a profile, but no
// previous action can leave an activeTab grant on either tab.
for (const mode of ["same window", "background window", "foreground window", "bring A to front"]) {
	await using context = await launch();
	const browser = context.browser()!;
	const root = await browser.newBrowserCDPSession();
	const { extensionId, url } = await fixture(root);
	const separate = mode !== "same window";
	const a = context.pages()[0];
	const b = separate
		? (
				await Promise.all([
					context.waitForEvent("page", { timeout: 4000 }),
					root.send("Target.createTarget", { newWindow: true, url: "about:blank" }),
				])
			)[0]
		: await context.newPage();
	const site = "http://popup.test/";
	await context.route("http://*.test/**", (route) =>
		route.fulfill({ contentType: "text/html", body: "<title>A</title>" }),
	);
	await a.goto(site);
	await b.goto(site);
	await b.evaluate(() => {
		document.title = "B";
	});
	const tabA = await tabFor(root, a);
	const tabB = await tabFor(root, b);
	assert.notEqual(tabA.targetId, tabB.targetId);
	assert.equal(tabA.windowId !== tabB.windowId, separate);
	const requested = mode === "foreground window" ? "B" : "A";
	if (mode === "bring A to front") await a.bringToFront();
	await root.send("Extensions.triggerAction", {
		id: extensionId,
		targetId: requested === "A" ? tabA.targetId : tabB.targetId,
	});
	const find = async () =>
		(await root.send("Target.getTargets", { filter: [{ type: "page" }] })).targetInfos.find((t) => t.url === url);
	const info = await until(find, "popup");
	const popup = await attach(root, info.targetId);
	const read = (expression: string) => popup.send("Runtime.evaluate", { expression, returnByValue: true });
	const state = JSON.parse(String(await until(() => read("document.body?.dataset.access"), "routing")));
	assert.equal(state.popup, true);
	const tabs: Tab[] = state.tabs;
	assert.equal(tabs.length, 2);
	const i = tabs.findIndex((t) => t.windowId === tabA.windowId && t.index === 0);
	assert.notEqual(i, -1);
	const j = 1 - i;
	assert.equal(tabs[j].windowId, tabB.windowId);
	assert.equal(tabs[i].active, separate);
	assert.equal(tabs[j].active, true);
	const expected = separate ? requested : "B";
	const hitA = expected === "A";
	assert.equal(state.current, tabs[hitA ? i : j].id);
	assert.equal(state.last, tabs[j].id);
	assert.equal(state.access[hitA ? i : j], expected);
	assert.match(state.access[hitA ? j : i], /Cannot access/);
	await read(`document.querySelector('input').value='changed';document.querySelector('button').click()`);
	await until(async () => (!(await find()) ? true : undefined), "popup close");
	await popup.dispose(true);
	assert.deepEqual(await Promise.all([a.title(), b.title()]), hitA ? ["changed One", "B"] : ["A", "changed One"]);
	console.log(browser.version(), mode, { requested, lastFocused: "B", currentAndGrantAndEdit: expected });
}
