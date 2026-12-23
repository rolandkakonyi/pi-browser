import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { type PageStandIns, pageStandIns } from "@earendil-works/pi-roam/v1/testing/page";
import { fireEvent, waitFor } from "@testing-library/dom";
import { BrowserPane } from "../pane.tsx";
import type { Annotation, BrowserState, Command, Reply } from "../protocol.ts";

let page: PageStandIns;
beforeEach(async () => {
	page = await pageStandIns({}, context);
});
afterEach(async () => {
	await page.close(context);
	assert.deepEqual(page.errors, []);
});

const viewport = { width: 800, height: 400 };
const url = "http://localhost:3000/";
const initial: BrowserState = {
	tabs: [{ id: "1", title: "Example", url }],
	active: "1",
	fitPane: true,
	viewport,
	control: "agent",
	frame: new Uint8Array([0xff, 0xd8]),
	revision: 7,
};

async function render() {
	const commands: Command[] = [];
	const batches: { notes: Annotation[]; message: string }[] = [];
	const state = { ...initial };
	async function run(command: Command): Promise<Reply> {
		if (command.action === "state")
			return { state: { ...state, frame: command.since === state.revision ? undefined : state.frame } };
		commands.push(command);
		switch (command.action) {
			case "desktop":
				state.desktop = "open";
				break;
			case "returnToPane":
				state.desktop = undefined;
				break;
			case "collaborate":
				state.collaborative = command.enabled;
				break;
			case "takeover":
				state.control = "human";
				break;
			case "resume":
				state.control = "idle";
				break;
			case "resize":
				state.fitPane = false;
				state.viewport = { width: command.width, height: command.height };
				break;
			case "link":
				return { link: `${url}next` };
			case "diagnostics":
				return { result: [`entry: ${command.panel}`] };
			case "inspect":
				return { result: "<h1>Title</h1>" };
			case "annotate": {
				const { x, y, width = 10, height = 10 } = command;
				return { annotation: { url, viewport, screenshot: "AAAA", comment: "", region: { x, y, width, height } } };
			}
		}
		return {};
	}
	page.render(
		<BrowserPane
			run={run}
			send={async (notes, message) => {
				batches.push({ notes, message });
			}}
		/>,
	);
	const surface = await page.screen.findByRole("application");
	surface.getBoundingClientRect = () => new DOMRect(10, 20, 400, 200);
	function select(x: number, y: number, x2 = x, y2 = y) {
		fireEvent.pointerDown(surface, { clientX: x, clientY: y });
		fireEvent.pointerUp(surface, { clientX: x2, clientY: y2 });
	}
	return { commands, batches, surface, select, state };
}

async function click(name: string) {
	await page.user.click(await page.screen.findByRole("button", { name }));
}

it("does not take over on hover; forwards scaled clicks, text, keys and scroll before explicit resume", async () => {
	const { commands, surface, select } = await render();
	fireEvent.pointerMove(surface, { clientX: 30, clientY: 40 });
	await page.screen.findByText("Pi is controlling this browser");
	assert.equal(commands.length, 0);
	select(50, 90);
	await page.screen.findByText("You have control · Pi paused");
	assert.equal(commands[0].action, "takeover");
	assert.match(page.screen.getByAltText("Browser page").getAttribute("src")!, /^blob:/);
	fireEvent.pointerMove(surface, { clientX: 75, clientY: 87 });
	fireEvent.pointerMove(surface, { clientX: 78, clientY: 89 });
	fireEvent.keyDown(surface, { key: "x" });
	fireEvent.keyDown(surface, { key: "Enter" });
	fireEvent.wheel(surface, { clientX: 60, clientY: 120, deltaY: 40 });
	await click("Resume");
	await page.screen.findByText("Ready");
	assert.deepEqual(
		commands.filter((c) => c.action !== "takeover"),
		[
			{ action: "mouse", event: "down", x: 80, y: 140, button: "left" },
			{ action: "mouse", event: "up", x: 80, y: 140, button: "left" },
			{ action: "mouse", event: "move", x: 136, y: 138, button: "left" },
			{ action: "type", text: "x" },
			{ action: "key", key: "Enter" },
			{ action: "scroll", x: 100, y: 200, dx: 0, dy: 40 },
			{ action: "resume" },
		],
	);
});

