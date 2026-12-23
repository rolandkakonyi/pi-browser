import { usePopup } from "@earendil-works/pi-roam/v1/web";
import {
	type KeyboardEvent,
	type PointerEvent,
	type ReactNode,
	useEffect,
	useEffectEvent,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type { clipboard } from "./clipboard.ts";
import { type MenuTarget, PageMenu } from "./page-menu.tsx";
import styles from "./pane.module.css";
import type { Command, Point, Region, Viewport } from "./protocol.ts";
import { pagePoint, useTouch } from "./touch.ts";
import type { Action, Run } from "./use-browser.ts";
import { VideoCanvas, type VideoViewer } from "./video-viewer.tsx";

type ScreenProps = {
	frame?: Uint8Array<ArrayBuffer>;
	video?: VideoViewer;
	viewport: Viewport;
	pendingSize?: React.RefObject<Viewport | undefined>;
	mode: "annotate" | "inspect" | undefined;
	human: boolean;
	shared?: boolean;
	url?: string;
	action: Action;
	run: Run;
	clip: ReturnType<typeof clipboard>;
	find: () => void;
	children: ReactNode;
};

function point(event: React.MouseEvent, viewport: Viewport): Point {
	return pagePoint({ x: event.clientX, y: event.clientY }, event.currentTarget, viewport);
}

function rectangle(a: Point, b: Point): Region {
	return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) };
}

export function bounds(region: Region, viewport: Viewport) {
	return {
		left: `${(100 * region.x) / viewport.width}%`,
		top: `${(100 * region.y) / viewport.height}%`,
		width: `${(100 * region.width) / viewport.width}%`,
		height: `${(100 * region.height) / viewport.height}%`,
	};
}

function keyCommand(event: KeyboardEvent): Command | undefined {
	const { key, metaKey, ctrlKey, altKey, shiftKey } = event;
	if (event.nativeEvent.isComposing || ["Shift", "Control", "Alt", "Meta", "Dead", "Process"].includes(key)) return;
	if ((metaKey || ctrlKey) && key.toLowerCase() === "v") return; // paste delivers the text
	if (!ctrlKey && !metaKey && !altKey && [...key].length === 1) return { action: "type", text: key };
	const chord = [ctrlKey && "Control", metaKey && "Meta", altKey && "Alt", shiftKey && "Shift", key];
	return { action: "key", key: chord.filter(Boolean).join("+") };
}

