import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { BrowserContext, CDPSession, chromium, Page } from "playwright";
import { diagnostics, pageAction } from "./browser-page.ts";
import { Desktop } from "./desktop.ts";
import {
	type BrowserState,
	type Command,
	type Point,
	parameters,
	type Reply,
	type Scope,
	siteOrigin,
	type Viewport,
} from "./protocol.ts";

// Before a pane connects, agent-only tabs still need a deterministic viewport.
const viewport = { width: 1280, height: 800 };
const idleTimeout = 30 * 60 * 1000;
const titleIntervalMs = 500;
let revision = 0;

class Tab {
	readonly id = randomUUID();
	readonly page: Page;
	readonly logs: ReturnType<typeof diagnostics>;
	session?: Promise<CDPSession>;
	timer?: NodeJS.Timeout;
	frame?: Uint8Array<ArrayBuffer>;
	revision = 0;
	fitPane = true;
	scroll?: Point;
	private title = "";
	private nextTitleAt = 0;

	constructor(page: Page, paused: () => boolean) {
		this.page = page;
		this.logs = diagnostics(page, paused);
	}

	// A busy renderer can stall page.title(). Keep at most one background read per tab.
	paneTitle() {
		if (performance.now() >= this.nextTitleAt) void this.refreshTitle();
		return this.title;
	}

	private async refreshTitle() {
		this.nextTitleAt = Infinity;
		this.title = await this.page.title().catch(() => this.title);
		this.nextTitleAt = performance.now() + titleIntervalMs;
	}

	async resize({ width, height }: Viewport) {
		if (![width, height].every((size) => Number.isInteger(size) && size >= 100 && size <= 4096))
			throw new Error("Viewport dimensions must be integers between 100 and 4096");
		const current = this.page.viewportSize();
		if (current?.width === width && current.height === height) return;
		await this.page.setViewportSize({ width, height });
		const session = await this.session;
		await session?.send("Emulation.setVisibleSize", { width, height });
	}

	// Only encode frames for panes that are actively watching. CDP can keep
	// pushing a full stream even for a hidden, animated tab.
	async watch() {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => this.stop(), 3000).unref();
		this.session ??= this.start();
		const attempt = this.session;
		try {
			await attempt;
		} catch (error) {
			// Chromium can swap targets during a new tab's first navigation.
			// Never cache a failed attachment: the next poll needs a fresh session.
			if (this.session === attempt) this.session = undefined;
			throw error;
		}
	}

	private async start() {
		const session = await this.page.context().newCDPSession(this.page);
		try {
			await this.stream(session);
			return session;
		} catch (error) {
			await session.detach().catch(() => {});
			throw error;
		}
	}

	private async stream(session: CDPSession) {
		// Chromium can clamp the backing window to 500 px while the page itself
		// reports 390 px. Match the screencast surface to the input coordinate space.
		await session.send("Emulation.setVisibleSize", this.page.viewportSize() ?? viewport);
		session.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
			void session.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
			const size = this.page.viewportSize();
			// The native window can finish resizing after setVisibleSize and restore
			// Chromium's minimum width. Correct the surface before showing that frame.
			if (size && (metadata.deviceWidth !== size.width || metadata.deviceHeight !== size.height)) {
				void session.send("Emulation.setVisibleSize", size).catch(() => {});
				return;
			}
			this.frame = Buffer.from(data, "base64");
			this.scroll = { x: metadata.scrollOffsetX, y: metadata.scrollOffsetY };
			this.revision = ++revision;
		});
		await session.send("Page.startScreencast", { format: "jpeg", quality: 88 });
	}

	stop() {
		clearTimeout(this.timer);
		void this.session?.then((session) => session.detach()).catch(() => {});
		this.session = undefined;
		this.frame = undefined;
		this.scroll = undefined;
		this.revision = 0;
	}
}

type Group = { collaborative?: boolean; tabs: Tab[]; active?: Tab; opening?: Promise<void>; agents: number };

