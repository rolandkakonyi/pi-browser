import { join } from "node:path";
import {
	allow,
	BACKGROUND_CONTEXT,
	type Ctx,
	contribute,
	defineFacet,
	deny,
	invalid,
	isChordError,
	type PiRoamPrincipal,
	type SessionId,
} from "@earendil-works/pi-roam/v1";
import { type ConversationKey, switchesValue } from "@earendil-works/pi-roam/v1/harness";
import {
	callerOfPrincipal,
	givesTo,
	Http,
	RemoteExecutionEnv,
	ServerRuntime,
	Things,
} from "@earendil-works/pi-roam/v1/server";
import { MachineConnections, reachMachine } from "@earendil-works/pi-roam/v1/server/environments";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { chromium } from "playwright";
import { browserScope, checkView } from "./access.ts";
import { BROWSER_SWITCHES, Browser, BrowserToolsKind } from "./contract.ts";
import { BrowserEngine } from "./engine.ts";
import { Installer } from "./installer.ts";
import { messages } from "./messages.ts";
import { browserPlugin } from "./plugin.ts";
import { readAction } from "./private-action.ts";
import type { Reply, Scope } from "./protocol.ts";
import { sameLocation } from "./remote-browser.ts";
import type { RemoteHost } from "./remote-proxy.ts";
import { relayConfig } from "./video-relay.ts";
import { VideoServer, videoPath } from "./video-server.ts";

const switches = browserPlugin.thingValue(BrowserToolsKind, "switches", switchesValue(BROWSER_SWITCHES));
const present = allow({});
const absent = deny("Browser: access denied", messages.message("denied"));

function answer(reply: Reply) {
	const frame = reply.state?.frame;
	if (!frame) return { reply: JSON.stringify(reply) };
	return { reply: JSON.stringify({ ...reply, state: { ...reply.state, frame: undefined } }), frame };
}

