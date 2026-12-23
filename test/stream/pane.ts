import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { hostname } from "node:os";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { TEST_MODEL_PROVIDER, testServer } from "@earendil-works/pi-roam/v1/testing";
import { chromium } from "playwright";
import { localServer, pluginRoot } from "../plugin-root.ts";
import { openSession, session } from "../session.ts";

type Surface = HTMLCanvasElement | HTMLImageElement;

// Draw one-device-pixel stripes beside the marker. Merely upscaling a 1×
// JPEG cannot preserve the alternating pixels at 2×.
const controls = `<title>Stream fixture</title><script>
const stripes = document.createElement('canvas');
stripes.width = 32 * devicePixelRatio;
stripes.height = 32;
stripes.style = 'position:fixed;left:224px;top:0;width:32px;height:32px;z-index:2;background:white';
document.body.append(stripes);
const ink = stripes.getContext('2d');
for (let i = 0; i < stripes.width; i += 2) ink.fillRect(i, 0, 1, 32);
window.onclick = ({clientX:x,clientY:y}) => {
  fetch('/point?' + new URLSearchParams({x,y,dpr:devicePixelRatio}));
  startMotion();
};
addEventListener('keydown', e => {
  if (e.key === 'Enter') {
    e.stopImmediatePropagation();
    fetch('/done', {method:'POST', body:JSON.stringify(stopMotion())});
  }
}, true);
</script>`;

