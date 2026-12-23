import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type CDPSession, chromium } from "playwright";

type Pixels = { orange: number; green: number; width: number; height: number };
declare global {
	interface Window {
		frame(jpeg: string): Promise<Pixels>;
	}
}

const directory = join(import.meta.dirname, "extension");
const preview = process.argv.includes("--preview");
const output = process.argv.find((arg) => arg.startsWith("--save="))?.slice(7);

async function until<T>(check: () => Promise<T | undefined>, label: string) {
	const deadline = performance.now() + 4000;
	while (performance.now() < deadline) {
		const value = await check();
		if (value !== undefined) return value;
		await delay(30);
	}
	throw new Error(`Timed out: ${label}`);
}

// Popup targets are not Playwright Pages. Tunnel session messages over the
// existing browser CDP pipe, without opening a debugging port.
async function attach(root: CDPSession, targetId: string, draw?: (jpeg: string) => Promise<Pixels>) {
	const { sessionId } = await root.send("Target.attachToTarget", { targetId, flatten: false });
	let seq = 0;
	const pending = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>();
	let latest: Pixels | undefined;
	const children: string[] = [];
	let paint = Promise.resolve();
	let frames = 0;
	const receive = (event: { sessionId: string; message: string }) => {
		if (event.sessionId !== sessionId) return;
		const msg = JSON.parse(event.message);
		if (msg.method === "Target.attachedToTarget" && msg.params.targetInfo.type === "page")
			children.push(msg.params.targetInfo.targetId);
		if (draw && msg.method === "Page.screencastFrame") {
			paint = paint.then(async () => {
				latest = await draw(msg.params.data);
				frames++;
				// Return credit after decoding, not while another frame is painting.
				void send("Page.screencastFrameAck", { sessionId: msg.params.sessionId }).catch(() => {});
			});
		}
		const response = pending.get(msg.id);
		if (!response) return;
		pending.delete(msg.id);
		if (msg.error) response.reject(new Error(msg.error.message));
		else response.resolve(msg.result?.result?.value);
	};
	root.on("Target.receivedMessageFromTarget", receive);
	async function send(method: string, params: object = {}) {
		const id = ++seq;
		const response = Promise.withResolvers<unknown>();
		pending.set(id, response);
		const timer = setTimeout(() => response.reject(new Error(`No response: ${method}`)), 3000);
		try {
			await root.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({ id, method, params }) });
			return await response.promise;
		} finally {
			pending.delete(id);
			clearTimeout(timer);
		}
	}
	return {
		send,
		children,
		get latest() {
			return latest;
		},
		get frames() {
			return frames;
		},
		async dispose(closed = false) {
			root.off("Target.receivedMessageFromTarget", receive);
			await paint;
			if (!closed) await root.send("Target.detachFromTarget", { sessionId });
		},
	};
}

await using context = await chromium.launchPersistentContext("", {
	channel: "chromium",
	chromiumSandbox: true,
	headless: true,
	args: ["--force-device-scale-factor=1", `--disable-extensions-except=${directory}`, `--load-extension=${directory}`],
});
const browser = context.browser()!;
const root = await browser.newBrowserCDPSession();
const { extensions } = await root.send("Extensions.getExtensions");
const extension = extensions.find((e) => e.name === "Popup probe" && e.enabled);
assert(extension);
const extensionId = extension.id;
const url = `chrome-extension://${extensionId}/popup.html`;
console.log("Chromium", browser.version());
const a = context.pages()[0];
const b = await context.newPage();
const site = "http://popup.test/";
await context.route("http://*.test/**", (route) =>
	route.fulfill({
		contentType: "text/html",
		body: `<style>body{margin:50px 32px;background:#e8f3f5;color:#15454d;font:18px system-ui}</style><h2>Local fixture</h2>Two tabs, identical URLs.`,
	}),
);
await a.goto(site);
await b.goto(site);
await b.evaluate(() => {
	document.title = "Other tab";
});