it("keeps clicks, dragging and tool use collaborative until Pause Pi", async () => {
	const { commands, surface } = await render();
	await page.user.selectOptions(page.screen.getByLabelText("Pi control"), "together");
	await page.screen.findByRole("button", { name: "Pause Pi" });
	await click("Responsive mode");
	await click("Developer tools");
	fireEvent.pointerDown(surface, { clientX: 50, clientY: 40 });
	fireEvent.pointerMove(surface, { clientX: 100, clientY: 40, buttons: 1 });
	fireEvent.pointerUp(surface, { clientX: 120, clientY: 40 });
	await click("Pause Pi");
	await page.screen.findByRole("button", { name: "Resume" });
	assert.deepEqual(
		commands.map((c) => (c.action === "mouse" ? c.event : c.action)),
		["collaborate", "diagnostics", "down", "move", "up", "takeover"],
	);
	await page.user.selectOptions(page.screen.getByLabelText("Pi control"), "auto");
	await waitFor(() => assert.equal(commands.at(-1)?.action, "collaborate"));
	assert.ok(page.screen.getByRole("button", { name: "Resume" }));
});

it("routes modified clicks, history buttons and shortcuts without sending a stray left click", async () => {
	const { surface, commands } = await render();
	function button(button: number, metaKey = false) {
		const event = { button, metaKey, clientX: 60, clientY: 100 };
		fireEvent.pointerDown(surface, event);
		fireEvent.pointerUp(surface, event);
	}
	button(0, true);
	await waitFor(() => assert.ok(commands.some((c) => c.action === "new")));
	button(3);
	button(4);
	fireEvent.keyDown(surface, { key: "r", ctrlKey: true });
	fireEvent.keyDown(surface, { key: "a", metaKey: true });
	fireEvent.paste(surface, { clipboardData: { getData: () => "plain text" } });
	await waitFor(() => assert.equal(commands.at(-1)?.action, "edit"));
	assert.deepEqual(
		commands.filter((c) => c.action !== "takeover"),
		[
			{ action: "link", x: 100, y: 160 },
			{ action: "new", url: `${url}next` },
			{ action: "back" },
			{ action: "forward" },
			{ action: "reload" },
			{ action: "edit", operation: "selectAll" },
			{ action: "edit", operation: "paste", text: "plain text" },
		],
	);
});

it("closes Find without replacing the interactive page or leaving a stale search box", async () => {
	const { surface } = await render();
	for (let i = 0; i < 2; i++) {
		fireEvent.keyDown(surface, { key: "f", ctrlKey: true });
		const search = await page.screen.findByRole("textbox", { name: "Find in page" });
		fireEvent.keyDown(search, { key: "Escape" });
		await waitFor(() => assert.ok(!search.isConnected));
		assert.equal(page.screen.getByRole("application"), surface);
	}
});

it("passes multi-click counts to Chromium so word selection works", async () => {
	const { commands, select } = await render();
	select(70, 80);
	select(70, 80);
	await waitFor(() => assert.equal(commands.filter((c) => c.action === "mouse").length, 4));
	assert.deepEqual(
		commands.slice(-2),
		["down", "up"].map((event) => ({ action: "mouse", event, x: 120, y: 120, button: "left", clickCount: 2 })),
	);
});

it("stages, edits and removes notes, then sends one batch with the selected region and screenshot", async () => {
	const { select, batches, commands } = await render();
	await click("Annotate");
	select(30, 40);
	await page.user.type(await page.screen.findByLabelText("Comment"), "Remove this");
	await click("Save comment");
	select(100, 110, 40, 60);
	await page.user.type(await page.screen.findByLabelText("Comment"), "Update");
	await click("Save comment");
	await click("Delete comment 1");
	await click("Edit comment 1");
	await page.user.type(await page.screen.findByLabelText("Comment"), " colors");
	await click("Save comment");
	await page.user.type(await page.screen.findByLabelText("Message to Pi"), "Please fix");
	assert.equal(batches.length, 0);
	assert.deepEqual(
		commands.filter((c) => c.action === "annotate"),
		[
			{ action: "annotate", x: 40, y: 40 },
			{ action: "annotate", x: 60, y: 80, width: 120, height: 100 },
		],
	);
	await click("Send to Pi");
	assert.deepEqual(batches, [
		{
			notes: [
				{
					url,
					viewport,
					screenshot: "AAAA",
					comment: "Update colors",
					region: { x: 60, y: 80, width: 120, height: 100 },
				},
			],
			message: "Please fix",
		},
	]);
	assert.equal(
		commands.some((c) => c.action === "mouse" || c.action === "resume"),
		false,
	);
});

