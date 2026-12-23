import { randomUUID } from "node:crypto";
import type { BrowserContext, CDPSession, Frame, Page } from "playwright";
import { attach, tabFor, until } from "./popup-cdp.ts";
import { discardAction, type PrivateAction } from "./private-action.ts";
import type { PopupCommand, PopupFrame } from "./protocol.ts";

// A fresh window for each pane-created tab. A site can also open a popup
// concurrently, so match the page target returned by CDP, not the next event.
export async function windowPage(context: BrowserContext) {
	const root = await context.browser()!.newBrowserCDPSession();
	try {
		const target = root.send("Target.createTarget", { url: "about:blank", newWindow: true });
		const page = context.waitForEvent("page", async (candidate) => {
			const session = await context.newCDPSession(candidate);
			try {
				const { targetInfo } = await session.send("Target.getTargetInfo");
				return targetInfo.targetId === (await target).targetId;
			} finally {
				await session.detach();
			}
		});
		return (await Promise.all([page, target]))[0];
	} finally {
		await root.detach();
	}
}

const keys = new Map([
	["Backspace", 8],
	["Tab", 9],
	["Enter", 13],
	["ArrowLeft", 37],
	["ArrowUp", 38],
	["ArrowRight", 39],
	["ArrowDown", 40],
	["Delete", 46],
]);
let revision = 0;

// Inspect Chromium's native popup view, not a regular tab at the popup URL.
// activeTab exposes the URL only on the granted tab. A currentWindow check
// cannot establish which tabs third-party code will choose: trust is required.
const currentTab = `async () => {
	if (!chrome.extension.getViews({ type: "popup" }).includes(window)) return false;
	const tabs = await chrome.tabs.query({ currentWindow: true });
	const [tab] = tabs;
	return tabs.length === 1 && tab.active && [tab.windowId, tab.index, tab.url];
}`;
export class Popup {
	readonly id = randomUUID();
	readonly page: Page;
	readonly ready: Promise<void>;
	private root?: CDPSession;
	private extension?: string;
	private loading = false;
	private readonly profile: string;
	private stream?: Awaited<ReturnType<typeof attach>>;
	private frame?: PopupFrame;
	private timer?: NodeJS.Timeout;
	private closing?: Promise<void>;
	private readonly release: (failed: boolean) => void;

	constructor(
		page: Page,
		profile: string,
		action: PrivateAction,
		wake: () => void,
		release: (failed: boolean) => void,
	) {
		this.page = page;
		this.profile = profile;
		this.release = release;
		page.on("framenavigated", this.navigated);
		page.once("close", this.dismiss);
		this.ready = this.open(action, wake);
		this.ready.catch(this.dismiss);
	}

	private navigated = (frame: Frame) => {
		if (frame === this.page.mainFrame()) this.dismiss();
	};

	private async open(action: PrivateAction, wake: () => void) {
		const url = this.page.url();
		const path = await action.stage(this.profile);
		if (this.closing) return;
		const root = await this.page.context().browser()!.newBrowserCDPSession();
		this.root = root;
		this.loading = true;
		const { id } = await root.send("Extensions.loadUnpacked", { path });
		this.extension = id;
		if (this.closing) return;
		await this.page.bringToFront();
		const tab = await tabFor(root, this.page);
		// Chromium grants the foreground tab even when triggerAction names a
		// background one. Reject windows with additional site-created tabs.
		const { targetInfos } = await root.send("Target.getTargets", { filter: [{ type: "page" }] });
		const windows = await Promise.all(
			targetInfos.map(({ targetId }) => root.send("Browser.getWindowForTarget", { targetId })),
		);
		if (
			!tab.active ||
			tab.index !== 0 ||
			windows.filter(({ windowId }) => windowId === tab.windowId).length !== 1 ||
			this.closing
		)
			throw new Error("The requested tab isn't alone and active in its window.");
		await root.send("Extensions.triggerAction", { id, targetId: tab.targetId });
		const target = await until(async () => {
			if (this.closing) throw new Error("Popup dismissed.");
			const { targetInfos } = await root.send("Target.getTargets", { filter: [{ type: "page" }] });
			const matches = targetInfos.filter((info) => info.url === `chrome-extension://${id}/${action.popup}`);
			if (matches.length > 1) throw new Error("Ambiguous popup target.");
			return matches[0];
		}, "action popup");
		const stream = await attach(
			root,
			target.targetId,
			(jpeg, width, height) => {
				this.frame = { id: this.id, revision: ++revision, jpeg, width, height };
				wake();
			},
			this.dismiss,
		);
		this.stream = stream;
		await stream.send("Page.enable");
		const route = await stream.send("Runtime.evaluate", {
			expression: `(${currentTab})()`,
			returnByValue: true,
			awaitPromise: true,
		});
		if (!Array.isArray(route) || route[0] !== tab.windowId || route[1] !== tab.index || route[2] !== url)
			throw new Error("Cannot verify the active tab.");
		if (!this.closing) {
			await stream.send("Page.startScreencast", { format: "jpeg", quality: 88 });
			this.watch();
		}
	}

	get revision() {
		return this.closing ? undefined : this.frame?.revision;
	}

	watch(since?: number) {
		if (this.closing || !this.stream || (!this.frame && this.timer)) return;
		clearTimeout(this.timer);
		this.timer = setTimeout(this.dismiss, 3000).unref();
		if (this.frame && since === this.frame.revision) return { ...this.frame, jpeg: undefined };
		return this.frame;
	}

	async input(command: Exclude<PopupCommand, { action: "openPopup" }>) {
		if (command.popup !== this.id || this.closing) return;
		if (command.action === "dismissPopup") return this.close();
		const stream = this.stream;
		if (!stream || !this.frame) return;
		if (command.action === "popupClick") {
			const { x, y } = command;
			for (const type of ["mousePressed", "mouseReleased"])
				await stream.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
		} else {
			const key = command.key;
			const n = keys.get(key);
			if (!n && key.length !== 1) return;
			for (const type of ["keyDown", "keyUp"])
				await stream.send("Input.dispatchKeyEvent", {
					type,
					key,
					windowsVirtualKeyCode: n,
					text: !n && type === "keyDown" ? key : undefined,
				});
		}
	}

	dismiss = () => {
		void this.close().catch(() => {});
	};

	close() {
		this.closing ??= this.dispose();
		return this.closing;
	}

	private async dispose() {
		clearTimeout(this.timer);
		this.page.off("framenavigated", this.navigated);
		this.page.off("close", this.dismiss);
		await this.ready.catch(() => {});
		let failed = true;
		try {
			await this.stream?.dispose(true);
			// Closing the target alone would leave the activeTab grant behind.
			if (this.loading && !this.extension) throw new Error("Unconfirmed extension load.");
			if (this.extension) await this.root?.send("Extensions.uninstall", { id: this.extension });
			failed = false;
		} finally {
			await this.root?.detach().catch(() => {});
			try {
				await discardAction(this.profile);
			} finally {
				this.release(failed);
			}
		}
	}
}