// A normal tab with the exact same extension URL is not an action popup.
async function checkFromTab() {
	const control = await context.newPage();
	await control.goto(url);
	await control.waitForSelector("body[data-access]");
	const { popup, access } = JSON.parse((await control.locator("body").getAttribute("data-access")) ?? "");
	assert.equal(popup, false);
	assert.equal(access.length, 2);
	assert.match(access[1], /Cannot access/);
	await control.close();
	return access[0] as string;
}
assert.match(await checkFromTab(), /Cannot access/);
await a.bringToFront();

await using viewer = await chromium.launch({ channel: "chromium", headless: !preview, chromiumSandbox: true });
const page = await viewer.newPage({ viewport: { width: 720, height: 420 } });
page.setDefaultTimeout(4000);
await page.setContent(await readFile(join(import.meta.dirname, "receiver.html"), "utf8"));
await page.locator("#tab").evaluate(
	(image: HTMLImageElement, data) => {
		image.src = `data:image/jpeg;base64,${data}`;
	},
	(await a.screenshot({ type: "jpeg" })).toString("base64"),
);
const image = page.locator("#popup");
const sentinel = page.getByRole("textbox");
await sentinel.focus();
let active: Awaited<ReturnType<typeof attach>>;
let queue = Promise.resolve();
await page.exposeFunction("clickAt", (x: number, y: number) => {
	const popup = active;
	queue = queue.then(async () => {
		for (const type of ["mousePressed", "mouseReleased"])
			await popup.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
	});
});
await page.exposeFunction("key", (key: string, code: string, n: number) => {
	const popup = active;
	queue = queue.then(async () => {
		for (const type of ["keyDown", "keyUp"])
			await popup.send("Input.dispatchKeyEvent", {
				type,
				key,
				code,
				windowsVirtualKeyCode: n,
				text: type === "keyDown" && key.length === 1 ? key : undefined,
			});
	});
});
const draw = (jpeg: string) => page.evaluate((data) => window.frame(data), jpeg);
const popupTarget = async () =>
	(await root.send("Target.getTargets", { filter: [{ type: "page" }] })).targetInfos.find((t) => t.url === url);
// Map the actual Page to its tab, without assuming title, URL or enumeration order is unique.
async function tabFor(page: typeof a) {
	const session = await context.newCDPSession(page);
	const { targetInfo } = await session.send("Target.getTargetInfo");
	await session.detach();
	const tabs = (await root.send("Target.getTargets", { filter: [{ type: "tab" }] })).targetInfos;
	assert.equal(tabs.filter((t) => t.url === site).length, 2);
	for (const tab of tabs) {
		const probe = await attach(root, tab.targetId);
		await probe.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: false });
		await probe.dispose();
		if (probe.children.includes(targetInfo.targetId)) return tab.targetId;
	}
	throw new Error("Missing tab for Page");
}
const tabA = await tabFor(a);
const tabB = await tabFor(b);
assert.notEqual(tabA, tabB);
async function trigger(targetId = tabA) {
	assert(!(await popupTarget()));
	await a.bringToFront();
	const tabs = (await root.send("Target.getTargets", { filter: [{ type: "tab" }] })).targetInfos;
	// Chromium returns a boolean even though the generated CDP types say string.
	assert.deepEqual(
		tabs.filter((t) => String(t.embedderData?.tabActive) === "true").map((t) => t.targetId),
		[tabA],
	);
	await root.send("Extensions.triggerAction", { id: extensionId, targetId });
	const info = await until(popupTarget, "new popup");
	assert.equal(context.pages().length, 2);
	return info.targetId;
}
async function closePopup(targetId: string) {
	if ((await popupTarget())?.targetId === targetId) await root.send("Target.closeTarget", { targetId });
	await until(async () => (!(await popupTarget()) ? true : undefined), "host dismissal");
}

