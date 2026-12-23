import {
	bool,
	int,
	lit,
	num,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	type ThingId,
	union,
} from "@earendil-works/pi-roam/v1";

const sharingMode = oneOf("private", "isolated", "authenticated");
export type SharingMode = Static<typeof sharingMode>;
export type Sharing = { view: string; mode: SharingMode; owner: boolean; files: boolean; locked?: boolean };
export type Grant = { id: string; project: string; mode: Exclude<SharingMode, "private"> };
export type Scope = {
	project: string;
	conversation: string;
	folder: string;
	agent: boolean;
	session?: string;
	machine?: ThingId;
	machineName?: string;
	grant?: Grant;
	participant?: boolean;
	person?: string;
	noFiles?: boolean;
	revokeOnly?: boolean;
	locked?: boolean;
};
export type Point = { x: number; y: number };
export type Viewport = { width: number; height: number };
export type Region = Point & Viewport;
export type PageContext = {
	handled: boolean;
	editable: boolean;
	selected: boolean;
	link?: string;
	image?: boolean;
	noSave?: boolean;
};

/** A captured selection. Screenshots use JPEG base64 without a data URL prefix. */
export type Annotation = {
	scroll?: Point;
	url: string;
	viewport: Viewport;
	region: Region;
	screenshot: string;
	element?: string;
	styles?: Record<string, string>;
	comment: string;
};

const position = { x: num(), y: num() };
const selector = str({ min: 1, max: 16384 });
const panel = oneOf("console", "errors", "network");
export type Panel = Static<typeof panel>;

const url = str({ min: 1, max: 65536 });
const tab = { tab: str({ min: 1, max: 128 }) };
const file = { selector, path: str({ max: 4096 }) };
const transferTarget = opt(obj({ ...tab, url }));
const size = int({ min: 100, max: 4096 });
export const parameters = {
	new: { url: opt(url) },
	navigate: { url },
	switch: tab,
	close: tab,
	back: {},
	forward: {},
	reload: {},
	tabs: {},
	screenshot: {},
	read: {},
	resize: { width: size, height: size },
	click: { selector },
	fill: { selector, text: str() },
	type: { text: str() },
	key: { key: str({ max: 128 }) },
	mouse: { event: oneOf("down", "up", "move", "click"), ...position, button: opt(oneOf("left", "middle", "right")) },
	scroll: { dx: num(), dy: num(), x: opt(num()), y: opt(num()) },
	evaluate: { script: str({ max: 1_000_000 }) },
	diagnostics: { panel },
	inspect: position,
	upload: file,
	download: file,
} as const;

const popup = { popup: str({ min: 1, max: 128 }) };
export const Command = union([
	obj({
		action: lit("state"),
		since: opt(int()),
		popupId: opt(popup.popup),
		popupSince: opt(int()),
		video: opt(obj({ id: str({ min: 1, max: 64 }), playing: bool(), lag: opt(int({ min: 0, max: 60000 })) })),
		pane: opt(obj(parameters.resize)),
	}),
	obj({ action: lit("video"), ...tab }),
	obj({ action: lit("openPopup"), ...tab, url, confirmAction: str({ min: 1, max: 128 }) }),
	obj({ action: lit("dismissPopup"), ...popup }),
	obj({ action: lit("popupClick"), ...popup, ...position }),
	obj({ action: lit("popupKey"), ...popup, key: str({ min: 1, max: 16 }) }),
	obj({ action: oneOf("install", "takeover", "resume", "fit", "returnToPane") }),
	obj({ action: lit("share"), mode: sharingMode, confirmSignIns: opt(bool()) }),
	obj({ action: lit("collaborate"), enabled: bool() }),
	obj({ action: lit("desktop"), origin: url }),
	obj({ action: lit("connect"), machine: str({ min: 1, max: 200 }), origin: str({ min: 1, max: 128 }) }),
	obj({ action: lit("disconnect") }),
	obj({ action: lit("context"), ...position }),
	obj({ action: lit("link"), ...position }),
	obj({ action: lit("selection") }),
	obj({ action: lit("edit"), operation: oneOf("selectAll", "deleteSelection", "paste"), text: opt(str()) }),
	obj({ action: lit("image"), ...position }),
	obj({ action: lit("saveImage"), ...position, path: file.path }),
	obj({ action: lit("find"), query: str({ min: 1, max: 4096 }), backwards: opt(bool()) }),
	obj({ action: lit("annotate"), ...position, width: opt(num()), height: opt(num()) }),
	obj({ action: oneOf("back", "forward", "reload", "tabs", "screenshot", "read") }),
	obj({ action: lit("new"), ...parameters.new }),
	obj({ action: lit("navigate"), ...parameters.navigate }),
	obj({ action: lit("switch"), ...parameters.switch }),
	obj({ action: lit("close"), ...parameters.close }),
	obj({ action: lit("resize"), ...parameters.resize }),
	obj({ action: lit("click"), ...parameters.click }),
	obj({ action: lit("fill"), ...parameters.fill }),
	obj({ action: lit("type"), ...parameters.type }),
	obj({ action: lit("key"), ...parameters.key }),
	obj({ action: lit("mouse"), ...parameters.mouse, clickCount: opt(int({ min: 1, max: 3 })) }),
	obj({ action: lit("scroll"), ...parameters.scroll }),
	obj({ action: lit("evaluate"), ...parameters.evaluate }),
	obj({ action: lit("diagnostics"), ...parameters.diagnostics }),
	obj({ action: lit("inspect"), ...parameters.inspect }),
	obj({ action: lit("upload"), ...parameters.upload, target: transferTarget }),
	obj({ action: lit("download"), ...parameters.download, target: transferTarget }),
]);
export type Command = Static<typeof Command>;

// Login paths, queries and fragments can contain credentials. Never put them on a command line.
export function siteOrigin(url?: string) {
	const site = url && URL.parse(url);
	return site && (site.protocol === "https:" || site.protocol === "http:") ? site.origin : "about:blank";
}

export type DesktopState = "opening" | "open" | "closed" | "failed";
export type PopupCommand = Extract<Command, { action: "openPopup" } | { popup: string }>;
export type PopupFrame = Viewport & { id: string; revision: number; jpeg?: string };
export type BrowserState = {
	toolbar?: { id: string; name: string; version: string };
	popup?: PopupFrame;
	desktop?: DesktopState;
	remote?: { origin: string; id: string };
	lastInputBy?: string;
	collaborative?: boolean;
	scroll?: Point;
	tabs: { id: string; title: string; url: string }[];
	active: string;
	fitPane: boolean;
	viewport: Viewport;
	control: "agent" | "human" | "idle";
	revision: number;
	/** JPEG bytes, sent separately from the JSON reply. */
	frame?: Uint8Array<ArrayBuffer>;
};
export type VideoTicket = { id: string; tab: string; url: string };
export type Reply = {
	video?: VideoTicket;
	videoMode?: "available" | "busy" | "active";
	popupId?: string;
	sharing?: Sharing;
	state?: BrowserState;
	remote?: { machine: string; name: string; paused?: boolean };
	context?: PageContext;
	link?: string;
	text?: string;
	png?: string;
	result?: unknown;
	annotation?: Annotation;
	screenshot?: string;
	installation?: string;
	canInstall?: boolean;
};
