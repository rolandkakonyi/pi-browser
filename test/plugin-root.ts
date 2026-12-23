import { copyFile, mkdtemp, readdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

// Pi Roam's SSH plugin refuses to start on Windows. Local browsing works without it.
export const localServer = process.platform === "win32" ? { leaveOut: ["ssh"] } : {};

// Pi forbids nested plugins: the built-ins live under the checkout's node_modules in a development install.
export async function pluginRoot(t: TestContext) {
	const source = fileURLToPath(new URL("../", import.meta.url));
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-roam-browser-test-")));
	t.after(() => rm(root, { recursive: true, force: true }));
	for (const name of await readdir(source)) {
		if (/\.(tsx?|css)$/.test(name) || name === "plugin.json" || name === "package.json") {
			await copyFile(join(source, name), join(root, name));
		}
	}
	await symlink(join(source, "node_modules"), join(root, "node_modules"), "junction");
	return root;
}
