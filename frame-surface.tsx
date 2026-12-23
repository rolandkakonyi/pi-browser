import { useLayoutEffect, useRef, useState } from "react";

type Frame = Uint8Array<ArrayBuffer>;

function jpeg(frame: Frame) {
	return new Blob([frame], { type: "image/jpeg" });
}

function ImageSurface({ frame }: { frame: Frame }) {
	const image = useRef<HTMLImageElement>(null);
	useLayoutEffect(() => {
		const src = URL.createObjectURL(jpeg(frame));
		image.current!.src = src;
		return () => URL.revokeObjectURL(src);
	}, [frame]);
	return <img ref={image} alt="Browser page" draggable={false} />;
}

export function FrameSurface({ frame }: { frame: Frame }) {
	const [fallback, setFallback] = useState(() => typeof createImageBitmap !== "function");
	const canvas = useRef<HTMLCanvasElement>(null);
	const submit = useRef<((frame: Frame) => void) | undefined>(undefined);
	useLayoutEffect(() => {
		if (fallback) return;
		const surface = canvas.current!;
		const context = surface.getContext("2d", { alpha: false });
		if (!context) {
			setFallback(true);
			return;
		}
		let closed = false;
		let busy = false;
		let pending: Frame | undefined;
		// Always present a completed decode, even under sustained load. Only
		// the newest waiting JPEG needs to be decoded next.
		const draw = async () => {
			while (pending) {
				const blob = jpeg(pending);
				pending = undefined;
				const bitmap = await createImageBitmap(blob);
				try {
					if (closed) return;
					if (surface.width !== bitmap.width) surface.width = bitmap.width;
					if (surface.height !== bitmap.height) surface.height = bitmap.height;
					context.drawImage(bitmap, 0, 0);
				} finally {
					bitmap.close();
				}
			}
			busy = false;
		};
		const lost = () => {
			if (!closed) setFallback(true);
		};
		surface.addEventListener("contextlost", lost);
		submit.current = (frame) => {
			pending = frame;
			if (busy) return;
			busy = true;
			void draw().catch(lost);
		};
		return () => {
			closed = true;
			pending = undefined;
			submit.current = undefined;
			surface.removeEventListener("contextlost", lost);
			surface.width = 0;
		};
	}, [fallback]);
	useLayoutEffect(() => submit.current?.(frame), [frame]);
	return fallback ? <ImageSurface frame={frame} /> : <canvas ref={canvas} role="img" aria-label="Browser page" />;
}
