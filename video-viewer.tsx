import { useLayoutEffect, useRef } from "react";
import type { VideoTicket } from "./protocol.ts";
import { DelayMeter } from "./video-rate.ts";

export function supportsVideo() {
	return (
		typeof WebTransport !== "undefined" &&
		typeof VideoDecoder !== "undefined" &&
		typeof EncodedVideoChunk !== "undefined"
	);
}

export class VideoViewer {
	readonly ticket: VideoTicket;
	private meter = new DelayMeter();
	private controller = new AbortController();
	private failed: () => void;
	private lastFrame = 0;
	private received?: number;
	private waitingSince = performance.now();

	constructor(ticket: VideoTicket, failed: () => void) {
		this.ticket = ticket;
		this.failed = failed;
	}

	close = () => this.controller.abort();

	fail = () => {
		if (this.controller.signal.aborted) return;
		this.close();
		this.failed();
	};

	feedback() {
		return { id: this.ticket.id, playing: !!this.lastFrame, lag: this.meter.read() };
	}

	check(revision: number) {
		// An idle page is healthy. A changing page with no decoded frames isn't.
		const now = performance.now();
		if (this.lastFrame && this.received === revision) this.waitingSince = now;
		this.received = revision;
		if (now - Math.max(this.waitingSince, this.lastFrame) > (this.lastFrame ? 2000 : 6000)) this.fail();
	}

	pixel(timestamp: number) {
		this.lastFrame = performance.now();
		this.meter.sample(timestamp, this.lastFrame);
	}
}

export function VideoCanvas({ viewer }: { viewer: VideoViewer }) {
	const frame = useRef<HTMLIFrameElement>(null);
	useLayoutEffect(() => {
		const node = frame.current!;
		const message = (e: MessageEvent) => {
			if (!e.source || e.source !== node.contentWindow) return;
			if (e.data?.kind === "pixel" && Number.isFinite(e.data.timestamp)) {
				viewer.pixel(e.data.timestamp);
				node.dataset.ready = "true";
			}
			if (e.data?.kind === "failed") viewer.fail();
		};
		window.addEventListener("message", message);
		return () => window.removeEventListener("message", message);
	}, [viewer]);
	return (
		<iframe
			ref={frame}
			sandbox="allow-scripts"
			referrerPolicy="no-referrer"
			tabIndex={-1}
			title="Browser video"
			src={viewer.ticket.url}
		/>
	);
}
