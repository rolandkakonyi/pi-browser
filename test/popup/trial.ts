import assert from "node:assert/strict";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { pluginRoot } from "../plugin-root.ts";

export async function toolbarTrial(t: TestContext) {
	const root = await pluginRoot(t);
	const fixture = join(root, "fixture");
	await mkdir(fixture);
	for (const name of ["manifest.json", "popup.html"])
		await copyFile(join(import.meta.dirname, "extension", name), join(fixture, name));
	await copyFile(join(import.meta.dirname, "action.js"), join(fixture, "popup.js"));
	// Only this temporary copy can supply the known fixture. No configuration
	// switch or plugin-package dependency on this directory.
	const server = join(root, "server.ts");
	const source = await readFile(server, "utf8");
	const setup = "new BrowserEngine(join(runtime.value.dataDir, browserPlugin.name), chromium)";
	assert.ok(source.includes(setup));
	await writeFile(server, source.replace(setup, `${setup.slice(0, -1)}, undefined, ${JSON.stringify(fixture)})`));
	return { root, fixture };
}
