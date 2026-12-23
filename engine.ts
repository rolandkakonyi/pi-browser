import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { BrowserContext, CDPSession, chromium, Page } from "playwright";
import { diagnostics, pageAction } from "./browser-page.ts";
import { Desktop } from "./desktop.ts";
import { Popup, windowPage } from "./popup.ts";
import { type PrivateAction, prepareActions } from "./private-action.ts";
import {
	type BrowserState,
	type Command,
	type Grant,
	type Point,
	type PopupCommand,
	parameters,
	type Reply,
	type Scope,
	siteOrigin,
	type Viewport,
} from "./protocol.ts";
import { RemoteBrowsers, type RemoteProfile, restrictRemote } from "./remote-browser.ts";
import type { RemoteHost } from "./remote-proxy.ts";

// Before a pane connects, agent-only tabs still need a deterministic viewport.
const viewport = { width: 1280, height: 800 };
const idleTimeout = 30 * 60 * 1000;
const titleIntervalMs = 500;
const screencast = { format: "jpeg", quality: 88 } as const;
let revision = 0;

class Tab {
	readonly id = randomUUID();
	readonly page: Page;
	readonly logs: ReturnType<typeof diagnostics>;
	private releasePress?: () => Promise<void>;
	session?: Promise<CDPSession>;
	timer?: NodeJS.Timeout;
	frame?: Uint8Array<ArrayBuffer>;
	revision = 0;
	fitPane = true;
	scroll?: Point;
	private waiting = new Set<() => void>();
	private title = "";
	private nextTitleAt = 0;

	constructor(page: Page, paused: () => boolean) {
		this.page = page;
		this.logs = diagnostics(page, paused);
		page.on("framenavigated", (frame) => {
			if (frame === page.mainFrame()) void this.releaseMouse()?.catch(() => {});
		});
	}

	act(command: Command, folder: string, signal?: AbortSignal) {
		const reply = pageAction(this.page, command, folder, signal);
		if (!signal && command.action === "mouse") {
			if (command.event === "down") {
				const { button, clickCount } = command;
				// A pane reset can race the initial mouse move. Release at Playwright's last position,
				// on this page, without sending a new command that would take over again after Resume.
				this.releasePress = async () => {
					await reply;
					await this.page.mouse.up({ button, clickCount });
				};
			} else if (command.event === "up") this.releasePress = undefined;
		}
		return reply;
	}

	releaseMouse() {
		const release = this.releasePress;
		this.releasePress = undefined;
		return release?.();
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
		await this.releaseMouse();
		const session = await this.session;
		// During a resize Chromium can report the new CSS dimensions while
		// encoding into the old surface. A static page may never repaint.
		try {
			await session?.send("Page.stopScreencast");
			await this.page.setViewportSize({ width, height });
			await session?.send("Emulation.setVisibleSize", { width, height });
			await session?.send("Page.startScreencast", screencast);
		} catch (error) {
			if (session) this.stop();
			throw error;
		}
	}

	// Multiple viewers can wait for the same revision. A quiet page still needs
	// periodic permission, title, layout and other non-pixel updates.
	waitForChange(since: number) {
		if (this.revision !== since) return;
		return new Promise<void>((resolve) => {
			const wake = () => {
				clearTimeout(timer);
				this.waiting.delete(wake);
				resolve();
			};
			const timer = setTimeout(wake, 200);
			this.waiting.add(wake);
		});
	}

	wake() {
		for (const wake of this.waiting) wake();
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
			this.wake();
		});
		await session.send("Page.startScreencast", screencast);
	}

	stop() {
		clearTimeout(this.timer);
		void this.session?.then((session) => session.detach()).catch(() => {});
		this.session = undefined;
		this.frame = undefined;
		this.scroll = undefined;
		this.revision = 0;
		this.wake();
	}
}

type Group = {
	retired?: boolean;
	lastInput?: { person: string; at: number };
	collaborative?: boolean;
	tabs: Tab[];
	active?: Tab;
	opening?: Promise<void>;
	agents: number;
};

