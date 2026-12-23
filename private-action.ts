import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { BrowserContext } from "playwright";

// Snapshot the trusted server directory once. Chromium sees only this copy, not
// later edits, symlinks or a different manifest parser's view of the original.
export async function readAction(directory: string) {
	if (!isAbsolute(directory)) throw new Error("An absolute directory is required.");
	const files = new Map<string, Buffer>();
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		if (!entry.isFile() || !/^[a-zA-Z0-9][a-zA-Z0-9_-]*\.(html|js|css|png|json)$/.test(entry.name))
			throw new Error("Unsupported action file.");
		files.set(entry.name, await readFile(join(directory, entry.name)));
	}
	const manifest = JSON.parse(files.get("manifest.json")?.toString() ?? "null");
	const { name, version, action, permissions } = manifest ?? {};
	const popup = action?.default_popup;
	if (
		manifest?.manifest_version !== 3 ||
		Object.keys(manifest).some(
			(key) => !["manifest_version", "name", "version", "action", "description", "permissions"].includes(key),
		) ||
		typeof name !== "string" ||
		!name.trim() ||
		name.length > 75 ||
		typeof version !== "string" ||
		!/^\d{1,5}(\.\d{1,5}){0,3}$/.test(version) ||
		typeof popup !== "string" ||
		!popup.endsWith(".html") ||
		!files.has(popup) ||
		Object.keys(action).some((key) => !["default_popup", "default_title"].includes(key)) ||
		!Array.isArray(permissions) ||
		!permissions.includes("activeTab") ||
		permissions.some((permission) => permission !== "activeTab" && permission !== "scripting")
	)
		throw new Error("Unsupported action manifest.");
	manifest.content_security_policy = {
		extension_pages:
			"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'",
	};
	files.set("manifest.json", Buffer.from(JSON.stringify(manifest)));
	return {
		info: { id: randomUUID(), name, version },
		popup,
		async stage(profile: string) {
			// A fresh unpacked path gives each invocation a new extension ID.
			const path = join(staging(profile), randomUUID());
			await mkdir(path, { recursive: true, mode: 0o700 });
			for (const [file, data] of files) await writeFile(join(path, file), data, { flag: "wx" });
			return path;
		},
	};
}

export type PrivateAction = Awaited<ReturnType<typeof readAction>>;

function staging(profile: string) {
	return join(profile, "Pi Browser Action");
}

export function discardAction(profile: string) {
	return rm(staging(profile), { force: true, recursive: true });
}

// CDP loads are transient. Verify that invariant after Chromium has acquired
// the profile lock and before handing out any tabs, including shared tabs.
export async function prepareActions(context: BrowserContext, profile: string) {
	try {
		const root = await context.browser()!.newBrowserCDPSession();
		const { extensions } = await root.send("Extensions.getExtensions");
		if (extensions.length) throw new Error("Unexpected unpacked extension.");
		await root.detach();
		await discardAction(profile);
	} catch {
		await context.close();
		throw new Error("Cannot verify a clean private browser. Disable the configured action and restart.");
	}
}
