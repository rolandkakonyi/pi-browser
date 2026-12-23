import assert from "node:assert/strict";
import { join } from "node:path";
import { type CDPSession, chromium } from "playwright";

const directory = join(import.meta.dirname, "extension");

export function launch() {
	return chromium.launchPersistentContext("", {
		channel: "chromium",
		chromiumSandbox: true,
		headless: true,
		args: [
			"--force-device-scale-factor=1",
			`--disable-extensions-except=${directory}`,
			`--load-extension=${directory}`,
		],
	});
}

export async function fixture(root: CDPSession) {
	const { extensions } = await root.send("Extensions.getExtensions");
	const extension = extensions.find((e) => e.name === "Popup probe" && e.enabled);
	assert(extension);
	const extensionId = extension.id;
	const url = `chrome-extension://${extensionId}/popup.html`;
	return { extensionId, url };
}

export type Pixels = { orange: number; green: number; width: number; height: number };

export { attach, tabFor, until } from "../../popup-cdp.ts";