// All profiles in a project share the pause, including isolated session browsers.
class ProjectControl {
	readonly profiles = new Set<Project>();
	controller = new AbortController();
	private pauseVersion = 0;

	pause() {
		this.pauseVersion++;
		if (this.controller.signal.aborted) return;
		this.controller.abort(new Error("Browser under human control. Wait for the owner to resume."));
		for (const profile of this.profiles) profile.wake();
	}

	async resume() {
		if (!this.controller.signal.aborted) return;
		const version = this.pauseVersion;
		if (Array.from(this.profiles).some((profile) => profile.signingIn))
			throw new Error("Quit desktop Chromium and return to the pane before continuing.");
		await Promise.all(Array.from(this.profiles, (profile) => profile.clearPrivate()));
		if (version !== this.pauseVersion) return;
		this.controller = new AbortController();
		for (const profile of this.profiles) profile.wake();
	}
}

// A persistent Chromium profile can only be opened once. Conversations have
// independent tab groups, but share authentication and the human takeover gate.
class Project {
	private groups = new Map<string, Group>();
	private context?: Promise<BrowserContext>;
	private blank?: Page;
	private timer?: NodeJS.Timeout;
	private closing?: Promise<void>;
	private expired = false;
	private readonly control: ProjectControl;
	private desktop?: Desktop;
	private readonly chromium: typeof chromium;
	private readonly profile: string;
	private readonly idleMs: number;

	private readonly remote?: RemoteProfile;
	private readonly action?: PrivateAction;
	private retiring = 0;
	popup?: Popup;

	constructor(
		browser: typeof chromium,
		profile: string,
		idleMs: number,
		control: ProjectControl,
		remote?: RemoteProfile,
		action?: PrivateAction,
	) {
		this.action = action;
		this.remote = remote;
		this.control = control;
		control.profiles.add(this);
		this.chromium = browser;
		this.profile = profile;
		this.idleMs = idleMs;
	}

	get signingIn() {
		return !!this.desktop;
	}

	wake() {
		for (const group of this.groups.values()) group.active?.wake();
	}

	videoTab(conversation: string, id: string) {
		const tab = this.groups.get(conversation)?.active;
		if (tab?.id === id && !this.popup && !this.desktop && !this.expired) return tab;
	}

	waitForChange(conversation: string, since: number, popupId?: string, popupSince?: number) {
		if (popupId) {
			const popup = this.popupFor(conversation);
			const revision = popup?.id === popupId ? popup.revision : undefined;
			if (revision !== popupSince) return;
		}
		return this.groups.get(conversation)?.active?.waitForChange(since);
	}

	get toolbar() {
		return this.desktop || this.closing || this.retiring ? undefined : this.action?.info;
	}

	async clearPrivate() {
		if (this.popup) await this.popup.close();
		const tabs = [...this.groups.values()].flatMap((group) => group.tabs);
		await Promise.all(tabs.map((tab) => tab.releaseMouse()));
		await Promise.all(tabs.map((tab) => tab.page.evaluate(() => performance.clearResourceTimings()).catch(() => {})));
		for (const tab of tabs) {
			tab.stop();
			tab.logs.clearPrivate();
		}
	}

