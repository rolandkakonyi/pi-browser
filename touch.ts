import {
	type PointerEvent,
	type RefObject,
	useCallback,
	useEffectEvent,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import type { Command, Point, Viewport } from "./protocol.ts";

/** How the streamed page is magnified in its stage: the zoom, and the offset from the centre in client pixels. */
export type View = Point & { zoom: number };

/** The mouse as the remote page gets it, at a client position. */
export type Press = (phase: "down" | "move" | "up" | "cancel", client: Point) => void;

type Gesture =
	| { kind: "none" }
	// One finger that has not moved: a tap when it lifts, a held mouse button after a while.
	| { kind: "tap"; start: Point; timer: ReturnType<typeof setTimeout> }
	| Scroll
	| { kind: "press" }
	| Pinch;
type Scroll = { kind: "scroll"; at: Point; last: Point; time: number; velocity: Point };
type Pinch = { kind: "pinch"; middle: Point; distance: number };

const unzoomed: View = { zoom: 1, x: 0, y: 0 };
const maxZoom = 5;
const slop = 10;
const holdMs = 450;
// A lifted finger's speed (client pixels per ms) that keeps the page moving, and how fast that fades.
const flingSpeed = 0.3;
const flingFadeMs = 325;

const clamp = (value: number, limit: number) => Math.max(-limit, Math.min(limit, value));

/** `view` with the page covering the stage where it is larger, and centred where it is not. */
export function clampView(view: View, page: Viewport, stage: Viewport): View {
	const zoom = Math.max(1, Math.min(maxZoom, view.zoom));
	return {
		zoom,
		x: clamp(view.x, Math.max(0, (page.width * zoom - stage.width) / 2)),
		y: clamp(view.y, Math.max(0, (page.height * zoom - stage.height) / 2)),
	};
}

/** `view` after a pinch: what was under the fingers' middle `from` (relative to the stage's centre) is under `to`. */
export function pinchView(view: View, from: Point, to: Point, scale: number): View {
	const zoom = Math.max(1, Math.min(maxZoom, view.zoom * scale));
	const ratio = zoom / view.zoom;
	return { zoom, x: to.x - (from.x - view.x) * ratio, y: to.y - (from.y - view.y) * ratio };
}

/** Where client position `client` is on the remote page: Chromium CSS pixels, not sidebar pixels. */
export function pagePoint(client: Point, surface: Element, viewport: Viewport): Point {
	const box = surface.getBoundingClientRect();
	const pixel = (offset: number, rendered: number, actual: number) =>
		Math.max(0, Math.min(actual - 1, Math.floor((offset * actual) / rendered)));
	return {
		x: pixel(client.x - box.left, box.width, viewport.width),
		y: pixel(client.y - box.top, box.height, viewport.height),
	};
}

type TouchOptions = {
	stage: RefObject<HTMLDivElement | null>;
	surface: RefObject<HTMLDivElement | null>;
	viewport: Viewport;
	/** Annotating or inspecting: one finger draws or picks, as the mouse does. */
	picking: boolean;
	press: Press;
	action: (command: Command) => void;
};

/**
 * Fingers on the streamed page: tap to click, drag to scroll, hold then drag to press the mouse button, pinch to zoom.
 * Zooming magnifies the stream in this pane only: the page doesn't change.
 */
export function useTouch({ stage, surface, viewport, picking, press, action }: TouchOptions) {
	// Kept with the page size it was made for: another size is another layout, where it would point somewhere arbitrary.
	const [zoomed, setZoomed] = useState({ view: unzoomed, viewport });
	const latest = useRef(zoomed);
	const fingers = useRef(new Map<number, Point>());
	const gesture = useRef<Gesture>({ kind: "none" });
	const fling = useRef(0);

	const viewIn = ({ view, viewport: { width, height } }: typeof zoomed) =>
		width === viewport.width && height === viewport.height ? view : unzoomed;

	function show(next: View) {
		const { offsetWidth: width, offsetHeight: height } = surface.current!;
		const { clientWidth, clientHeight } = stage.current!;
		const view = clampView(next, { width, height }, { width: clientWidth, height: clientHeight });
		latest.current = { view, viewport };
		setZoomed(latest.current);
		return view;
	}

	const reset = useCallback(() => {
		cancelAnimationFrame(fling.current);
		if (gesture.current.kind === "tap") clearTimeout(gesture.current.timer);
		gesture.current = { kind: "none" };
		fingers.current.clear();
	}, []);

	const interrupt = useEffectEvent((event: globalThis.PointerEvent) => {
		// Stop coasting anywhere. Release a held mouse before a toolbar action like Resume or Switch tab.
		cancelAnimationFrame(fling.current);
		if (!stage.current?.contains(event.target as Node)) {
			if (gesture.current.kind === "press") press("cancel", fingers.current.values().next().value!);
			reset();
		}
	});
	useLayoutEffect(() => {
		window.addEventListener("pointerdown", interrupt, true);
		return () => {
			window.removeEventListener("pointerdown", interrupt, true);
			reset();
		};
	}, [reset]);

	// Move a magnified page first; what is left past its edge scrolls the remote page.
	function drag(at: Point, delta: Point) {
		const before = viewIn(latest.current);
		const wanted = { ...before, x: before.x + delta.x, y: before.y + delta.y };
		const after = before.zoom > 1 ? show(wanted) : before;
		const box = surface.current!.getBoundingClientRect();
		const dx = ((wanted.x - after.x) * viewport.width) / box.width;
		const dy = ((wanted.y - after.y) * viewport.height) / box.height;
		if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) action({ action: "scroll", ...at, dx: -dx, dy: -dy });
	}

	function coast(at: Point, velocity: Point) {
		let previous = performance.now();
		let { x, y } = velocity;
		function step(now: number) {
			const elapsed = Math.max(0, now - previous);
			previous = now;
			drag(at, { x: x * elapsed, y: y * elapsed });
			const fade = Math.exp(-elapsed / flingFadeMs);
			x *= fade;
			y *= fade;
			if (Math.hypot(x, y) > 0.03) fling.current = requestAnimationFrame(step);
		}
		fling.current = requestAnimationFrame(step);
	}

	function scrollFrom(start: Point, last: Point, time: number): Scroll {
		const at = pagePoint(start, surface.current!, viewport);
		return { kind: "scroll", at, last, time, velocity: { x: 0, y: 0 } };
	}

	function pinch(): Pinch {
		const [a, b] = [...fingers.current.values()];
		return {
			kind: "pinch",
			middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
			distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
		};
	}

	function down(event: PointerEvent<HTMLDivElement>) {
		// Leave comment pins, menu items and the Save image form to their own handlers.
		if (event.pointerType !== "touch") return;
		const inside = surface.current!.contains(event.target as Node);
		if (!inside && event.target !== event.currentTarget) return;
		const client = { x: event.clientX, y: event.clientY };
		event.currentTarget.setPointerCapture?.(event.pointerId);
		fingers.current.set(event.pointerId, client);
		const now = gesture.current;
		if (fingers.current.size === 1) {
			if (!inside) gesture.current = { kind: "none" };
			else if (picking) {
				press("down", client);
				gesture.current = { kind: "press" };
			} else {
				const timer = setTimeout(() => {
					press("down", client);
					gesture.current = { kind: "press" };
				}, holdMs);
				gesture.current = { kind: "tap", start: client, timer };
			}
		} else if (fingers.current.size === 2) {
			if (now.kind === "tap") clearTimeout(now.timer);
			if (now.kind === "press") press("cancel", fingers.current.values().next().value!);
			gesture.current = pinch();
		}
	}

	function move(event: PointerEvent<HTMLDivElement>) {
		if (!fingers.current.has(event.pointerId)) return;
		const client = { x: event.clientX, y: event.clientY };
		fingers.current.set(event.pointerId, client);
		const now = gesture.current;
		switch (now.kind) {
			case "none":
				return;
			case "tap":
				if (Math.hypot(client.x - now.start.x, client.y - now.start.y) < slop) return;
				clearTimeout(now.timer);
				gesture.current = scrollFrom(now.start, client, event.timeStamp);
				return;
			case "press":
				press("move", client);
				return;
			case "scroll": {
				const delta = { x: client.x - now.last.x, y: client.y - now.last.y };
				const elapsed = Math.max(1, event.timeStamp - now.time);
				const velocity = {
					x: 0.6 * (delta.x / elapsed) + 0.4 * now.velocity.x,
					y: 0.6 * (delta.y / elapsed) + 0.4 * now.velocity.y,
				};
				gesture.current = { ...now, last: client, time: event.timeStamp, velocity };
				drag(now.at, delta);
				return;
			}
			case "pinch": {
				const next = pinch();
				const box = stage.current!.getBoundingClientRect();
				const centre = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
				const from = { x: now.middle.x - centre.x, y: now.middle.y - centre.y };
				const to = { x: next.middle.x - centre.x, y: next.middle.y - centre.y };
				show(pinchView(viewIn(latest.current), from, to, next.distance / now.distance));
				gesture.current = next;
			}
		}
	}

	function lift(event: PointerEvent<HTMLDivElement>, cancelled: boolean) {
		if (!fingers.current.delete(event.pointerId)) return;
		const now = gesture.current;
		const client = { x: event.clientX, y: event.clientY };
		if (now.kind === "pinch" && fingers.current.size > 0) {
			// The finger left behind keeps moving the page; with a tool active it must not start drawing.
			const [rest] = fingers.current.values();
			if (fingers.current.size > 1) gesture.current = pinch();
			else gesture.current = picking ? { kind: "none" } : scrollFrom(rest, rest, event.timeStamp);
			return;
		}
		if (fingers.current.size > 0) return;
		gesture.current = { kind: "none" };
		if (now.kind === "tap") {
			clearTimeout(now.timer);
			if (cancelled) return;
			press("down", now.start);
			press("up", now.start);
		} else if (now.kind === "press") press(cancelled ? "cancel" : "up", client);
		else if (now.kind === "scroll" && !cancelled) {
			const { x, y } = now.velocity;
			// A finger that rested before it lifted means stop.
			if (event.timeStamp - now.time < 60 && Math.hypot(x, y) > flingSpeed) coast(now.at, now.velocity);
		}
	}

	return {
		view: viewIn(zoomed),
		reset,
		handlers: {
			onPointerDown: down,
			onPointerMove: move,
			onPointerUp: (event: PointerEvent<HTMLDivElement>) => lift(event, false),
			onPointerCancel: (event: PointerEvent<HTMLDivElement>) => lift(event, true),
		},
	};
}