it("measures sampled frames and key-to-pixel latency through the Pi pane", { timeout: 60_000 }, async (t) => {
	const scale = process.env.PI_BROWSER_DEVICE_SCALE === "2" ? 2 : 1;
	const fixture = await readFile(new URL("fixture.html", import.meta.url), "utf8");
	const clicked = Promise.withResolvers<URLSearchParams>();
	const finished = Promise.withResolvers<ReturnType<Window["stopMotion"]>>();
	const site = createServer(async (req, res) => {
		const url = new URL(req.url!, "http://127.0.0.1");
		if (url.pathname === "/point") clicked.resolve(url.searchParams);
		if (url.pathname === "/done") {
			let data = "";
			for await (const chunk of req) data += chunk;
			finished.resolve(JSON.parse(data));
		}
		res.writeHead(200, { "Content-Type": "text/html" }).end(url.pathname === "/" ? fixture + controls : "");
	});
	site.listen(0, "127.0.0.1");
	await once(site, "listening");
	t.after(() => site[Symbol.asyncDispose]());
	const address = site.address();
	assert(address && typeof address !== "string");
	const url = `http://127.0.0.1:${address.port}/`;
	const server = await testServer({ ...localServer, plugins: [await pluginRoot(t), TEST_MODEL_PROVIDER] }, context);
	t.after(() => server.close(context));
	await using browser = await chromium.launch({ channel: "chromium", chromiumSandbox: true });
	const { token, path } = await session(server, url, ["~side", "rolandkakonyi.browser.pane"]);
	const page = await openSession(server, browser, token, path, 2);
	const bar = page.getByRole("textbox", { name: "Address" });
	await bar.fill(url);
	await bar.press("Enter");
	await page.getByRole("button", { name: "Stream fixture", exact: true }).waitFor();
	const responsive = page.getByRole("button", { name: "Responsive mode" });
	await responsive.click();
	// Opening the controls also changes the stage height. Leave fit mode and
	// wait for its pending measurements before setting the trial dimensions.
	await page.getByRole("button", { name: "Desktop", exact: true }).click();
	await page.getByRole("button", { name: "Fit pane", pressed: false }).waitFor();
	await page.getByLabel("Width", { exact: true }).evaluate((input: HTMLInputElement) => {
		const form = input.form!;
		input.value = "800";
		form.querySelector<HTMLInputElement>('[name="height"]')!.value = "600";
		form.requestSubmit();
	});
	await page
		.getByText("800 × 600", { exact: true })
		.waitFor()
		.catch(async (cause) => {
			throw new Error(`Unexpected size ${await responsive.textContent()}`, { cause });
		});
	await responsive.click();
	const image = page.getByRole("img", { name: "Browser page" });
	await page.waitForFunction((dpr) => {
		const img = document.querySelector<Surface>('canvas[aria-label="Browser page"], img[alt="Browser page"]');
		if (img instanceof HTMLCanvasElement) return img.width === 800 * dpr && img.height === 600 * dpr;
		return img?.complete && img.naturalWidth === 800 * dpr && img.naturalHeight === 600 * dpr;
	}, scale);
	const stripeContrast = await image.evaluate((img: Surface, dpr) => {
		const ctx = document.createElement("canvas").getContext("2d")!;
		ctx.drawImage(img, 224 * dpr, 16 * dpr, 32, 1, 0, 0, 32, 1);
		const { data } = ctx.getImageData(0, 0, 32, 1);
		let contrast = 0;
		for (let i = 0; i < 32; i += 2) contrast += data[4 * i + 4] - data[4 * i];
		return contrast / 16;
	}, scale);
	assert.ok(stripeContrast > 200, `Device pixel contrast ${stripeContrast}`);
	const screen = page.getByRole("application", { name: "Interactive browser" });
	const box = (await screen.boundingBox())!;
	await screen.click({ position: { x: box.width * 0.75, y: box.height * 0.25 } });
	const point = await clicked.promise;
	assert.ok(Math.abs(Number(point.get("x")) - 600) <= 2 && Math.abs(Number(point.get("y")) - 150) <= 2);
	assert.equal(point.get("dpr"), String(scale));
	await page.getByRole("button", { name: "Resume", exact: true }).waitFor();
	await page.exposeFunction("press", () => page.keyboard.press("x"));
	const stats = await image.evaluate(async (img: Surface, dpr) => {
		const g = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
		const sent: number[] = [],
			latency: number[] = [];
		let changes = 0,
			decoding = 0,
			previous = -1;
		const start = performance.now();
		while (true) {
			await new Promise(requestAnimationFrame);
			const time = performance.now();
			if (time - start > 10000) throw new Error("Missing key pixels");
			if (sent.length < 9 && sent.length === latency.length && time - start >= 250 + sent.length * 310) {
				sent.push(time);
				void window.press();
			}
			if (!img.isConnected) throw new Error("Pane disconnected");
			// Chromium may temporarily report zero dimensions while switching blob URLs.
			if (img instanceof HTMLImageElement && !img.complete && !img.naturalWidth) {
				decoding++;
				continue;
			}
			const width = img instanceof HTMLImageElement ? img.naturalWidth : img.width;
			const height = img instanceof HTMLImageElement ? img.naturalHeight : img.height;
			if (width !== 800 * dpr || height !== 600 * dpr) throw new Error("Unexpected dimensions");
			g.drawImage(img, 0, 16 * dpr, 192 * dpr, 1, 0, 0, 192, 1);
			const { data } = g.getImageData(0, 0, 192, 1);
			let marker = 0;
			for (let i = 0; i < 12; i++) if (data[(i * 16 + 8) * 4] > 128) marker += 1 << i;
			if (previous !== -1 && previous !== (marker & 255)) changes++;
			previous = marker & 255;
			const now = performance.now(),
				elapsed = now - start,
				keys = marker >> 8;
			if (keys > sent.length || keys > latency.length + 1) throw new Error(`Unexpected key count ${keys}`);
			if (keys > latency.length) latency.push(now - sent[keys - 1]);
			if (elapsed >= 3200 && latency.length === 9)
				return { renderer: img.localName, fps: (changes * 1000) / elapsed, elapsed, changes, decoding, latency };
		}
	}, scale);
	await page.keyboard.press("Enter");
	const { frames, ...result } = await finished.promise;
	assert.equal(result.keys, "xxxxxxxxx");
	assert.equal(result.width, 800);
	assert.equal(result.height, 600);
	assert.ok(stats.changes > 0);
	assert.deepEqual(server.errors, []);
	assert.deepEqual(server.pageErrors, []);
	console.log(
		"PANE",
		JSON.stringify({
			attempt_id: randomUUID(),
			host: hostname(),
			context: `${process.version} ${process.arch}, Chromium ${browser.version()}, Pi loopback, JPEG 88, 800×600, source DPR ${scale}, viewer DPR 2`,
			output_hash: createHash("sha256").update(JSON.stringify(result)).digest("hex"),
			...stats,
			keyMs: stats.latency.toSorted((a, b) => a - b)[4],
			frames,
			stripeContrast,
			click: Object.fromEntries(point),
		}),
	);
});