	private touch() {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			void this.close().catch(() => {});
		}, this.idleMs).unref();
	}

	async close() {
		this.desktop?.stop();
		this.desktop = undefined;
		if (this.remote) {
			this.control.profiles.delete(this);
			this.remote.dispose();
		}
		await this.closeContext();
	}

	private async closeContext() {
		if (this.closing) return this.closing;
		clearTimeout(this.timer);
		this.expired = true;
		const popup = this.popup;
		this.blank = undefined;
		this.wake();
		this.groups.clear();
		const context = this.context;
		this.context = undefined;
		if (context) {
			this.closing = context.then(async (value) => {
				try {
					if (popup) await popup.close();
				} finally {
					await value.close();
				}
			});
			try {
				await this.closing;
			} finally {
				this.closing = undefined;
			}
		}
	}

	async endSharing(id: string) {
		const pages: Promise<void>[] = [];
		for (const [key, group] of this.groups) {
			if (!key.startsWith(`${id}:`)) continue;
			this.groups.delete(key);
			group.retired = true;
			for (const tab of group.tabs) pages.push(tab.page.close());
		}
		// Revocation drops the grant immediately, before Chromium closes the tabs.
		this.retiring++;
		try {
			await Promise.all(pages);
		} finally {
			this.retiring--;
		}
	}

	private track(group: Group, page: Page) {
		// A tab or popup can finish opening after the owner stopped sharing.
		if (group.retired) {
			void page.close().catch(() => {});
			return;
		}
		if (this.popup && this.popup.page === group.active?.page) this.popup.dismiss();
		const tab = new Tab(page, () => this.control.controller.signal.aborted);
		group.tabs.push(tab);
		group.active?.wake();
		void group.active?.releaseMouse()?.catch(() => {});
		group.active = tab;
		page.on("popup", (popup) => this.track(group, popup));
		page.on("close", () => {
			tab.stop();
			group.tabs.splice(group.tabs.indexOf(tab), 1);
			if (group.active === tab) group.active = group.tabs.at(-1);
		});
	}

	private async create(group: Group) {
		const deviceScaleFactor = process.env.PI_BROWSER_DEVICE_SCALE === "2" ? 2 : 1;
		this.context ??= this.chromium
			.launchPersistentContext(this.profile, {
				channel: "chromium",
				chromiumSandbox: true,
				...(this.action && { ignoreDefaultArgs: ["--disable-extensions"] }),
				// CDP encodes at the host display scale; keep it in sync with page DPR.
				deviceScaleFactor,
				args: [
					`--force-device-scale-factor=${deviceScaleFactor}`,
					...(this.remote
						? [
								"--disable-quic",
								"--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
								"--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
							]
						: []),
				],
				viewport,
				headless: true,
				...(this.remote && {
					proxy: this.remote.proxy,
					acceptDownloads: false,
					serviceWorkers: "block",
				}),
			})
			.then(async (context) => {
				if (this.remote) await restrictRemote(context, this.remote);
				if (this.action) await prepareActions(context, this.profile);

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
		this.track(group, blank ?? (await (this.action ? windowPage(context) : context.newPage())));
	}

	async popupAction(conversation: string, command: PopupCommand): Promise<Reply> {
		const tab = this.groups.get(conversation)?.active;
		if (!this.action || !this.toolbar || !tab) throw new Error("Private browser tab required.");
		if (command.action === "openPopup") {
			if (command.confirmAction !== this.action.info.id) throw new Error("Confirm the configured action first.");
			if (this.popup) throw new Error("Close the existing extension popup first.");
			// An untracked window could belong to a retiring authenticated session.
			const pages = new Set([...this.groups.values()].flatMap((group) => group.tabs.map((item) => item.page)));
			if (
				tab.page
					.context()
					.pages()
					.some((page) => !pages.has(page))
			)
				throw new Error("Cannot verify private tabs. Close other browser windows first.");
			if (tab.id !== command.tab || tab.page.url() !== command.url || siteOrigin(command.url) === "about:blank")
				throw new Error("The page changed. Open the extension again.");
			// Always pause before attaching, including collaborative mode.
			this.control.pause();
			this.touch();
			const popup = new Popup(
				tab.page,
				this.profile,
				this.action,
				() => tab.wake(),
				(failed) => {
					this.popup = undefined;
					tab.wake();
					// Don't keep a loaded extension or a rejected close promise in the project.
					if (failed && !this.closing) void this.closeContext().catch(() => {});
				},
			);
			this.popup = popup;
			try {
				await popup.ready;
				return { popupId: popup.id };
			} catch {
				await popup.close().catch(() => {});
				throw new Error("Cannot open or verify the configured action. Pi remains paused.");
			}
		} else if (this.popup?.page === tab.page && this.control.controller.signal.aborted) {
			const popup = this.popup;
			try {
				await popup.input(command);
			} catch {
				popup.dismiss();
				throw new Error("Action closed. Check the page before resuming Pi.");
			}
		}
		return {};
	}

	popupFor(conversation: string, tab?: string) {
		const active = this.groups.get(conversation)?.active;
		if (active && (tab === undefined || active.id === tab) && this.popup?.page === active.page) return this.popup;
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
			lastInputBy:
				group.lastInput && performance.now() - group.lastInput.at < 3000 ? group.lastInput.person : undefined,
			tabs,
			active: active?.id ?? "",
			fitPane: active?.fitPane ?? true,
			viewport: active?.page.viewportSize() ?? viewport,
			control: this.control.controller.signal.aborted ? "human" : group.agents ? "agent" : "idle",
			revision: active?.revision ?? 0,
			scroll: active?.scroll,
			frame: watch && active?.revision !== since ? active?.frame : undefined,
		};
	}

	async run(scope: Scope, command: Command): Promise<Reply> {
		const { agent, conversation } = scope;
		const { action } = command;
		if (this.closing) await this.closing;
		const signal = agent ? this.control.controller.signal : undefined;
		signal?.throwIfAborted();
		if (this.desktop) {
			const { state, origin, conversation: owner } = this.desktop;
			if (action === "state") return { state: await this.state({ tabs: [], agents: 0 }) };
			if (action === "takeover") return {};
			if (action !== "returnToPane" || state === "open" || state === "opening")
				throw new Error("Quit desktop Chromium and return to the pane before continuing.");
			this.desktop = undefined;
			if (scope.locked) return {};
			return this.run(scope, { action: "navigate", url: owner === conversation ? origin : "about:blank" });
		}
		if (action === "returnToPane") throw new Error("Already in the browser pane.");
		const poll = !agent && (action === "state" || action === "diagnostics" || action === "link");
		if (!poll) this.touch();
		if (action === "resume") {
			await this.control.resume();
			return {};
		}
		const group: Group = this.groups.get(conversation) ?? { tabs: [], agents: 0 };
		if (scope.person && !poll && action !== "tabs") group.lastInput = { person: scope.person, at: performance.now() };
		if (command.action === "collaborate") {
			if (!this.groups.has(conversation)) throw new Error("Open a browser tab first.");
			group.collaborative = command.enabled;
			group.active?.wake();
			return {};
		}
		if (
			!agent &&
			!poll &&
			action !== "tabs" &&
			(!group.collaborative || action === "takeover" || action === "desktop")
		)
			this.control.pause();
		if (action === "takeover") return {};
		if (!poll && this.popup && this.popup.page === group.active?.page && action !== "desktop") {
			if (["mouse", "scroll", "type", "key", "edit", "context"].includes(action)) return {};
			await this.popup.close();
		}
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
			else if (group.active !== tab) {
				await group.active?.releaseMouse();
				group.active?.wake();
				group.active = tab;
			}
			return { result: await this.state(group) };
		}
		const tab = group.active;
		if (!tab) throw new Error("Open a new browser tab first");
		if (command.action === "diagnostics") return { result: tab.logs.read(command.panel) };
		if (
			(command.action === "upload" || command.action === "download") &&
			!signal &&
			(command.target?.tab !== tab.id || command.target.url !== tab.page.url())
		)
			throw new Error("The page changed. Confirm the file transfer again.");
		if (command.action === "fit") {
			tab.fitPane = true;
			return {};
		}
		if (command.action === "resize") {
			await tab.resize(command);
			tab.fitPane = false;
			return { result: tab.page.viewportSize() };
		}
		return tab.act(command, folder, signal);
	}
}

