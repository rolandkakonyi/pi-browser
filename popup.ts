import { randomUUID } from "node:crypto";
import type { BrowserContext, CDPSession, Frame, Page } from "playwright";
import { attach, tabFor, until } from "./popup-cdp.ts";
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

// The only extension is an action-only fixture supplied by a disposable
// plugin copy. No extension path, CDP method or target comes from a client.
export class Popup {
	readonly id = randomUUID();
	readonly page: Page;
	readonly ready: Promise<void>;
	private root?: CDPSession;
	private extension?: string;
	private stream?: Awaited<ReturnType<typeof attach>>;
	private frame?: PopupFrame;
	private timer?: NodeJS.Timeout;
	private closing?: Promise<void>;
	private readonly release: (failed: boolean) => void;

	constructor(page: Page, fixture: string, release: (failed: boolean) => void) {
		this.page = page;
		this.release = release;
		page.on("framenavigated", this.navigated);
		page.once("close", this.dismiss);
		this.ready = this.open(fixture);
		this.ready.catch(this.dismiss);
	}

	private navigated = (frame: Frame) => {
		if (frame === this.page.mainFrame()) this.dismiss();
	};

	private async open(path: string) {
		const root = await this.page.context().browser()!.newBrowserCDPSession();
		this.root = root;
		await this.page.bringToFront();
		const tab = await tabFor(root, this.page);
		if (!tab.active) throw new Error("The requested tab isn't active.");
		const { id } = await root.send("Extensions.loadUnpacked", { path });
		this.extension = id;
		if (this.closing) return;
		await root.send("Extensions.triggerAction", { id, targetId: tab.targetId });
		const target = await until(async () => {
			const { targetInfos } = await root.send("Target.getTargets", { filter: [{ type: "page" }] });
			return targetInfos.find((info) => info.url === `chrome-extension://${id}/popup.html`);
		}, "action popup");
		const stream = await attach(
			root,
			target.targetId,
			async (jpeg) => {
				this.frame = { id: this.id, revision: ++revision, jpeg };
			},
			this.dismiss,
		);
		this.stream = stream;
		// The fixture captures its currentWindow tab once, before enabling Apply.
		const route = await until(
			() =>
				stream.send("Runtime.evaluate", {
					expression: "document.body?.dataset.route",
					returnByValue: true,
				}),
			"popup routing",
		);
		if (route !== `${tab.windowId}:${tab.index}`) throw new Error("Extension selected another tab.");
		if (!this.closing) {
			await stream.send("Page.startScreencast", { format: "jpeg", quality: 88 });
			this.watch();
		}
	}

	watch(since?: number) {
		if (this.closing || !this.stream) return;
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
			if (this.extension) await this.root?.send("Extensions.uninstall", { id: this.extension });
			failed = false;
		} finally {
			this.release(failed);
			await this.root?.detach().catch(() => {});
		}
	}
}
