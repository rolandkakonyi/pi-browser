import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { clipboard } from "./clipboard.ts";
import type { BrowserState, Command, Reply, Viewport } from "./protocol.ts";
import { supportsVideo, VideoViewer } from "./video-viewer.tsx";

export type Run = (command: Command, view?: string) => Promise<Reply>;
export type Action = (command: Command, done?: (reply: Reply) => void, failed?: (error: unknown) => void) => void;

export function activeUrl(state?: BrowserState) {
	return state?.tabs.find((tab) => tab.id === state.active)?.url;
}

export function useBrowser(request: Run) {
	const pane = useRef<HTMLDivElement>(null);
	const [state, setState] = useState<BrowserState>();
	const human = useRef(false);
	// A clipboard permission prompt can outlive a tab, a navigation or even Resume.
	const interaction = useRef(0);
	const [sharing, setSharing] = useState<Reply["sharing"]>();
	const [remote, setRemote] = useState<Reply["remote"]>();
	const view = state?.remote?.id ?? remote?.machine ?? sharing?.view;
	const run = (command: Command) => request(command, view);
	const [canInstall, setCanInstall] = useState(true);
	const [installation, setInstallation] = useState<string>();
	const [installing, setInstalling] = useState(false);
	const [error, setError] = useState("");
	const [connectionError, setConnectionError] = useState("");
	// Piggyback the latest measurement on the next poll. Layout isn't a user action:
	// it must neither take over from the agent nor extend the idle timeout.
	const pendingSize = useRef<Viewport | undefined>(undefined);
	const popupId = useRef<string | undefined>(undefined);
	const player = useRef<VideoViewer | undefined>(undefined);
	const [video, setVideo] = useState<VideoViewer>();
	const [videoMode, setVideoMode] = useState<Reply["videoMode"]>();
	const [videoFailed, setVideoFailed] = useState(false);
	const [connecting, setConnecting] = useState(false);
	const opening = useRef<AbortController | undefined>(undefined);
	const stopVideo = useCallback(() => {
		opening.current?.abort();
		player.current?.close();
		player.current = undefined;
		setVideo(undefined);
	}, []);
	async function toggleVideo() {
		if (player.current) {
			stopVideo();
			return;
		}
		if (connecting || !state?.active) return;
		const pending = new AbortController();
		opening.current = pending;
		setConnecting(true);
		setVideoFailed(false);
		try {
			const { video: ticket } = await run({ action: "video", tab: state.active });
			if (!ticket || pending.signal.aborted) return;
			player.current = new VideoViewer(ticket, () => {
				stopVideo();
				setVideoFailed(true);
			});
		} catch {
			setError("Video unavailable. Using JPEG.");
		} finally {
			opening.current = undefined;
			setConnecting(false);
		}
	}

	const poll = useEffectEvent((since?: number, viewer?: VideoViewer, popupSince?: number) => {
		const size = pendingSize.current;
		pendingSize.current = undefined;
		return request({
			action: "state",
			popupId: popupId.current,
			popupSince,
			since: viewer ? undefined : since,
			pane: size,
			video: viewer?.feedback(),
		});
	});
	useEffect(() => {
		let closed = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let previous: BrowserState | undefined;
		let streaming = false;
		// Only one frame in flight. A hidden tab should neither stream nor keep the browser alive.
		async function tick() {
			timer = undefined;
			let interval = 250;
			if (!document.hidden && pane.current?.checkVisibility?.() !== false) {
				try {
					const viewer = player.current;
					const reply = await poll(streaming ? undefined : previous?.revision, viewer, previous?.popup?.revision);
					streaming = reply.videoMode === "active";
					if (closed) return;
					setConnectionError("");
					setInstallation(reply.installation);
					setSharing(reply.sharing);
					setRemote(reply.remote);
					setCanInstall(reply.canInstall !== false);
					let next = reply.state;
					setVideoMode(supportsVideo() ? reply.videoMode : undefined);
					if (previous && previous.active !== next?.active) opening.current?.abort();
					if (viewer && viewer === player.current) {
						if (reply.videoMode === "active" && next?.active === viewer.ticket.tab) {
							viewer.check(next.revision);
							if (player.current === viewer) setVideo(viewer);
						} else stopVideo();
					}
					if (previous?.popup?.id === popupId.current && !next?.popup) popupId.current = undefined;
					if (
						previous &&
						(previous.active !== next?.active ||
							(previous.control === "human" && next?.control !== "human") ||
							activeUrl(previous) !== activeUrl(next))
					)
						interaction.current++;
					human.current = next?.control === "human";
					if (next?.active) {
						// The server waits when the revision hasn't changed. Request the
						// next frame immediately, even when the last one was a timeout.
						interval = viewer && viewer === player.current ? 150 : 0;
						if (
							next.popup &&
							!next.popup.jpeg &&
							previous?.popup?.id === next.popup.id &&
							next.popup.revision === previous.popup.revision
						)
							next.popup.jpeg = previous.popup.jpeg;
						if (
							next.frame === undefined &&
							next.active === previous?.active &&
							next.revision === previous.revision
						)
							next = { ...next, frame: previous.frame };
					}
					setState(next);
					previous = next;
				} catch (reason) {
					if (closed) return;
					interval = 1500;
					interaction.current++;
					previous = undefined;
					stopVideo();
					setState(undefined);
					setSharing(undefined);
					setRemote(undefined);
					setInstallation(undefined);
					setConnectionError(String(reason));
				}
			} else if (player.current) {
				stopVideo();
				previous = undefined;
			}
			timer = setTimeout(tick, interval);
		}
		// Defer the first request so an immediate effect cleanup can cancel it too.
		timer = setTimeout(tick, 0);
		return () => {
			closed = true;
			opening.current?.abort();
			player.current?.close();
			player.current = undefined;
			interaction.current++;
			clearTimeout(timer);
		};
	}, [stopVideo]);

	async function install() {
		setInstalling(true);
		setError("");
		try {
			await run({ action: "install" });
		} catch (reason) {
			setError(String(reason));
		} finally {
			setInstalling(false);
		}
	}

	// Keep the initial down/up and subsequent typing in order across the takeover round trip.
	const queue = useRef(Promise.resolve());
	const pending = useRef<{ command: Command; view?: string }>(undefined);
	const act: Action = (command, done, failed) => {
		const moving = command.action === "mouse" && command.event === "move";
		const mergeable = !done && !failed && (moving || command.action === "scroll");
		if (mergeable && pending.current && pending.current.view === view) {
			const last = pending.current.command;
			if (moving && last.action === "mouse") {
				pending.current.command = command;
				return;
			}
			// Preserve distance without merging across scroll targets or direction changes at a boundary.
			if (
				command.action === "scroll" &&
				last.action === "scroll" &&
				last.x === command.x &&
				last.y === command.y &&
				last.dx * command.dx >= 0 &&
				last.dy * command.dy >= 0
			) {
				pending.current.command = { ...command, dx: last.dx + command.dx, dy: last.dy + command.dy };
				return;
			}
		}
		const sequence = moving ? interaction.current : ++interaction.current;
		const entry = { command, view };
		pending.current = mergeable ? entry : undefined;
		queue.current = queue.current
			.then(async () => {
				if (pending.current === entry) pending.current = undefined;
				const command = entry.command;
				if (moving && !human.current && !state?.collaborative) return;
				if (
					command.action === "takeover" ||
					(command.action !== "resume" &&
						command.action !== "collaborate" &&
						!("popup" in command) &&
						!state?.collaborative &&
						!human.current)
				) {
					await run({ action: "takeover" });
					human.current = true;
				}
				if (command.action === "takeover") return;
				const reply = await run(command);
				if (command.action === "openPopup") popupId.current = reply.popupId;
				if (command.action === "resume") human.current = false;
				if ((command.action === "context" || command.action === "link") && sequence !== interaction.current) return;
				done?.(reply);
			})
			.catch((reason) => (failed ? failed(reason) : setError(String(reason))));
	};
	const clip = clipboard(act, setError, () => interaction.current);
	return {
		run,
		view,
		remote,
		pane,
		pendingSize,
		state,
		sharing,
		canInstall,
		installation,
		installing,
		install,
		act,
		clip,
		error,
		setError,
		connectionError,
		video,
		videoMode,
		videoFailed,
		connecting,
		toggleVideo,
	};
}
