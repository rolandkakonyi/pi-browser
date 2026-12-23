import { useEffect, useEffectEvent, useRef, useState } from "react";
import { clipboard } from "./clipboard.ts";
import type { BrowserState, Command, Reply, Viewport } from "./protocol.ts";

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
	const poll = useEffectEvent((since?: number, popupSince?: number) => {
		const size = pendingSize.current;
		pendingSize.current = undefined;
		return request({ action: "state", since, popupId: popupId.current, popupSince, pane: size });
	});
	const wake = useRef<() => void>(undefined);
	useEffect(() => {
		let closed = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let previous: BrowserState | undefined;
		let activeUntil = 0;
		// Interrupt an idle wait on input, but don't schedule an extra poll per wheel event.
		function boost() {
			const now = performance.now();
			if (timer !== undefined && now >= activeUntil) {
				clearTimeout(timer);
				timer = setTimeout(tick, 0);
			}
			activeUntil = now + 300;
		}
		wake.current = boost;
		// Only one frame in flight. A hidden tab should neither stream nor keep the browser alive.
		async function tick() {
			timer = undefined;
			const start = performance.now();
			let interval = 250;
			if (!document.hidden && pane.current?.checkVisibility?.() !== false) {
				try {
					const reply = await poll(previous?.revision, previous?.popup?.revision);
					if (closed) return;
					setConnectionError("");
					setInstallation(reply.installation);
					setSharing(reply.sharing);
					setRemote(reply.remote);
					setCanInstall(reply.canInstall !== false);
					let next = reply.state;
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
						if (next.frame || next.popup?.jpeg || next.active !== previous?.active) boost();
						if (
							next.popup &&
							!next.popup.jpeg &&
							previous?.popup?.id === next.popup.id &&
							next.popup.revision === previous.popup.revision
						)
							next.popup.jpeg = previous.popup.jpeg;
						interval = performance.now() < activeUntil ? 1000 / 30 : 200;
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
					setState(undefined);
					setSharing(undefined);
					setRemote(undefined);
					setInstallation(undefined);
					setConnectionError(String(reason));
				}
			}
			timer = setTimeout(tick, Math.max(0, interval - (performance.now() - start)));
		}
		void tick();
		return () => {
			closed = true;
			interaction.current++;
			wake.current = undefined;
			clearTimeout(timer);
		};
	}, []);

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
				wake.current?.();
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
	};
}
