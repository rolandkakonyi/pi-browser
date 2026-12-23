import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { pageStandIns } from "@earendil-works/pi-roam/v1/testing/page";
import type { Command, Reply } from "../protocol.ts";
import { useBrowser } from "../use-browser.ts";

it("keeps one frame request outstanding while takeover and input run independently", async (t) => {
	const page = await pageStandIns({}, context);
	t.after(async () => {
		await page.close(context);
		assert.deepEqual(page.errors, []);
	});
	const held = Promise.withResolvers<Reply>();
	const waiting = Promise.withResolvers<void>();
	const calls: Command[] = [];
	function Harness() {
		const { act, state } = useBrowser(async (command) => {
			calls.push(command);
			if (command.action !== "state") return {};
			if (command.since !== undefined) {
				waiting.resolve();
				return held.promise;
			}
			return {
				state: {
					tabs: [],
					active: "a",
					control: "idle",
					fitPane: true,
					viewport: { width: 800, height: 600 },
					revision: 1,
					frame: new Uint8Array([1]),
				},
			};
		});
		return (
			<button type="button" onClick={() => act({ action: "type", text: "x" })}>
				{state?.active ?? "Closed"}
			</button>
		);
	}
	page.render(<Harness />);
	await waiting.promise;
	await page.user.click(await page.screen.findByText("a"));
	assert.deepEqual(
		calls.map((c) => c.action),
		["state", "state", "takeover", "type"],
	);
	held.resolve({});
	await page.screen.findByText("Closed");
});

it("does not deliver delayed clipboard text after Resume", async (t) => {
	const page = await pageStandIns({}, context);
	t.after(async () => {
		await page.close(context);
		assert.deepEqual(page.errors, []);
	});
	const read = Promise.withResolvers<string>();
	Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: () => read.promise } });
	const commands: Command[] = [];
	let pending: Promise<void> | undefined;
	function Harness() {
		const { clip, act } = useBrowser(async (command) => {
			if (command.action !== "state") commands.push(command);
			return {};
		});
		return (
			<button
				type="button"
				onClick={() => {
					pending = clip.paste();
					act({ action: "resume" });
				}}
			>
				Resume during paste
			</button>
		);
	}
	page.render(<Harness />);
	await page.user.click(await page.screen.findByText("Resume during paste"));
	assert.ok(pending);
	read.resolve("delayed");
	await pending;
	assert.deepEqual(commands, [{ action: "resume" }]);
});

it("combines queued wheels without crossing targets, direction changes, other inputs or callbacks", async (t) => {
	const page = await pageStandIns({}, context);
	t.after(async () => {
		await page.close(context);
		assert.deepEqual(page.errors, []);
	});
	const commands: Command[] = [];
	const failure = new Error("wheel failed");
	const callbacks: unknown[] = [];
	const wheel = (dy: number, x = 20, dx = 0): Command => ({ action: "scroll", x, y: 30, dx, dy });
	const move = (x: number): Command => ({ action: "mouse", event: "move", x, y: 30 });
	function Harness() {
		const { act, error } = useBrowser(async (command) => {
			if (command.action === "state") return {};
			commands.push(command);
			if (command.action === "scroll" && command.dy === 8) throw failure;
			return { result: command };
		});
		function burst() {
			act(wheel(1, 20, 2));
			act(wheel(3, 20, 4));
			act(wheel(-2));
			act(wheel(-2, 60));
			act(move(10));
			act(move(11));
			act(move(12), (reply) => callbacks.push(reply.result));
			act(move(13));
			act(wheel(7));
			act(wheel(8), undefined, (reason) => callbacks.push(reason));
			act(wheel(9));
			act(wheel(10), (reply) => callbacks.push(reply.result));
			act({ action: "resume" });
			act(move(14));
		}
		return (
			<button type="button" onClick={burst}>
				{error || "Scroll"}
			</button>
		);
	}
	page.render(<Harness />);
	await page.user.click(await page.screen.findByText("Scroll"));
	assert.deepEqual(commands, [
		{ action: "takeover" },
		wheel(4, 20, 6),
		wheel(-2),
		wheel(-2, 60),
		move(11),
		move(12),
		move(13),
		wheel(7),
		wheel(8),
		wheel(9),
		wheel(10),
		{ action: "resume" },
	]);
	assert.deepEqual(callbacks, [move(12), failure, wheel(10)]);
	assert.ok(page.screen.getByText("Scroll"));
});