// A persistent Chromium profile can only be opened once. Conversations have
// independent tab groups, but share authentication and the human takeover gate.
class Project {
	private groups = new Map<string, Group>();
	private context?: Promise<BrowserContext>;
	private blank?: Page;
	private timer?: NodeJS.Timeout;
	private closing?: Promise<void>;
	private expired = false;
	private access = new AbortController();
	private desktop?: Desktop;
	private readonly chromium: typeof chromium;
	private readonly profile: string;
	private readonly idleMs: number;

	constructor(browser: typeof chromium, profile: string, idleMs: number) {
		this.chromium = browser;
		this.profile = profile;
		this.idleMs = idleMs;
	}

	private touch() {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			void this.close();
		}, this.idleMs).unref();
	}

	async close() {
		this.desktop?.stop();
		this.desktop = undefined;
		await this.closeContext();
	}

	private async closeContext() {
		if (this.closing) return this.closing;
		clearTimeout(this.timer);
		this.expired = true;
		this.blank = undefined;
		this.groups.clear();
		const context = this.context;
		this.context = undefined;
		if (context) {
			this.closing = context.then((value) => value.close());
			try {
				await this.closing;
			} finally {
				this.closing = undefined;
			}
		}
	}

	private track(group: Group, page: Page) {
		const tab = new Tab(page, () => this.access.signal.aborted);
		group.tabs.push(tab);
		group.active = tab;
		page.on("popup", (popup) => this.track(group, popup));
		page.on("close", () => {
			tab.stop();
			group.tabs.splice(group.tabs.indexOf(tab), 1);
			if (group.active === tab) group.active = group.tabs.at(-1);
		});
	}

	private async create(group: Group) {
		this.context ??= this.chromium
			.launchPersistentContext(this.profile, {
				channel: "chromium",
				chromiumSandbox: true,
				viewport,
				headless: true,
			})
			.then((context) => {
				context.setDefaultTimeout(10_000);
				context.setDefaultNavigationTimeout(30_000);
				this.blank = context.pages()[0];
				return context;
			})
			.catch((error) => {
				this.context = undefined;
				throw error;
			});
		const context = await this.context;
		const blank = this.blank;
		this.blank = undefined;
		this.track(group, blank ?? (await context.newPage()));
	}

	private async state(group: Group, since?: number, watch = false): Promise<BrowserState> {
		const active = group.active;
		if (watch) await active?.watch();
		const tabs = await Promise.all(
			group.tabs.map(async (tab) => ({
				id: tab.id,
				title: watch ? tab.paneTitle() : await tab.page.title().catch(() => ""),
				url: tab.page.url(),
			})),
		);
		return {
			desktop: this.desktop?.state,
			collaborative: !!group.collaborative,
			tabs,
			active: active?.id ?? "",
			fitPane: active?.fitPane ?? true,
			viewport: active?.page.viewportSize() ?? viewport,
			control: this.access.signal.aborted ? "human" : group.agents ? "agent" : "idle",
			revision: active?.revision ?? 0,
			scroll: active?.scroll,
			frame: watch && active?.revision !== since ? active?.frame : undefined,
		};
	}

	async run(scope: Scope, command: Command): Promise<Reply> {
		const { agent, conversation } = scope;
		const { action } = command;
		// Only actions with an agent tool schema are available to a session worker.
		if (agent && !Object.hasOwn(parameters, action)) throw new Error("This action is reserved for the browser owner");
		if (this.closing) await this.closing;
		const signal = agent ? this.access.signal : undefined;
		signal?.throwIfAborted();
		if (this.desktop) {
			const { state, origin, conversation: owner } = this.desktop;
			if (action === "state") return { state: await this.state({ tabs: [], agents: 0 }) };
			if (action === "takeover") return {};
			if (action !== "returnToPane" || state === "open" || state === "opening")
				throw new Error("Quit desktop Chromium and return to the pane before continuing.");
			this.desktop = undefined;
			return this.run(scope, { action: "navigate", url: owner === conversation ? origin : "about:blank" });
		}
		if (action === "returnToPane") throw new Error("Already in the browser pane.");
		const poll = !agent && (action === "state" || action === "diagnostics" || action === "link");
		if (!poll) this.touch();
		if (action === "resume") {
			if (this.access.signal.aborted) {
				const tabs = [...this.groups.values()].flatMap((group) => group.tabs);
				await Promise.all(
					tabs.map((tab) => tab.page.evaluate(() => performance.clearResourceTimings()).catch(() => {})),
				);
				for (const group of this.groups.values()) {
					for (const tab of group.tabs) {
						tab.stop();
						tab.logs.clearPrivate();
					}
				}
				if (!this.desktop) this.access = new AbortController();
			}
			return {};
		}
		const group: Group = this.groups.get(conversation) ?? { tabs: [], agents: 0 };
		if (command.action === "collaborate") {
			if (!this.groups.has(conversation)) throw new Error("Open a browser tab first.");
			group.collaborative = command.enabled;
			return {};
		}
		if (
			!agent &&
			!poll &&
			action !== "tabs" &&
			(!group.collaborative || action === "takeover" || action === "desktop")
		)
			this.access.abort(new Error("Browser under human control. Wait for the owner to resume."));
		if (action === "takeover") return {};
		if (command.action === "desktop") {
			const origin = siteOrigin(group.active?.page.url());
			if (origin !== command.origin) throw new Error("The site changed. Confirm the new site before signing in.");
			const desktop = new Desktop(conversation, origin);
			this.desktop = desktop;
			try {
				await this.closeContext();
				if (this.desktop === desktop) desktop.open(this.chromium.executablePath(), this.profile);
			} catch (error) {
				desktop.state = "failed";
				throw error;
			}
			return {};
		}
		if (action === "link" && !group.active) return {};
		if (this.expired && poll) return command.action === "state" ? { state: await this.state(group) } : { result: [] };
		this.expired = false;
		if (agent) group.agents++;
		try {
			const first = !this.groups.has(conversation);
			if (first) {
				this.touch();
				this.groups.set(conversation, group);
				group.opening = this.create(group).catch((error) => {
					this.groups.delete(conversation);
					throw error;
				});
			}
			await group.opening;
			signal?.throwIfAborted();
			if (!first && (action === "new" || (action === "navigate" && !group.active))) await this.create(group);
			signal?.throwIfAborted();
			return await this.act(group, command, scope.folder, signal);
		} finally {
			if (agent) group.agents--;
			// Never deliver an answer (including an error containing page content)
			// from an operation that was still in flight when the user took over.
			signal?.throwIfAborted();
		}
	}

	private async act(group: Group, command: Command, folder: string, signal?: AbortSignal): Promise<Reply> {
		if (command.action === "state") {
			if (group.active?.fitPane && command.pane) await group.active.resize(command.pane);
			return { state: await this.state(group, command.since, true) };
		}
		if (command.action === "tabs") return { result: await this.state(group) };
		if (command.action === "switch" || command.action === "close") {
			const tab = group.tabs.find((tab) => tab.id === command.tab);
			if (!tab) throw new Error("Tab not found in this conversation");
			if (command.action === "close") await tab.page.close();
			else group.active = tab;
			return { result: await this.state(group) };
		}
		const tab = group.active;
		if (!tab) throw new Error("Open a new browser tab first");
		if (command.action === "diagnostics") return { result: tab.logs.read(command.panel) };
		if (command.action === "fit") {
			tab.fitPane = true;
			return {};
		}
		if (command.action === "resize") {
			await tab.resize(command);
			tab.fitPane = false;
			return { result: tab.page.viewportSize() };
		}
		return pageAction(tab.page, command, folder, signal);
	}
}

export class BrowserEngine {
	private projects = new Map<string, Project>();
	private root: string;
	private chromium: typeof chromium;
	private idleMs: number;
	constructor(root: string, browser: typeof chromium, idleMs = idleTimeout) {
		this.root = root;
		this.chromium = browser;
		this.idleMs = idleMs;
	}
	async run(scope: Scope, command: Command): Promise<Reply> {
		let project = this.projects.get(scope.project);
		if (!project) {
			const profile = join(this.root, createHash("sha256").update(scope.project).digest("hex"));
			project = new Project(this.chromium, profile, this.idleMs);
			this.projects.set(scope.project, project);
		}
		return project.run(scope, command);
	}
	async close() {
		await Promise.all([...this.projects.values()].map((project) => project.close()));
		this.projects.clear();
	}
}
