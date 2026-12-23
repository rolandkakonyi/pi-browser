import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, SIGN_IN_STORAGE } from "@earendil-works/pi-roam/v1";
import { CodingApp, Project } from "@earendil-works/pi-roam/v1/coding";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	ids,
	owner,
	TEST_MODEL_PROVIDER,
	type TestServer,
	targetPath,
	testModelProvider,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { chromium, type Page } from "playwright";
import { localServer, pluginRoot } from "./plugin-root.ts";

// Only the model is scripted. Its calls go through code mode, the session worker and the plugin's server facet.
async function session(server: TestServer, url: string) {
	const user = await owner(server, context);
	const by = { kind: "person", person: user.person } as const;
	const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	const evaluate = callAnswer("codemode", {
		code: `return await tools.rolandkakonyi__browser__tools__evaluate({script:"fetch('/probe').then(r => r.ok)"})`,
	});
	const provider = await testModelProvider(
		server,
		{
			workspace: pi,
			by: user,
			script: [
				callAnswer("codemode", {
					code: `return await tools.rolandkakonyi__browser__tools__navigate({url:${JSON.stringify(url)}})`,
				}),
				"Navigation complete",
				evaluate,
				"First attempt complete",
				evaluate,
				"Second attempt complete",
				"Feedback received",
			],
		},
		context,
	);
	return server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const { workspace: project } = await makeWorkspace(
			things,
			Project,
			{ workspace: pi, name: "Test project", input: { folder: server.home, private: true }, by },
			ctx,
		);
		const { workspace } = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace: project,
				name: "Test session",
				input: { shared: false, model: { provider, model: ids.model("faux-1"), thinking: "off" } },
				by,
			},
			ctx,
		);
		const { token } = await (await ctx.get(SignIns, {})).issue(
			{
				person: user.person,
				name: user.name,
				provider: "test",
				subject: user.person,
				label: "browser test",
				kind: "browser",
			},
			ctx,
		);
		return {
			token,
			path: targetPath([pi, project, workspace], { kind: "workspace", workspace }, { kind: "app", app: CodingApp }),
		};
	}, context);
}

async function ask(page: Page, message: string, reply: string) {
	await page.getByRole("textbox", { name: "Message", exact: true }).fill(message);
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await page.getByText(reply, { exact: true }).waitFor();
}

async function waitForFit(page: Page) {
	await page.waitForFunction(() => {
		const image = document.querySelector<HTMLImageElement>('img[alt="Browser page"]');
		const stage = image?.parentElement?.parentElement?.parentElement;
		return (
			stage &&
			image &&
			stage.clientWidth > 0 &&
			image.naturalWidth === stage.clientWidth &&
			image.naturalHeight === stage.clientHeight
		);
	});
}