export function Screen({
	frame,
	video,
	viewport,
	pendingSize,
	mode,
	human,
	shared,
	url,
	action,
	run,
	clip,
	find,
	children,
}: ScreenProps) {
	const input = useRef<HTMLDivElement>(null);
	const image = useRef<HTMLImageElement>(null);
	useLayoutEffect(() => {
		if (!frame) return;
		const src = URL.createObjectURL(new Blob([frame], { type: "image/jpeg" }));
		image.current!.src = src;
		return () => URL.revokeObjectURL(src);
	}, [frame]);
	const popup = usePopup();
	const [menu, setMenu] = useState<MenuTarget>();
	const dismiss = useEffectEvent(() => {
		setMenu(undefined);
		popup.onOpenChange(false);
	});
	useEffect(() => {
		if (!human) dismiss();
	}, [human]);
	useEffect(() => {
		if (menu && menu.url !== url) dismiss();
	}, [menu, url]);
	const [hover, setHover] = useState<Point>();
	const [preview, setPreview] = useState("");
	const lookup = useEffectEvent((at: Point) => run({ action: "link", ...at }));
	useEffect(() => {
		setPreview("");
		if (!hover || mode || popup.open) return;
		let active = true;
		// A passive hit test never sends a mouse event or pauses the agent.
		const timer = setTimeout(() => {
			void lookup(hover).then(
				(r) => {
					if (active) setPreview(r.link ?? "");
				},
				() => {},
			);
		}, 120);
		return () => {
			active = false;
			clearTimeout(timer);
		};
	}, [hover, mode, popup.open]);

	function context(at: Point, left: number, top: number) {
		action({ action: "context", ...at }, ({ context: page }) => {
			if (!page || page.handled) return;
			setMenu({ page, at, url, anchor: { getBoundingClientRect: () => new DOMRect(left, top, 0, 0) } });
			popup.onOpenChange(true);
		});
	}

	const stage = useRef<HTMLDivElement>(null);
	const [height, setHeight] = useState<number>();
	// Container query lengths can resolve to zero while Pi creates the split.
	useLayoutEffect(() => {
		const observer = new ResizeObserver(([{ contentRect }]) => {
			const { width, height } = contentRect;
			setHeight(height);
			if (!pendingSize || !width || !height) return;
			const clamp = (n: number) => Math.min(4096, Math.max(100, Math.round(n)));
			pendingSize.current = { width: clamp(width), height: clamp(height) };
		});
		observer.observe(stage.current!);
		return () => {
			observer.disconnect();
			if (pendingSize) pendingSize.current = undefined;
		};
	}, [pendingSize]);
	const start = useRef<Point | null>(null);
	const lastClick = useRef<{ at: Point; time: number; count: number } | undefined>(undefined);
	const [selection, setSelection] = useState<Region>();
	function pointer(event: PointerEvent<HTMLDivElement>, phase: "down" | "move" | "up" | "cancel") {
		if (event.pointerType === "touch") return; // the stage takes fingers
		const at = point(event, viewport);
		if (phase === "move" && !start.current && !mode && !event.buttons) setHover(at);
		if (phase === "down") {
			setHover(undefined);
			event.currentTarget.focus({ preventScroll: true });
			const mac = /Mac|iPhone|iPad/.test(navigator.platform);
			if (!mode && (event.button === 2 || (mac && event.ctrlKey && event.button === 0))) {
				context(at, event.clientX, event.clientY);
				return;
			}
			if (!mode && (event.button === 3 || event.button === 4)) {
				event.preventDefault();
				action({ action: event.button === 3 ? "back" : "forward" });
				return;
			}
			if (!mode && (event.button === 1 || event.metaKey || event.ctrlKey)) {
				event.preventDefault();
				action({ action: "link", ...at }, ({ link }) => {
					if (link) action({ action: "new", url: link });
				});
				return;
			}
			if (event.button > 0) return;
			event.currentTarget.setPointerCapture?.(event.pointerId);
		}
		press(phase, at);
	}
	function press(phase: "down" | "move" | "up" | "cancel", at: Point) {
		if (phase !== "down" && !start.current && !(human && !shared && !mode && phase === "move")) return;
		if (phase === "down") {
			start.current = at;
			const time = performance.now();
			const last = lastClick.current;
			const repeat = last && time - last.time < 450 && Math.hypot(last.at.x - at.x, last.at.y - at.y) < 5;
			lastClick.current = { at, time, count: repeat && last.count < 3 ? last.count + 1 : 1 };
		}
		if (!mode) {
			const count = lastClick.current?.count ?? 1;
			action({
				action: "mouse",
				event: phase === "cancel" ? "up" : phase,
				...at,
				button: "left",
				...(phase !== "move" && count > 1 ? { clickCount: count } : {}),
			});
		} else if (phase === "cancel") {
			setSelection(undefined);
		} else if (mode === "inspect") {
			if (phase === "up") action({ action: "inspect", ...at });
		} else {
			const region = rectangle(start.current!, at);
			if (phase === "up") {
				action({ action: "annotate", ...(region.width > 3 && region.height > 3 ? region : at) });
				setSelection(undefined);
			} else setSelection(region);
		}
		if (phase === "up" || phase === "cancel") start.current = null;
	}
	const { view, handlers, reset } = useTouch({
		stage,
		surface: input,
		viewport,
		picking: mode !== undefined,
		action,
		press(phase, client) {
			if (phase === "down") {
				setHover(undefined);
				input.current!.focus({ preventScroll: true });
			}
			press(phase, pagePoint(client, input.current!, viewport));
		},
	});
	// Screen is keyed by tab. Discard stale gestures here too, but let a gesture survive its own takeover.
	const target = useRef({ human, mode, url, viewport });
	useLayoutEffect(() => {
		const last = target.current;
		target.current = { human, mode, url, viewport };
		if (
			(last.human && !human) ||
			last.mode !== mode ||
			last.url !== url ||
			last.viewport.width !== viewport.width ||
			last.viewport.height !== viewport.height
		) {
			reset();
			start.current = null;
			lastClick.current = undefined;
			setSelection(undefined);
		}
	}, [human, mode, url, viewport, reset]);
	return (
		<div ref={stage} className={styles.stage} {...handlers}>
			{menu && <PageMenu target={menu} popup={popup} input={input} action={action} clip={clip} find={find} />}
			{preview && (
				<span className={styles.preview} dir="ltr">
					{preview}
				</span>
			)}
			<div
				className={styles.screen}
				style={{
					width: viewport.width * Math.min(1, (height || viewport.height) / viewport.height),
					maxWidth: "100%",
					aspectRatio: `${viewport.width}/${viewport.height}`,
					transform: view.zoom > 1 ? `translate(${view.x}px, ${view.y}px) scale(${view.zoom})` : undefined,
				}}
			>
				<div
					role="application"
					ref={input}
					onPointerLeave={() => setHover(undefined)}
					onAuxClick={(e) => e.preventDefault()}
					aria-label="Interactive browser"
					// biome-ignore lint/a11y/noNoninteractiveTabindex: the streamed remote application receives keyboard input here.
					tabIndex={0}
					className={styles.input}
					data-mode={mode}
					onPointerDown={(e) => pointer(e, "down")}
					onPointerMove={(e) => pointer(e, "move")}
					onPointerUp={(e) => pointer(e, "up")}
					onPointerCancel={(e) => pointer(e, "cancel")}
					onContextMenu={(e) => {
						e.preventDefault();
						e.stopPropagation();
						if (!mode && e.button === 0 && !e.ctrlKey) context(point(e, viewport), e.clientX, e.clientY);
					}}
					onWheel={(e) => {
						setHover(undefined);
						const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? viewport.height : 1;
						action({ action: "scroll", ...point(e, viewport), dx: e.deltaX * scale, dy: e.deltaY * scale });
					}}
					onKeyDown={(e) => {
						if (mode) return;
						if ((e.metaKey || e.ctrlKey) && !e.altKey) {
							const op = { c: clip.copy, x: clip.cut, a: clip.selectAll }[e.key.toLowerCase()];
							if (op) {
								e.preventDefault();
								e.stopPropagation();
								void op();
								return;
							}
						}
						if (e.key === "Escape") e.currentTarget.blur();
						const command = keyCommand(e);
						if (command) {
							e.preventDefault();
							e.stopPropagation();
							action(command);
						}
					}}
					onPaste={(e) => {
						if (!mode) {
							e.preventDefault();
							e.stopPropagation();
							const text = e.clipboardData.getData("text/plain");
							if (text) action({ action: "edit", operation: "paste", text });
						}
					}}
				>
					{frame && <img ref={image} alt="Browser page" draggable={false} />}
					{video && <VideoCanvas viewer={video} />}
					{!frame && !video && <div className={styles.empty}>Waiting for page…</div>}
				</div>
				{selection && <div className={styles.region} style={bounds(selection, viewport)} />}
				{children}
			</div>
		</div>
	);
}
