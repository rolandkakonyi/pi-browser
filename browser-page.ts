import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import type { Page, Request } from "playwright";
import { imageAction } from "./browser-image.ts";
import { pageInteraction } from "./page-interactions.ts";
import { projectFile } from "./project-file.ts";
import type { Command, Panel, Point, Region, Reply } from "./protocol.ts";

// Track requests from their start, not just their response: a request made during
// takeover can complete after the agent has been allowed back in.
export function diagnostics(page: Page, paused: () => boolean) {
	const panels: Record<Panel, string[]> = { console: [], errors: [], network: [] };
	const privatePanels: Record<Panel, string[]> = { console: [], errors: [], network: [] };
	const requests = new WeakMap<Request, boolean>();
	function record(panel: Panel, value: string) {
		const entries = (paused() ? privatePanels : panels)[panel];
		entries.push(value.slice(0, 2048));
		if (entries.length > 100) entries.shift();
	}
	function network(request: Request, status: string) {
		if (requests.get(request) === paused())
			record("network", `${request.method()} ${status} ${request.resourceType()} ${request.url()}`);
	}
	page.on("request", (request) => {
		requests.set(request, paused());
	});
	page.on("response", (response) => network(response.request(), String(response.status())));
	page.on("requestfailed", (request) => network(request, request.failure()?.errorText ?? "failed"));
	page.on("console", (message) => {
		record("console", `${message.type()}: ${message.text()}`);
		if (message.type() === "error") record("errors", message.text());
	});
	page.on("pageerror", (error) => record("errors", error.stack ?? error.message));
	return {
		read(panel: Panel) {
			return paused() ? panels[panel].concat(privatePanels[panel]).slice(-100) : panels[panel].slice();
		},
		clearPrivate() {
			for (const entries of Object.values(privatePanels)) entries.length = 0;
		},
	};
}

function capture(page: Page, signal?: AbortSignal) {
	return page
		.screenshot({ type: "jpeg", quality: 85, scale: "css", signal })
		.then((image) => image.toString("base64"));
}

// Runs in the page. Return selected metadata rather than copying inputs or an entire DOM subtree.
function describeElement({ x, y }: Point) {
	const element = document.elementFromPoint(x, y);
	if (!element) return;
	const path: string[] = [];
	let node: Element | null = element;
	while (node) {
		if (node.id) {
			path.unshift(`#${CSS.escape(node.id)}`);
			break;
		}
		const parent: Element | null = node.parentElement;
		const index = parent ? Array.from(parent.children).indexOf(node) + 1 : 0;
		path.unshift(node.localName + (index ? `:nth-child(${index})` : ""));
		node = parent;
	}
	const style = getComputedStyle(element);
	const styles = Object.fromEntries(
		[
			"display",
			"position",
			"color",
			"background-color",
			"font-family",
			"font-size",
			"font-weight",
			"line-height",
			"padding",
			"margin",
			"gap",
			"border",
			"border-radius",
			"width",
			"height",
		].map((key) => [key, style.getPropertyValue(key)]),
	);
	const { x: left, y: top, width, height } = element.getBoundingClientRect();
	const region = { x: left, y: top, width, height };
	const details = {
		selector: path.join(" > "),
		tag: element.localName,
		classes: element.getAttribute("class"),
		role: element.getAttribute("role"),
		label: element.getAttribute("aria-label"),
		text: element.textContent?.trim().slice(0, 300),
	};
	return { element: JSON.stringify(details), region, styles, scroll: { x: window.scrollX, y: window.scrollY } };
}

function selectedRegion(point: Point & Partial<Region>, element?: Region): Region {
	if (point.width && point.height) return { x: point.x, y: point.y, width: point.width, height: point.height };
	if (!element) throw new Error("No element at this point");
	return element;
}

export async function pageAction(page: Page, command: Command, folder: string, signal?: AbortSignal): Promise<Reply> {
	const navigation = { waitUntil: "domcontentloaded", signal } as const;
	switch (command.action) {
		case "new":
		case "navigate": {
			if (!command.url) break;
			const url = new URL(command.url);
			if (!["http:", "https:"].includes(url.protocol) && url.href !== "about:blank")
				throw new Error("Only HTTP and HTTPS URLs are allowed");
			await page.goto(url.href, navigation);
			break;
		}
		case "find":
		case "context":
		case "link":
		case "selection":
		case "edit":
			return pageInteraction(page, command);
		case "image":
		case "saveImage":
			return imageAction(page, command, folder);
		case "back":
			await page.goBack(navigation);
			break;
		case "forward":
			await page.goForward(navigation);
			break;
		case "reload":
			await page.reload(navigation);
			break;
		case "click":
			await page.locator(command.selector).click({ signal });
			break;
		case "fill":
			await page.locator(command.selector).fill(command.text, { signal });
			break;
		case "type":
			await page.keyboard.type(command.text);
			break;
		case "key":
			await page.keyboard.press(command.key);
			break;
		case "mouse": {
			const { x, y, event, button, clickCount } = command;
			if (event === "click") await page.mouse.click(x, y, { button });
			else {
				await page.mouse.move(x, y);
				signal?.throwIfAborted();
				if (event === "down") await page.mouse.down({ button, clickCount });
				if (event === "up") await page.mouse.up({ button, clickCount });
			}
			break;
		}
		case "scroll":
			if (command.x !== undefined && command.y !== undefined) await page.mouse.move(command.x, command.y);
			signal?.throwIfAborted();
			await page.mouse.wheel(command.dx, command.dy);
			break;
		case "evaluate":
			return { result: await page.evaluate(command.script) };
		case "screenshot":
			return { screenshot: await capture(page, signal) };
		case "read":
			return { result: await page.ariaSnapshot({ signal }) };
		case "inspect":
		case "annotate": {
			const { x, y } = command;
			const info = await page.evaluate(
				describeElement,
				command.action === "annotate"
					? { x: x + (command.width ?? 0) / 2, y: y + (command.height ?? 0) / 2 }
					: { x, y },
			);
			if (command.action === "inspect")
				return {
					result: info
						? `${info.element}\n${JSON.stringify({ region: info.region, styles: info.styles }, null, 2)}`
						: "No element at this point",
				};
			const region = selectedRegion(command, info?.region);
			return {
				annotation: {
					...info,
					region,
					viewport: page.viewportSize()!,
					url: page.url(),
					comment: "",
					screenshot: await capture(page, signal),
				},
			};
		}
		case "upload": {
			const path = await projectFile(folder, command.path, false);
			// A participant may navigate while Playwright waits for the selector.
			// Bind once, then recheck: never retry a file transfer in a new document.
			await using input = await page.locator(command.selector).elementHandle({ signal });
			if (command.target && page.url() !== command.target.url)
				throw new Error("The page changed. Confirm the file transfer again.");
			await input.setInputFiles(path, { signal });
			break;
		}
		case "download": {
			const path = await projectFile(folder, command.path, true);
			const [download] = await Promise.all([
				page.waitForEvent("download", { signal }),
				page.locator(command.selector).click({ signal }),
			]);
			const source = await download.createReadStream();
			signal?.throwIfAborted();
			await pipeline(source, createWriteStream(path, { flags: "wx" }), { signal });
			break;
		}
		default:
			throw new Error(`Unknown page action: ${command.action}`);
	}
	return { result: page.url() };
}
