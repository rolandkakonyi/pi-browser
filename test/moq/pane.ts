import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { createServer } from "node:http";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { TEST_MODEL_PROVIDER, testServer } from "@earendil-works/pi-roam/v1/testing";
import { chromium } from "playwright";
import { localServer } from "../plugin-root.ts";
import { actionFixture } from "../popup/action.ts";
import { openSession, session } from "../session.ts";

it("streams a real private pane via MoQ and switches back to JPEG", { timeout: 60000 }, async (t) => {
	const addr = "127.0.0.1";
	const socket = createSocket("udp4");
	socket.bind(0, addr);
	await once(socket, "listening");
	process.env.PI_BROWSER_MOQ_PORT = String(socket.address().port);
	process.env.PI_BROWSER_MOQ_ADDRESS = addr;
	assert.ok(process.env.PI_BROWSER_MOQ_RELAY, "Set PI_BROWSER_MOQ_RELAY to the absolute moq-relay path");
	socket.close();
	await once(socket, "close");
	await using site = createServer((_req, res) => {
		res.writeHead(200, { "content-type": "text/html" });
		res.end(
			`<!doctype html><title>Loopback</title><body style="background:#008f00;margin:0;height:100vh" onclick="if(window.count===1)this.style.background='#990000'" onkeydown="this.style.background='#000099'" onmouseup="document.title='Released '+(window.count=(window.count||0)+1)">`,
		);
	});
	site.listen(0, addr);
	await once(site, "listening");
	const where = site.address();
	assert.ok(where && typeof where !== "string");
	const url = `http://127.0.0.1:${where.port}/`;
	const { root, fixture } = await actionFixture(t);
	process.env.PI_BROWSER_ACTION = fixture;
	const server = await testServer({ ...localServer, plugins: [root, TEST_MODEL_PROVIDER] }, context);
	t.after(() => server.close(context));
	assert.deepEqual(server.errors, []);
	await using browser = await chromium.launch({ channel: "chromium", chromiumSandbox: true });
	const { token, path } = await session(server, url, ["~side", "rolandkakonyi.browser.pane"]);
	const page = await openSession(server, browser, token, path, 2);
	const bar = page.getByRole("textbox", { name: "Address" });
	await bar.fill(url);
	await bar.press("Enter");
	await page.getByRole("button", { name: "Loopback", exact: true }).waitFor();
	const start = page.getByRole("button", { name: "Video", exact: true });
	const action = page.getByRole("button", { name: "Action", exact: true });
	await action.waitFor();
	await start.click();
	const canvas = page.getByTitle("Browser video");
	const waitColor = async (channel: number) => {
		const pixels = canvas.contentFrame().locator("canvas");
		await pixels.evaluate(async (node: HTMLCanvasElement, c) => {
			const start = performance.now();
			while (performance.now() - start < 6000) {
				if ((node.getContext("2d")?.getImageData(20, 20, 1, 1).data[c] ?? 0) > 100) return;
				await new Promise(requestAnimationFrame);
			}
			throw new Error("Missing video pixels");
		}, channel);
	};
	await waitColor(1);
	assert.equal(await action.count(), 0);
	const rect = await canvas.boundingBox();
	assert.ok(rect);
	await page.mouse.click(rect.x + 50, rect.y + 50);
	await waitColor(0);
	await page.keyboard.press("x");
	await waitColor(2);
	await page.getByRole("button", { name: "Resume", exact: true }).waitFor();
	await page.getByRole("button", { name: "Video on", exact: true }).click();
	await canvas.waitFor({ state: "detached" });
	await page.getByRole("img", { name: "Browser page" }).waitFor();
	await action.click();
	await page.getByRole("button", { name: "Pause Pi and open action" }).click();
	const popup = page.getByAltText("Popup probe", { exact: true });
	await popup.waitFor();
	assert.equal(await start.count(), 0);
	await page.keyboard.press("Escape");
	await popup.waitFor({ state: "detached" });
	await start.click();
	await waitColor(2);
	await canvas.waitFor({ state: "visible" });
	await page.mouse.move(rect.x + 50, rect.y + 50);
	await page.mouse.down();
	await page.mouse.move(rect.x + 62, rect.y + 57);
	await canvas
		.contentFrame()
		.locator("canvas")
		.evaluate((node) => node.dispatchEvent(new Event("contextlost")));
	await canvas.waitFor({ state: "detached" });
	await page.getByRole("img", { name: "Browser page" }).waitFor();
	assert.ok(
		await page
			.getByRole("application", { name: "Interactive browser" })
			.evaluate((el) => el === document.activeElement),
	);
	await page.mouse.up();
	await page.getByRole("button", { name: "Released 2", exact: true }).waitFor();
	await start.click();
	await waitColor(2);
	await page.getByRole("button", { name: "New tab", exact: true }).click();
	await canvas.waitFor({ state: "detached" });
	await page.getByRole("img", { name: "Browser page" }).waitFor();
	assert.deepEqual(server.errors, []);
	assert.deepEqual(server.pageErrors, []);
});