function profileKey(scope: Scope) {
	return scope.grant?.mode === "isolated" ? scope.grant.id : scope.project;
}

function groupName({ grant, conversation }: Scope) {
	return grant?.mode === "authenticated" ? `${grant.id}:${conversation}` : conversation;
}

export class BrowserEngine {
	private projects = new Map<string, Project>();
	private remotes = new RemoteBrowsers();
	private grants = new Map<string, Grant>();

	// Never open a tab or extend a profile's lifetime just to wait.
	waitForChange(scope: Scope, since: number, popupId?: string, popupSince?: number) {
		if (scope.agent || scope.locked || scope.revokeOnly) return;
		if (scope.machine) return this.remotes.waitForChange(scope, since);
		return this.projects.get(profileKey(scope))?.waitForChange(groupName(scope), since, popupId, popupSince);
	}

	// Reading a video frame must never create a profile, switch tabs or extend its lifetime.
	videoTab(scope: Scope, id: string) {
		if (
			scope.agent ||
			scope.participant ||
			scope.locked ||
			scope.grant ||
			scope.machine ||
			!scope.session ||
			this.grants.has(scope.session)
		)
			return;
		return this.projects.get(scope.project)?.videoTab(scope.conversation, id);
	}

	grantFor(session: string) {
		return this.grants.get(session);
	}

