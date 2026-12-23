import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { pluginRoot } from "../plugin-root.ts";

export async function actionFixture(t: TestContext) {
	const root = await pluginRoot(t);
	const fixture = join(root, "fixture");
	await mkdir(fixture);
	for (const name of ["manifest.json", "popup.html"])
		await copyFile(join(import.meta.dirname, "extension", name), join(fixture, name));
	await copyFile(join(import.meta.dirname, "action.js"), join(fixture, "popup.js"));
	return { root, fixture };
}
