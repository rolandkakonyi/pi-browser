import { randomUUID } from "node:crypto";
import type { BrowserContext } from "playwright";
import type { Command, Reply, Scope } from "./protocol.ts";
import { allowed, type RemoteHost, remoteOrigin, remoteProxy } from "./remote-proxy.ts";

type Proxy = Awaited<ReturnType<typeof remoteProxy>>;
type Profile = {
	run(scope: Scope, command: Command): Promise<Reply>;
	waitForChange(conversation: string, since: number): Promise<void> | undefined;
	close(): Promise<void>;
};
export type RemoteProfile = { proxy: Proxy["proxy"]; origin: string; dispose(): void };
type Grant = { scope: Scope; id: string; origin: string; host?: RemoteHost; profile?: Profile; ready: boolean };

export function sameLocation(a: Scope, b: Scope) {
	return (
		a.machine === b.machine && a.project === b.project && a.folder === b.folder && a.conversation === b.conversation
	);
}

export async function restrictRemote(context: BrowserContext, remote: RemoteProfile) {
	try {
		// Playwright routes may skip redirects. The fixed proxy enforces the destination again at the socket.
		await context.route("**/*", (route) =>
			allowed(URL.parse(route.request().url()), remote.origin) ? route.continue() : route.abort("blockedbyclient"),
		);
		await context.routeWebSocket("**/*", (socket) => socket.close());
	} catch (error) {
		await context.close();
		throw error;
	}
}

// A grant belongs to one location, one live machine connection and one temporary profile. It isn't a tool permission.
export class RemoteBrowsers {
	private grants = new Map<string, Grant>();

	waitForChange(scope: Scope, since: number) {
		const entry = this.grants.get(scope.conversation);
		if (entry?.ready && sameLocation(entry.scope, scope))
			return entry.profile?.waitForChange(scope.conversation, since);
	}

	private async drop(entry: Grant) {
		if (this.grants.get(entry.scope.conversation) !== entry) return;
		this.grants.delete(entry.scope.conversation);
		await entry.profile?.close();
	}

	async close() {
		await Promise.all(Array.from(this.grants.values(), (entry) => this.drop(entry)));
	}

	async run(
		scope: Scope,
		command: Command,
		reach: (() => Promise<RemoteHost>) | undefined,
		grant: string | undefined,
		create: (remote: RemoteProfile) => Profile,
		control: { controller: AbortController; resume(): Promise<void> },
	): Promise<Reply | undefined> {
		const { conversation, machine, agent } = scope;
		const entry = this.grants.get(conversation);
		const changed = new Error("Browser location changed or SSH connection ended. Reconnect in the browser pane.");
		if (entry && !sameLocation(entry.scope, scope)) {
			await this.drop(entry);
			throw changed;
		}
		if (!machine) {
			if (grant !== undefined || command.action === "connect" || command.action === "disconnect") throw changed;
			return;
		}
		if (command.action === "connect") {
			if (agent || entry || !reach || command.machine !== machine) throw changed;
			const origin = remoteOrigin(command.origin);
			const pending: Grant = { scope, id: randomUUID(), origin: origin.origin, ready: false };
			this.grants.set(conversation, pending);
			try {
				const tunnel = await remoteProxy(reach, origin, () => {
					void this.drop(pending);
				});
				pending.host = tunnel.host;
				if (this.grants.get(conversation) !== pending) {
					tunnel.close();
					throw changed;
				}
				pending.profile = create({
					proxy: tunnel.proxy,
					origin: origin.origin,
					dispose: () => {
						if (this.grants.get(conversation) === pending) this.grants.delete(conversation);
						tunnel.close();
					},
				});
				await pending.profile.run(scope, { action: "navigate", url: origin.href });
				if (this.grants.get(conversation) !== pending) throw changed;
				pending.ready = true;
				return {};
			} catch {
				await this.drop(pending);
				throw new Error("Cannot open the remote origin. Check SSH, Node.js on the host and the service address.");
			}
		}
		if (!entry?.ready || !entry.profile) {
			if (!agent && command.action === "state" && grant === undefined)
				return {
					remote: { machine, name: scope.machineName ?? machine, paused: control.controller.signal.aborted },
				};
			if (!agent && command.action === "resume" && grant === machine && !entry) {
				await control.resume();
				return {};
			}
			throw new Error("The owner must connect to an SSH origin in the browser pane first.");
		}
		if (!agent && (command.action !== "state" || grant !== undefined) && grant !== entry.id) throw changed;
		if (command.action === "disconnect") {
			await this.drop(entry);
			return {};
		}
		if (["desktop", "returnToPane", "upload", "download", "saveImage"].includes(command.action))
			throw new Error("Desktop sign-in and file transfers are unavailable over SSH.");
		if (
			(command.action === "navigate" || command.action === "new") &&
			command.url &&
			!allowed(URL.parse(command.url), entry.origin)
		)
			throw new Error(`Only ${entry.origin} is approved for this SSH browser.`);
		const current = await reach?.().catch(() => undefined);
		if (!current || current.connection !== entry.host?.connection || this.grants.get(conversation) !== entry) {
			await this.drop(entry);
			throw changed;
		}
		const reply = await entry.profile.run(scope, command);
		if (this.grants.get(conversation) !== entry) throw changed;
		if (reply.state) reply.state.remote = { origin: entry.origin, id: entry.id };
		if (reply.context) reply.context.noSave = true;
		return reply;
	}
}