	private async share(scope: Scope, command: Extract<Command, { action: "share" }>): Promise<Reply> {
		const { session, project, grant } = scope;
		if (!session || scope.agent || scope.participant) throw new Error("Only the owner can change browser sharing.");
		if (command.mode === (grant?.mode ?? "private")) return {};
		if (command.mode === "authenticated" && !command.confirmSignIns)
			throw new Error("Confirm sharing this project's sign-ins first.");
		if (command.mode !== "private" && this.projects.get(project)?.popup)
			throw new Error("Close the private extension popup before sharing.");
		if (command.mode !== "private" && this.projects.get(project)?.signingIn)
			throw new Error("Return to the pane before sharing.");
		if (command.mode === "private") this.grants.delete(session);
		else this.grants.set(session, { id: randomUUID(), project, mode: command.mode });
		if (grant?.mode === "authenticated") await this.projects.get(project)?.endSharing(grant.id);
		else if (grant) {
			const isolated = this.projects.get(grant.id);
			this.projects.delete(grant.id);
			if (isolated) {
				this.controlFor(scope).profiles.delete(isolated);
				await isolated.close();
			}
		}
		return {};
	}
	private controls = new Map<string, ProjectControl>();

	private controlFor(scope: Scope) {
		let control = this.controls.get(scope.project);
		if (!control) {
			control = new ProjectControl();
			this.controls.set(scope.project, control);
		}
		return control;
	}
	private root: string;
	private chromium: typeof chromium;
	private idleMs: number;
	private readonly action?: PrivateAction;
	private readonly streaming?: (project: string) => boolean;
	constructor(
		root: string,
		browser: typeof chromium,
		idleMs = idleTimeout,
		action?: PrivateAction,
		streaming?: (project: string) => boolean,
	) {
		this.streaming = streaming;
		this.action = action;
		this.root = root;
		this.chromium = browser;
		this.idleMs = idleMs;
	}
	async run(scope: Scope, command: Command, reach?: () => Promise<RemoteHost>, remoteView?: string): Promise<Reply> {
		if (scope.agent && !Object.hasOwn(parameters, command.action))
			throw new Error("This action is reserved for the browser owner");
		const popup = command.action === "openPopup" || "popup" in command;
		const privateOwner =
			this.action &&
			scope.session &&
			!scope.noFiles &&
			!scope.machine &&
			!scope.locked &&
			!scope.agent &&
			!scope.participant &&
			!scope.grant &&
			!scope.revokeOnly;
		if (popup && !privateOwner) throw new Error("Extensions require a private local owner session.");
		if (scope.machine || scope.locked) this.projects.get(scope.project)?.popupFor(scope.conversation)?.dismiss();
		const remote = await this.remotes.run(
			scope,
			command,
			reach,
			remoteView,
			(options) => new Project(this.chromium, "", this.idleMs, this.controlFor(scope), options),
			this.controlFor(scope),
		);
		if (remote) return remote;
		const { grant, session, locked, participant, noFiles } = scope;
		const checkGrant = () => {
			if (session && grant !== this.grantFor(session)) throw new Error("Browser sharing changed.");
		};
		checkGrant();
		if (scope.revokeOnly) {
			if (grant && !participant && !scope.agent) {
				if (command.action === "state")
					return { sharing: { view: grant.id, mode: grant.mode, owner: true, files: false, locked: true } };
				if (command.action === "share" && command.mode === "private") return this.share(scope, command);
			}
			throw new Error("Stop sharing the local browser before using SSH.");
		}
		if (command.action === "share") return this.share(scope, command);
		const sharing = {
			view: grant?.id ?? scope.project,
			mode: grant?.mode ?? ("private" as const),
			owner: !participant && !scope.agent,
			files: !noFiles,
			locked,
		};
		if (locked) {
			if (sharing.owner) {
				const privateBrowser = this.projects.get(scope.project);
				if (privateBrowser?.signingIn && (command.action === "state" || command.action === "returnToPane"))
					return { ...(await privateBrowser.run(scope, command)), sharing };
				if (command.action === "state") return { sharing };
			}
			throw new Error("Choose a shared browser first.");
		}
		if (participant && ["resume", "collaborate", "evaluate", "resize", "fit", "install"].includes(command.action))
			throw new Error("Only the owner can perform this action.");
		if (grant && ["desktop", "returnToPane"].includes(command.action))
			throw new Error("Desktop sign-in requires a private browser.");
		if (noFiles && ["saveImage", "upload", "download"].includes(command.action))
			throw new Error("File transfer requires hands-on access to This device.");
		if (
			command.action === "desktop" &&
			[...this.grants.values()].some((entry) => entry.project === scope.project && entry.mode === "authenticated")
		)
			throw new Error("Stop sharing project sign-ins before opening desktop Chromium.");
		const isolated = grant?.mode === "isolated";
		const key = profileKey(scope);
		let project = this.projects.get(key);
		if (!project) {
			// Playwright manages an empty-path profile in a disposable directory.
			const profile = isolated ? "" : join(this.root, createHash("sha256").update(scope.project).digest("hex"));
			project = new Project(
				this.chromium,
				profile,
				this.idleMs,
				this.controlFor(scope),
				undefined,
				isolated ? undefined : this.action,
			);
			this.projects.set(key, project);
		}
		const toolbar = () =>
			privateOwner &&
			project.toolbar &&
			!this.streaming?.(scope.project) &&
			![...this.grants.values()].some((entry) => entry.project === scope.project);
		try {
			if (popup) {
				if (!toolbar()) throw new Error("Extensions require a private project profile.");
				return await project.popupAction(scope.conversation, command);
			}
			// A shared project profile reuses cookies, never a private conversation's tabs.
			const reply = await project.run(
				{ ...scope, conversation: groupName(scope) },
				participant && command.action === "state" ? { ...command, pane: undefined } : command,
			);
			if (reply.context && noFiles) reply.context.noSave = true;
			if (command.action === "state") {
				reply.sharing = sharing;
				if (reply.state && !reply.state.desktop && toolbar()) {
					reply.state.toolbar = project.toolbar;
					// A second pane of the same conversation must not receive popup
					// pixels, steal focus or keep the extension alive.
					if (reply.state.control === "human" && command.popupId && command.popupId === project.popup?.id)
						reply.state.popup = project
							.popupFor(scope.conversation, reply.state.active)
							?.watch(command.popupSince);
				}
			}
			return reply;
		} finally {
			checkGrant();
		}
	}
	async close() {
		await Promise.all([this.remotes.close(), ...Array.from(this.projects.values(), (project) => project.close())]);
		this.projects.clear();
		this.controls.clear();
		this.grants.clear();
	}
}