it("navigates local sites, rotates a mobile viewport and inspects without clicking", async () => {
	const { commands, select } = await render();
	const address = page.screen.getByLabelText("Address");
	await page.user.clear(address);
	await page.user.type(address, "localhost:4000/path{Enter}");
	await waitFor(() =>
		assert.ok(commands.some((c) => c.action === "navigate" && c.url === "http://localhost:4000/path")),
	);
	await click("Responsive mode");
	await click("Mobile");
	await page.screen.findByText("390 × 844");
	await click("Rotate");
	await page.screen.findByText("844 × 390");
	await click("Developer tools");
	await page.screen.findByText("entry: console");
	await click("Network");
	await page.screen.findByText("entry: network");
	await click("Elements");
	select(210, 120);
	await page.screen.findByText("<h1>Title</h1>");
	assert.deepEqual(commands.at(-1), { action: "inspect", x: 422, y: 195 });
});

it("revokes each frame URL when it is replaced or the screen closes", async (t) => {
	const revoke = t.mock.method(URL, "revokeObjectURL");
	const { state } = await render();
	const image = page.screen.getByAltText("Browser page") as HTMLImageElement;
	const first = image.src;
	state.frame = new Uint8Array([0xff, 0xd8, 0xff]);
	state.revision++;
	await waitFor(() => assert.notEqual(image.src, first));
	assert.ok(revoke.mock.calls.some((call) => call.arguments[0] === first));
	const second = image.src;
	state.frame = undefined;
	state.revision++;
	await page.screen.findByText("Waiting for page…");
	assert.ok(revoke.mock.calls.some((call) => call.arguments[0] === second));
});

it("keeps frames and diagnostics tied to their tab when switching", async () => {
	const { state, commands } = await render();
	await click("Developer tools");
	await page.screen.findByText("entry: console");
	state.tabs = [...state.tabs, { id: "2", title: "Other", url: "https://example.com" }];
	await click("Other");
	assert.deepEqual(commands.at(-1), { action: "switch", tab: "2" });
	state.active = "2";
	state.frame = undefined;
	await page.screen.findByText("Waiting for page…");
	assert.equal(page.screen.queryByText("entry: console"), null);
	assert.equal(page.screen.queryByAltText("Browser page"), null);
});

it("uses the project path and selector for upload and download", async () => {
	const { commands } = await render();
	await click("File transfer");
	await page.user.type(page.screen.getByLabelText("Project path"), "files/a.txt");
	await page.user.type(page.screen.getByLabelText("Selector"), "#file");
	await click("Transfer");
	await page.screen.findByText("Done");
	assert.deepEqual(commands.at(-1), { action: "upload", selector: "#file", path: "files/a.txt" });
	await page.user.selectOptions(page.screen.getByLabelText("Transfer direction"), "download");
	await click("Transfer");
	await page.screen.findByText("Done");
	assert.deepEqual(commands.at(-1), { action: "download", selector: "#file", path: "files/a.txt" });
});

it("confirms desktop sign-in, hides the page until quit and requires a separate Resume", async () => {
	const { commands, state } = await render();
	await click("Sign in");
	await page.screen.findByText(/This closes all browser tabs/);
	assert.equal(
		commands.some((c) => c.action === "desktop"),
		false,
	);
	await click("Cancel");
	await click("Sign in");
	await click("Close tabs and open Chromium");
	await page.screen.findByText(/Manual sign-in · Pi paused/);
	assert.deepEqual(commands.at(-1), { action: "desktop", origin: "http://localhost:3000" });
	assert.equal(page.screen.queryByRole("application"), null);
	assert.equal(page.screen.queryByRole("button", { name: "Resume" }), null);
	assert.equal(page.screen.queryByRole("button", { name: "Return to pane" }), null);
	state.desktop = "closed";
	await click("Return to pane");
	await page.screen.findByRole("application");
	assert.equal(commands.at(-1)?.action, "returnToPane");
	await click("Resume");
	await page.screen.findByText("Ready");
});

it("offers a one-click install then opens the first tab", async () => {
	let installed = false;
	page.render(
		<BrowserPane
			run={async (command) => {
				if (command.action === "install") installed = true;
				return installed ? { state: initial } : { installation: "Chromium required" };
			}}
			send={async () => {}}
		/>,
	);
	await page.screen.findByText("Chromium required");
	await click("Install Chromium");
	await page.screen.findByAltText("Browser page");
});
