import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { chromium } from "playwright";

const preview = process.argv.includes("--preview");
const mainOnly = process.argv.includes("--main-only");
const sample = process.argv.find((arg) => arg.startsWith("--save="))?.slice("--save=".length);
const fixture = await readFile(join(import.meta.dirname, "page.html"));
await using site = createServer((_req, res) => {
	res.writeHead(200, { "content-type": "text/html" }).end(fixture);
});
site.listen(0, "127.0.0.1");
await once(site, "listening");
const address = site.address();
assert(address && typeof address !== "string");
const url = `http://127.0.0.1:${address.port}/`;

// Only the receiving page uses Playwright. The captured process has no debugging connection.
await using receiver = await chromium.launch({
	channel: "chromium",
	headless: !preview,
	args: preview ? ["--window-position=990,100"] : [],
});
const page = await receiver.newPage({ viewport: { width: 480, height: 380 } });
await page.setContent(`<!doctype html>
<title>Window stream · read only</title>
<style>
body { margin: 0; background: #17191c; color: white; font: 14px system-ui; }
header { display: flex; justify-content: space-between; padding: 10px 14px; }
canvas { display: block; width: 100%; }
</style>
<header><strong>Window stream</strong><span>Read only</span></header>
<canvas width="900" height="640"></canvas>`);
const capture = spawn(
	"xcrun",
	[
		"swift",
		join(import.meta.dirname, "capture.swift"),
		chromium.executablePath(),
		url,
		...(mainOnly ? ["--main-only"] : []),
	],
	{
		stdio: ["ignore", "pipe", "inherit"],
	},
);
const exit = once(capture, "close");
let buffer: Buffer = Buffer.alloc(0);
let frames = 0;
let visible = false;
let opened = 0;
let closed = 0;
let leaks = 0;
let pageFrames = 0;
let popupFrame: Buffer | undefined;
for await (const chunk of capture.stdout) {
	buffer = Buffer.concat([buffer, chunk]);
	while (buffer.length >= 4) {
		const size = buffer.readUInt32BE();
		if (buffer.length < 4 + size) break;
		const jpeg = buffer.subarray(4, 4 + size);
		buffer = buffer.subarray(4 + size);
		const colors = await page.evaluate(async (data) => {
			const image = new Image();
			image.src = `data:image/jpeg;base64,${data}`;
			await image.decode();
			const canvas = document.querySelector("canvas")!;
			if (canvas.width !== image.naturalWidth || canvas.height !== image.naturalHeight)
				throw new Error("Unexpected fixture frame dimensions");
			const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
			ctx.drawImage(image, 0, 0);
			const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
			let popup = 0;
			let background = 0;
			let magenta = 0;
			for (let i = 0; i < pixels.length; i += 4) {
				const r = pixels[i],
					g = pixels[i + 1],
					b = pixels[i + 2];
				if (r > 220 && g > 70 && g < 130 && b < 55) popup++;
				if (r < 35 && g > 85 && g < 135 && b > 90 && b < 150) background++;
				if (r > 205 && g < 75 && b > 205) magenta++;
			}
			// The magenta panel covers x=30..210, y=220..320 in this fixed window.
			const [r, g, b] = ctx.getImageData(80, 270, 1, 1).data;
			const behindCover = r < 35 && g > 85 && g < 135 && b > 90 && b < 150;
			return { popup, background, magenta, behindCover };
		}, jpeg.toString("base64"));
		if (colors.magenta > 100) leaks++;
		if (colors.background > 100000 && colors.behindCover) pageFrames++;
		const show = colors.popup > 10000;
		if (visible !== show) {
			if (show) opened++;
			else closed++;
			visible = show;
			if (show) popupFrame ??= jpeg;
		}
		frames++;
	}
}
const [code] = await exit;
console.log({ mainOnly, frames, pageFrames, opened, closed, leaks });
assert.equal(code, 0);
assert.equal(buffer.length, 0);
assert.equal(leaks, 0);
assert.ok(pageFrames > 30 && pageFrames >= frames * 0.95, "Expected the fixture page behind the cover");
assert.equal(opened, mainOnly ? 0 : 3);
assert.equal(closed, opened);
if (sample && popupFrame) await writeFile(sample, popupFrame, { flag: "wx", mode: 0o600 });
