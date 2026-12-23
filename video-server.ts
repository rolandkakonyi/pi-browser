import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { pluginFile } from "@earendil-works/chord/plugins";
import type { PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import type { HttpRoute } from "@earendil-works/pi-roam/v1/server";
import { build } from "esbuild";
import { type Browser, chromium } from "playwright";
import type { BrowserEngine } from "./engine.ts";
import type { Reply, Scope, VideoTicket } from "./protocol.ts";
import type { Capture } from "./video-publisher.ts";
import { VideoRate } from "./video-rate.ts";
import { type RelayConfig, startRelay, type VideoEndpoint } from "./video-relay.ts";

export const videoPath = "/_browser/video";
class Stream {
	viewer?: { script: string; endpoint: VideoEndpoint; signIn: string };
	readonly id = randomUUID();
	readonly lifetime = new AbortController();
	readonly rate = new VideoRate();
	browser?: Browser;
	private timer?: NodeJS.Timeout;
	private end: () => void;

	constructor(end: () => void) {
		this.end = end;
		this.renew(12000);
	}

	renew(ms = 3000) {
		clearTimeout(this.timer);
		this.timer = setTimeout(this.close, ms).unref();
	}
	close = () => {
		if (this.lifetime.signal.aborted) return;
		clearTimeout(this.timer);
		this.lifetime.abort();
		this.end();
		void this.browser?.close().catch(() => {});
	};
}

// The one configured UDP endpoint is for one private owner pane at a time.
// The relay never decides which Pi frames an established viewer may receive.
export class VideoServer {
	private stream?: Stream;
	private project?: string;
	streaming = (project: string) => this.project === project;
	private source?: NonNullable<ReturnType<BrowserEngine["videoTab"]>>;
	private config: RelayConfig;

	constructor(config: RelayConfig) {
		this.config = config;
	}
	close() {
		this.stream?.close();
	}

	// A Pi-signed, one-use iframe route. Only this sandbox can dial the exact
	// relay. The main Pi page needs neither a script nor a connect-src exception.
	frame: HttpRoute = async (request, ctx) => {
		const principal = ctx.principal as PiRoamPrincipal | undefined;
		const stream = this.stream;
		const viewer = stream?.viewer;
		if (
			!stream ||
			!viewer ||
			stream.id !== request.params.id ||
			principal?.kind !== "person" ||
			principal.signIn !== viewer.signIn
		)
			return { kind: "error", status: 403 };
		stream.viewer = undefined;
		const { nonce, framer } = request;
		const authority = new URL(viewer.endpoint.url).origin;
		const csp = `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src ${authority}; base-uri 'none'; sandbox allow-scripts; frame-ancestors 'self'${framer ? ` ${framer}` : ""}`;
		const body = `<!doctype html><style nonce="${nonce}">body{margin:0}canvas{display:block;width:100vw;height:100vh}</style><canvas></canvas><script nonce="${nonce}">${viewer.script}\nwindow.playBrowserVideo(${JSON.stringify(viewer.endpoint)});</script>`;
		return {
			kind: "html",
			body,
			headers: { "Content-Security-Policy": csp, ...(!framer && { "X-Frame-Options": "SAMEORIGIN" }) },
		};
	};

	async open(
		engine: BrowserEngine,
		scope: Scope,
		tab: string,
		signIn: string,
		signed: (path: string) => Promise<string>,
		access: () => Promise<Scope>,
	): Promise<VideoTicket> {
		const source = engine.videoTab(scope, tab);
		if (!source?.frame || this.stream) throw new Error("Video unavailable or already in use.");
		const stream = new Stream(() => {
			this.stream = undefined;
			this.project = undefined;
			this.source = undefined;
		});
		this.stream = stream;
		this.project = scope.project;
		this.source = source;
		const { signal } = stream.lifetime;
		const verify = async () => {
			const current = await access();
			signal.throwIfAborted();
			if (engine.videoTab(current, tab) !== source) throw new Error("Browser access changed");
		};
		try {
			const relay = await startRelay(this.config, signal);
			const code = await build({
				entryPoints: [pluginFile("video-publisher.ts"), pluginFile("video-receiver.ts")],
				outdir: "out",
				minify: true,
				write: false,
				bundle: true,
				format: "iife",
				logLevel: "silent",
			});
			signal.throwIfAborted();
			const browser = await chromium.launch({
				channel: "chromium",
				chromiumSandbox: true,
				timeout: 6000,
			});
			stream.browser = browser;
			if (signal.aborted) await browser.close();
			signal.throwIfAborted();
			browser.on("disconnected", stream.close);
			const page = await browser.newPage({ serviceWorkers: "block" });
			page.on("pageerror", stream.close);
			// Chromium requires a genuine trustworthy origin for local WebTransport.
			// This short-lived listener never serves scripts, data or credentials.
			const blank = createServer((_req, res) =>
				res.writeHead(200, { "content-type": "text/html", connection: "close" }).end("<!doctype html>"),
			);
			try {
				blank.listen(0, "127.0.0.1");
				await once(blank, "listening", { signal });
				const address = blank.address();
				if (!address || typeof address === "string") throw new Error("Missing publisher origin");
				await page.goto(`http://127.0.0.1:${address.port}/`);
			} finally {
				blank.close();
				blank.closeAllConnections();
			}
			await page.exposeFunction("stopPublishing", stream.close);
			await page.exposeFunction("captureNext", async (since: number): Promise<Capture | null> => {
				await source.waitForChange(since);
				await verify();
				const { frame, revision } = source;
				if (!frame) throw new Error("Video source unavailable");
				if (revision === since) return null;
				return { jpeg: Buffer.from(frame).toString("base64"), revision, bitrate: stream.rate.bitrate };
			});
			const script = (name: string) => code.outputFiles.find((file) => file.path.endsWith(`${name}.js`))!.text;
			await page.addScriptTag({ content: script("video-publisher") });
			await page.evaluate((endpoint) => window.startPublishing(endpoint), relay.publisher);
			await verify();
			stream.renew(7000);
			stream.viewer = { signIn, endpoint: relay.viewer, script: script("video-receiver") };
			return { id: stream.id, tab, url: await signed(`${videoPath}/${stream.id}`) };
		} catch {
			stream.close();
			throw new Error("Could not start browser video. Check the configured relay and Chromium.");
		}
	}

	state(engine: BrowserEngine, scope: Scope, reply: Reply, feedback?: { id: string; playing: boolean; lag?: number }) {
		const state = reply.state;
		const tab = state && engine.videoTab(scope, state.active);
		const stream = this.stream;
		if (stream && feedback?.id === stream.id) {
			if (!tab || tab !== this.source) {
				stream.close();
				return;
			}
			stream.renew();
			stream.rate.feedback(feedback.lag, performance.now());
			if (feedback.playing) state!.frame = undefined;
			reply.videoMode = "active";
		} else if (tab) reply.videoMode = stream ? "busy" : "available";
	}
}