for (const [index, title] of ["Native picker", "In-page picker", "Native picker"].entries()) {
	await a.evaluate((value) => {
		document.title = value;
	}, title);
	// Deliberate mismatch on the first action, before either tab has a grant.
	const targetId = await trigger(index === 0 ? tabB : tabA);
	active = await attach(root, targetId, draw);
	const read = (expression: string) => active.send("Runtime.evaluate", { expression, returnByValue: true });
	const access = JSON.parse(
		String(await until(() => read("document.body?.dataset.access"), "extension access check")),
	);
	assert.equal(access.popup, true);
	if (index === 0) console.log("Requested background tab B; access results [A, B]:", access.access);
	assert.equal(access.access[0], title);
	assert.match(access.access[1], /Cannot access/);
	await active.send("Page.startScreencast", { format: "jpeg", quality: 88 });
	const start = await until(async () => active.latest, "popup frame");
	assert.equal(start.width, 336);
	assert.equal(start.height, 198);
	assert.ok(start.orange > 8000);
	assert.equal(start.green, 0);
	assert.equal(await page.evaluate(() => document.activeElement?.tagName), "INPUT");
	await image.click({ position: { x: 80, y: 65 } });
	const note = `note${index}`;
	await page.keyboard.type(note, { delay: preview ? 80 : 0 });
	await queue;
	assert.equal(await read("document.querySelector('input').value"), note);
	const before = active.frames;
	await image.click({ position: { x: 90, y: 113 } });
	await queue;
	await until(async () => (active.frames > before ? active.latest : undefined), "redraw after click");
	if (title === "In-page picker")
		await until(async () => (active.latest && active.latest.green > 10000 ? true : undefined), "picker pixels");
	await delay(preview ? 600 : 180);
	const menu = active.latest!;
	const open = await read("document.querySelector('select').matches(':open')");
	console.log({ title, open, green: menu.green, frames: active.frames });
	if (output && index < 2) await page.screenshot({ path: join(output, `popup-${index}.png`) });
	if (title === "In-page picker") {
		assert.equal(open, true);
		assert.ok(menu.green > 10000);
		await image.click({ position: { x: 80, y: 60 } });
	} else {
		await page.keyboard.press("t");
	}
	await queue;
	assert.equal(await read("document.querySelector('select').value"), "Two");
	assert.equal(await read("document.body.dataset.changed"), "Two");
	if (preview) await delay(400);
	await image.click({ position: { x: 100, y: 160 } });
	await queue;
	await until(async () => (!(await popupTarget()) ? true : undefined), "popup close");
	await active.dispose(true);
	await image.evaluate((el: HTMLImageElement) => {
		el.hidden = true;
	});
	assert.equal(await a.title(), `${note} Two`);
	assert.equal(await b.title(), "Other tab");
	assert.equal(await sentinel.inputValue(), "Sentinel");
	assert.ok(await page.evaluate(() => document.hasFocus() && !document.body.dataset.blurred));
	await sentinel.focus();
}
// Compare dismissal with and without a debugger. All input goes to fixture targets.
for (const how of ["tab switch", "attached tab switch", "outside click", "Escape"]) {
	const id = await trigger();
	const popup = how === "tab switch" ? undefined : await attach(root, id, draw);
	if (popup) active = popup;
	if (popup) {
		await popup.send("Page.startScreencast", { format: "jpeg", quality: 88 });
		await until(async () => popup.latest, "dismissal frame");
	} else await delay(250);
	if (how === "Escape") {
		for (const type of ["rawKeyDown", "keyUp"])
			await popup?.send("Input.dispatchKeyEvent", {
				type,
				key: "Escape",
				code: "Escape",
				windowsVirtualKeyCode: 27,
			});
	} else if (how === "outside click") await a.mouse.click(100, 100);
	else await b.bringToFront();
	await delay(350);
	console.log(how, "dismissed:", !(await popupTarget()));
	await closePopup(id);
	await popup?.dispose(true);
}
assert.equal(await a.title(), "note2 Two");

// Closing the UI does NOT revoke activeTab. Check same- and cross-origin navigation.
assert.equal(await checkFromTab(), await a.title());
await a.goto(`${site}next`);
await a.evaluate(() => {
	document.title = "Same origin";
});
assert.equal(await checkFromTab(), "Same origin");
await a.goto("http://other.test/");
assert.match(await checkFromTab(), /Cannot access/);
console.log(
	"PASS: real action popup, tab permission boundary, click, type, select and close; receiver retained document focus",
);