it("opens an agent-controlled browser beside chat, suspends control and stages page feedback", async (t) => {
	let probes = 0;
	const site = createServer((request, response) => {
		if (request.url === "/probe") {
			probes++;
			response.end("ok");
			return;
		}
		response.setHeader("Content-Type", "text/html");
		response.end(
			`<!doctype html><title>Fixture</title><a id="hero" style="position:fixed;inset:0;background:#0ae" href="/review">Review this</a>
			<img alt="Sample" style="position:fixed;left:4px;top:4px;width:40px;height:40px" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'/%3E">`,
		);
	});
	site.listen(0, "127.0.0.1");
	await once(site, "listening");
	t.after(() => site[Symbol.asyncDispose]());
	const address = site.address();
	assert(address && typeof address !== "string");
	const url = `http://127.0.0.1:${address.port}`;
	const server = await testServer(
		{ ...localServer, plugins: [await pluginRoot(t), TEST_MODEL_PROVIDER], idleMs: 60_000 },
		context,
	);
	try {
		const origin = `http://127.0.0.1:${server.port}`;
		await using browser = await chromium.launch({ channel: "chromium" });
		const { token, path } = await session(server, url);
		const page = await browser.newPage({
			viewport: { width: 1600, height: 1000 },
			storageState: {
				cookies: [],
				origins: [{ origin, localStorage: [{ name: SIGN_IN_STORAGE, value: token }] }],
			},
		});
		page.setDefaultTimeout(15_000);
		await page.goto(origin + path);

		await ask(page, "Open the fixture", "Navigation complete");
		await page.getByRole("tab", { name: "Browser" }).waitFor();
		const screen = page.getByRole("application", { name: "Interactive browser" });
		await waitForFit(page);
		const before = await screen.boundingBox();
		await page.setViewportSize({ width: 1330, height: 800 });
		await waitForFit(page);
		const after = await screen.boundingBox();
		assert.notEqual(before?.height, after?.height);
		await screen.hover();
		await page.getByText(`${url}/review`, { exact: true }).waitFor();
		await page.getByRole("button", { name: "Take over" }).waitFor();
		// Use a stand-in so CI never modifies the system clipboard.
		await page.evaluate(() => {
			Object.defineProperty(navigator, "clipboard", {
				value: {
					writeText: async (text: string) => {
						document.body.dataset.copied = text;
					},
					write: async ([item]: ClipboardItem[]) => {
						document.body.dataset.copied = await (await item.getType("text/plain")).text();
					},
				},
			});
		});
		await screen.click({ button: "right" });
		await page.getByRole("menuitem", { name: "Copy link address" }).click();
		await page.waitForFunction((link) => document.body.dataset.copied === link, `${url}/review`);
		await screen.click({ button: "right", position: { x: 20, y: 20 } });
		await page.getByRole("menuitem", { name: "Save image as" }).click();
		const imagePath = page.getByRole("textbox", { name: "Image path" });
		await imagePath.fill("fixture.png");
		await page.getByRole("button", { name: "Save image", exact: true }).click();
		await imagePath.waitFor({ state: "hidden" });
		assert.match(await readFile(join(server.home, "fixture.png"), "base64"), /^iVBORw0KGgo/);
		await screen.press("Control+f");
		const search = page.getByRole("textbox", { name: "Find in page" });
		await search.fill("Review this");
		await search.press("Enter");
		await search.press("Escape");
		await search.waitFor({ state: "hidden" });
		await screen.press("Control+c");
		await page.waitForFunction(() => document.body.dataset.copied === "Review this");
		await waitForFit(page);
		await screen.click({ button: "middle" });
		await page.locator(`input[aria-label="Address"][value="${url}/review"]`).waitFor();
		await page.getByRole("button", { name: "Close Fixture" }).nth(1).click();
		await page.locator(`input[aria-label="Address"][value="${url}/"]`).waitFor();
		await screen.click();
		await page.locator(`input[aria-label="Address"][value="${url}/review"]`).waitFor();

		// Run the same script before and after Resume; the fixture records the real side effect.
		const resume = page.getByRole("button", { name: "Resume" });
		await resume.waitFor();
		await ask(page, "Evaluate while paused", "First attempt complete");
		assert.equal(probes, 0);
		await resume.click();
		await resume.waitFor({ state: "hidden" });
		await ask(page, "Evaluate after resume", "Second attempt complete");
		assert.equal(probes, 1);

		await page.getByRole("button", { name: "Developer tools" }).click();
		await page.getByRole("button", { name: "Network", exact: true }).click();
		await page
			.locator("pre")
			.filter({ hasText: `${url}/probe` })
			.waitFor();
		await page.getByRole("button", { name: "Developer tools" }).click();
		const responsive = page.getByRole("button", { name: "Responsive mode" });
		await responsive.click();
		await page.getByRole("button", { name: "Mobile", exact: true }).click();
		await page.getByText("390 × 844", { exact: true }).waitFor();
		await responsive.click();
		await page.waitForFunction(
			() => document.querySelector<HTMLImageElement>('img[alt="Browser page"]')?.naturalWidth === 390,
		);
		await page.getByRole("button", { name: "Annotate" }).click();
		await screen.click();
		const comment = "Improve the hero contrast";
		await page.getByRole("textbox", { name: "Comment", exact: true }).fill(comment);
		await page.getByRole("button", { name: "Save comment" }).click();
		const transcript = page.getByRole("region", { name: "Conversation" });
		assert.equal(await transcript.getByText(comment).count(), 0);
		await page.getByRole("button", { name: "Send to Pi" }).click();
		await transcript.getByText("Feedback received", { exact: true }).waitFor();
		const sent = transcript.getByRole("article", { name: "You" }).filter({ hasText: comment });
		assert.match(await sent.innerText(), /#hero/);
		assert.match(await sent.innerText(), /"width":390,"height":844/);
		await sent.getByRole("button", { name: /browser-1\.jpg/ }).waitFor();
		await responsive.click();
		await page.getByRole("button", { name: "Fit pane" }).click();
		await responsive.click();
		await waitForFit(page);
		assert.deepEqual(server.errors, []);
		assert.deepEqual(server.pageErrors, []);
	} finally {
		await server.close(context);
	}
});

it("on a phone, a swipe scrolls the page, a tap clicks and a pinch zooms, without selecting text", async (t) => {
	const reports: { y: number; selected: string; clicks: number }[] = [];
	const site = createServer((request, response) => {
		const { searchParams, pathname } = new URL(request.url!, "http://site");
		if (pathname === "/report") {
			reports.push(JSON.parse(searchParams.get("state")!));
			response.end();
			return;
		}
		response.setHeader("Content-Type", "text/html");
		response.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>Fixture</title>
<body style="margin:0;font:20px sans-serif">${"<p>Some text to read on a long page.</p>".repeat(200)}
<script>
let clicks = 0;
const report = () => fetch("/report?state=" + encodeURIComponent(JSON.stringify({ y: scrollY, selected: String(getSelection()), clicks })));
addEventListener("scroll", report);
addEventListener("click", () => { clicks++; report(); });
document.addEventListener("selectionchange", report);
</script>`);
	});
	site.listen(0, "127.0.0.1");
	await once(site, "listening");
	t.after(() => site[Symbol.asyncDispose]());
	const address = site.address();
	assert(address && typeof address !== "string");
	const url = `http://127.0.0.1:${address.port}`;
	const server = await testServer(
		{ ...localServer, plugins: [await pluginRoot(t), TEST_MODEL_PROVIDER], idleMs: 60_000 },
		context,
	);
	try {
		const origin = `http://127.0.0.1:${server.port}`;
		await using browser = await chromium.launch({ channel: "chromium" });
		const { token, path } = await session(server, url);
		const page = await browser.newPage({
			viewport: { width: 412, height: 915 },
			hasTouch: true,
			isMobile: true,
			deviceScaleFactor: 2,
			storageState: {
				cookies: [],
				origins: [{ origin, localStorage: [{ name: SIGN_IN_STORAGE, value: token }] }],
			},
		});
		page.setDefaultTimeout(15_000);
		await page.goto(origin + path);
		await ask(page, "Open the fixture", "Navigation complete");
		await page.getByRole("tab", { name: "Browser" }).tap();
		const screen = page.getByRole("application", { name: "Interactive browser" });
		await waitForFit(page);
		const box = (await screen.boundingBox())!;
		const x = box.x + box.width / 2;
		const y = box.y + box.height / 2;
		const touches = await page.context().newCDPSession(page);
		const touch = (type: "touchStart" | "touchMove" | "touchEnd", ...points: [number, number][]) =>
			touches.send("Input.dispatchTouchEvent", {
				type,
				touchPoints: points.map(([x, y], id) => ({ x, y, id })),
			});
		const until = async (what: string, done: () => boolean | Promise<boolean>) => {
			for (let tries = 0; !(await done()); tries++) {
				assert.ok(tries < 100, `${what}: ${JSON.stringify(reports.at(-1))}`);
				await page.waitForTimeout(50);
			}
		};

		await touch("touchStart", [x, y + 150]);
		for (let moved = 15; moved <= 300; moved += 15) {
			await touch("touchMove", [x, y + 150 - moved]);
			await page.waitForTimeout(8);
		}
		await touch("touchEnd");
		await until("scrolled", () => (reports.at(-1)?.y ?? 0) > 250);
		assert.ok(reports.every(({ selected, clicks }) => selected === "" && clicks === 0));

		await page.getByRole("button", { name: "Resume" }).waitFor();
		await touch("touchStart", [x, y]);
		await touch("touchEnd");
		await until("clicked", () => reports.at(-1)?.clicks === 1);

		const width = async () => (await screen.boundingBox())!.width;
		const scrolled = reports.at(-1)!.y;
		await touch("touchStart", [x - 40, y], [x + 40, y]);
		for (let spread = 50; spread <= 120; spread += 10) await touch("touchMove", [x - spread, y], [x + spread, y]);
		await touch("touchEnd");
		await until("zoomed", async () => (await width()) > box.width * 2.5);
		assert.equal(reports.at(-1)!.y, scrolled);
		// Magnified, a finger looks around this page before it scrolls the remote one.
		const zoomed = (await screen.boundingBox())!;
		await touch("touchStart", [x, y]);
		await touch("touchMove", [x + 30, y]);
		await touch("touchMove", [x + 60, y + 40]);
		await page.waitForTimeout(100);
		await touch("touchEnd");
		await until("panned", async () => (await screen.boundingBox())!.x > zoomed.x);
		assert.deepEqual(reports.at(-1), { y: scrolled, selected: "", clicks: 1 });
		assert.deepEqual(server.errors, []);
		assert.deepEqual(server.pageErrors, []);
	} finally {
		await server.close(context);
	}
});
