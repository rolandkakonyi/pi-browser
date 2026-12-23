import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type CDPSession, chromium, type Page } from "playwright";

const directory = join(import.meta.dirname, "extension");

export function launch() {
	return chromium.launchPersistentContext("", {
		channel: "chromium",
		chromiumSandbox: true,
		headless: true,
		args: [
			"--force-device-scale-factor=1",
			`--disable-extensions-except=${directory}`,
			`--load-extension=${directory}`,
		],
	});
}

export async function fixture(root: CDPSession) {
	const { extensions } = await root.send("Extensions.getExtensions");
	const extension = extensions.find((e) => e.name === "Popup probe" && e.enabled);
	assert(extension);
	const extensionId = extension.id;
	const url = `chrome-extension://${extensionId}/popup.html`;
	return { extensionId, url };
}

export type Pixels = { orange: number; green: number; width: number; height: number };

export async function until<T>(check: () => Promise<T | undefined>, label: string) {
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
export async function attach(root: CDPSession, targetId: string, draw?: (jpeg: string) => Promise<Pixels>) {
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

// Map the actual Page to its tab, without assuming title, URL or enumeration order is unique.
export async function tabFor(root: CDPSession, page: Page) {
	const session = await page.context().newCDPSession(page);
	const { targetInfo } = await session.send("Target.getTargetInfo");
	const { windowId } = await session.send("Browser.getWindowForTarget");
	await session.detach();
	const tabs = (await root.send("Target.getTargets", { filter: [{ type: "tab" }] })).targetInfos;
	for (const tab of tabs) {
		const probe = await attach(root, tab.targetId);
		await probe.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: false });
		await probe.dispose();
		if (probe.children.includes(targetInfo.targetId)) return { targetId: tab.targetId, windowId };
	}
	throw new Error("Missing tab for Page");
}