export default defineFacet((host) => {
	serveToolSwitches(host, BrowserToolsKind, BROWSER_SWITCHES, switches);
	// The engine belongs to this facet, not the page's transient remote hold.
	const installer = new Installer();
	const relay = relayConfig();
	const video = relay && new VideoServer(relay);
	if (video)
		contribute(host, browserPlugin.id("video"), (self) =>
			self.contribute(Http, {
				csp: { "frame-src": ["'self'"] },
				routes: { [`GET ${videoPath}/:id`]: video.frame },
			}),
		);
	let videoAccess: (session: SessionId, conversation: ConversationKey, principal: PiRoamPrincipal) => Promise<Scope>;
	const inputs = new Map<string, Promise<void>>();
	let engine: BrowserEngine | undefined;
	let reach: (
		session: SessionId,
		conversation: ConversationKey,
		scope: Scope,
		principal: PiRoamPrincipal | undefined,
		ctx?: Ctx<PiRoamPrincipal>,
	) => Promise<RemoteHost>;
	contribute(host, browserPlugin.id("runtime"), (self) => {
		const runtime = self.registry(ServerRuntime);
		const things = self.get(Things, {});
		const connections = self.registry(MachineConnections);
		videoAccess = (session, conversation, principal) =>
			runtime.value.host.root(
				(root) => browserScope(things, session, conversation, root, engine?.grantFor(session)),
				BACKGROUND_CONTEXT,
				{ principal },
			);
		reach = (session, conversation, scope, principal, ctx) => {
			async function resolve(context: Ctx<PiRoamPrincipal>) {
				if (!scope.machine) throw new Error("No SSH machine selected.");
				const host = await reachMachine(things, connections.value, session, scope.machine, context);
				if (!(host?.env instanceof RemoteExecutionEnv)) throw new Error("SSH browser connection unavailable.");
				return { connection: host.env.connection, home: host.home };
			}
			if (ctx) return resolve(ctx);
			// A page can load new resources after the pane's original call and hold have ended.
			return runtime.value.host.root(
				async (root) => {
					const current = await browserScope(things, session, conversation, root, engine?.grantFor(session));
					if (!sameLocation(current, scope)) throw new Error("SSH location changed");
					return resolve(root);
				},
				BACKGROUND_CONTEXT,
				{ principal },
			);
		};
		self.open(
			async () => {
				const directory = process.env.PI_BROWSER_ACTION;
				const action = directory
					? await readAction(directory).catch(() => {
							console.warn("PI_BROWSER_ACTION is unreadable or unsupported. Extension actions are disabled.");
						})
					: undefined;
				engine = new BrowserEngine(
					join(runtime.value.dataDir, browserPlugin.name),
					chromium,
					undefined,
					action ?? undefined,
					video?.streaming,
				);
				return engine;
			},
			async (opened) => {
				video?.close();
				installer.stop();
				await opened.close();
			},
		);
	});
	host.serve(
		Browser,
		({ session }, _principal, _admitted, self) => {
			const things = self.get(Things, {});
			return {
				run: async ({ conversation, command, view }, ctx) => {
					const current = engine;
					if (!current) throw invalid("args", "Browser is not ready");
					const dispatch = async () => {
						const resolve = () =>
							browserScope(
								things,
								session,
								conversation,
								ctx,
								current.grantFor(session),
								["state", "share", "install", "returnToPane"].includes(command.action),
							);
						let scope = await resolve();
						if (
							command.action === "state" &&
							!command.video &&
							command.since !== undefined &&
							!command.pane &&
							view === undefined
						) {
							const change = current.waitForChange(scope, command.since, command.popupId, command.popupSince);
							if (change) {
								await change;
								// The wait is only a signal, never permission to send cached pixels.
								// Recheck live access, then dispatch with normal grant and SSH checks.
								scope = await resolve();
							}
						}
						if (!scope.machine) checkView(scope, command.action, view);
						try {
							if (command.action === "install") {
								if (scope.agent || scope.participant) throw new Error("Only the owner can install Chromium.");
								installer.start();
								return answer({ installation: installer.required });
							}
							const installation = installer.required;
							if (installation && command.action !== "share")
								return answer({
									installation: scope.participant ? "Ask the owner to install Chromium." : installation,
									canInstall: !scope.participant,
								});
							const principal = ctx.principal;
							if (command.action === "video") {
								if (
									!video ||
									principal?.kind !== "person" ||
									!principal.signIn ||
									scope.machine ||
									scope.participant ||
									scope.grant
								)
									throw new Error("Video requires a private owner pane.");
								const signIn = principal.signIn;
								const signIns = await ctx.get(SignIns, {});
								const ticket = await video.open(
									current,
									scope,
									command.tab,
									signIn,
									async (path) => (await signIns.urlToken({ signIn, path }, ctx)).url,
									() => videoAccess(session, conversation, principal),
								);
								return answer({ video: ticket });
							}
							const remote =
								command.action === "connect"
									? () => reach(session, conversation, scope, principal)
									: () => reach(session, conversation, scope, principal, ctx);
							const reply = await current.run(scope, command, remote, scope.machine ? view : undefined);
							if (command.action === "state" && view === undefined)
								video?.state(current, scope, reply, command.video);
							// View-bound feedback preflights check access, not a second frame stream.
							if (view !== undefined && reply.state) {
								reply.state.frame = undefined;
								reply.state.popup = undefined;
							}
							return answer(reply);
						} catch (error) {
							if (isChordError(error)) throw error;
							const reason = error instanceof Error ? error.message : "Browser action failed";
							throw invalid("args", reason, { message: messages.message("error", reason) });
						}
					};
					// Queue shared pane input before resolving access so a slower permission
					// lookup can't reorder two people's actions. Never queue a pause or revocation.
					if (
						!current.grantFor(session) ||
						ctx.principal?.kind !== "person" ||
						["state", "takeover", "resume", "share", "link", "diagnostics"].includes(command.action)
					)
						return dispatch();
					const key = `${session}:${conversation}`;
					const next = (inputs.get(key) ?? Promise.resolve()).then(dispatch);
					const tail = next.then(
						() => {},
						() => {},
					);
					inputs.set(key, tail);
					try {
						return await next;
					} finally {
						if (inputs.get(key) === tail) inputs.delete(key);
					}
				},
			};
		},
		{
			admit: ({ session }, principal, self) => {
				const answers = givesTo(self, session, callerOfPrincipal(principal));
				return self.derive([answers], ([given]) => (Object.hasOwn(given, session) ? present : absent));
			},
		},
	);
});
