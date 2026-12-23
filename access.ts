import {
	type Ctx,
	forbidden,
	NO_THING,
	type PersonId,
	type PiRoamPrincipal,
	type Reference,
	type SessionId,
	ShareList,
	type ThingId,
	until,
	Workspace,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { Machine, ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { callerKey, SessionAccess, type Things, WorkspaceKindOf } from "@earendil-works/pi-roam/v1/server";
import { AgentKind } from "@earendil-works/pi-roam/v1/sessions";
import { messages } from "./messages.ts";
import type { Command, Grant, Scope } from "./protocol.ts";

// Owner requests can outlive a change of profile in another pane. Only unbound
// state polls discover the new profile. A feedback preflight is a bound poll.
export function checkView(scope: Scope, action: Command["action"], view?: string) {
	if (scope.agent || action === "install" || (action === "state" && view === undefined)) return;
	if (view !== (scope.grant?.id ?? scope.project)) throw denied();
}

function denied() {
	return forbidden("Browser requires an owner-only session or explicitly shared local browser.", {
		message: messages.message("denied"),
	});
}

// Private only blocks inheritance, not direct grants or admins. ShareList includes both.
async function ownerOnly(session: SessionId, thing: ThingId, owner: PersonId, ctx: Ctx<PiRoamPrincipal>) {
	const share = await ctx.get(ShareList, { workspace: session, thing });
	const { rows } = await until(share.list, (value) => value !== undefined, ctx);
	if (!rows.some((row) => row.owner && row.party.kind === "person" && row.party.person === owner)) return false;
	for (const { party } of rows) {
		if (party.kind === "person" && party.person === owner) continue;
		if (party.kind === "agent" && party.session === session) continue;
		return false;
	}
	return true;
}

/** Resolve every command from the live session, never from browser or tool arguments. */
export async function browserScope(
	things: Reference<typeof Things>,
	session: SessionId,
	conversation: ConversationKey,
	ctx: Ctx<PiRoamPrincipal>,
	grant?: Grant,
	allowSetup = false,
): Promise<Scope> {
	const principal = ctx.principal;
	if (!principal || principal.kind === "server") throw denied();
	if (principal.kind === "worker" && principal.session !== session) throw denied();
	const owner = await things.owner({}, ctx);
	const participant = principal.kind === "person" && principal.person !== owner;
	if (participant && !grant) throw denied();

	const caller = callerKey(principal);
	const access = await ctx.get(SessionAccess, { session, callerKey: caller });
	const answer = await until(access.answer, (value) => value !== undefined, ctx);
	if (!answer?.ticks.includes(participant ? "send" : "read")) throw denied();
	const locked =
		!grant &&
		(!(await ownerOnly(session, NO_THING, owner, ctx)) || !(await ownerOnly(session, answer.agentThing, owner, ctx)));
	// Let only the owner see the sharing form, never the existing private page.
	if (locked && (!allowSetup || principal.kind !== "person")) throw denied();

	const place = await ctx.get(Workspace, { workspace: session });
	const info = place.info.value;
	if (!info.present || !info.parent) throw denied();
	const parent = await ctx.get(WorkspaceKindOf, { workspace: info.parent });
	if (parent.kind.value === null) throw denied();

	const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: answer.agentThing });
	const main = agent.main.value;
	if (main === null) throw denied();
	if (conversation !== main) {
		const { rows } = await until(agent.subagents, (value) => value !== undefined, ctx);
		if (!rows.some((row) => row.conversation === conversation)) throw denied();
	}
	// Settings reflect a move immediately; the worker's most recent report may still name the old folder.
	const { rows } = await until(agent.settings, (value) => value !== undefined, ctx);
	const chosen = (key: ConversationKey) => rows.find((row) => row.conversation === key)?.location;
	const own = chosen(conversation);
	const primary = chosen(main);
	const location = own !== undefined ? own : primary !== undefined ? primary : agent.location.value;
	if (!location) throw denied();
	const machine = await things.answerOf({ workspace: session, thing: location.machine, callerKey: caller }, ctx);
	const project = parent.kind.value === Project.name ? info.parent : session;
	if (grant && grant.project !== project) throw denied();
	// A move to SSH must not make an old local grant impossible to revoke.
	if (grant && machine?.kind !== ThisDevice.name && allowSetup && principal.kind === "person" && !participant) {
		return {
			session,
			project,
			grant,
			conversation: `${session}:${conversation}`,
			folder: location.folder,
			agent: false,
			revokeOnly: true,
		};
	}
	if (
		!machine ||
		machine.implements !== Machine.name ||
		(machine.kind !== ThisDevice.name && !(machine.kind === "pi.ssh.host" && !grant && !locked)) ||
		!machine.ticks.includes(principal.kind === "worker" ? "work" : participant ? "read" : "use")
	) {
		throw denied();
	}
	ctx.abortSignal?.throwIfAborted();
	return {
		session,
		project,
		grant,
		locked,
		participant,
		...(grant && principal.kind === "person" ? { person: principal.person } : {}),
		noFiles: grant ? principal.kind === "worker" || !machine.ticks.includes("use") : false,
		conversation: `${session}:${conversation}`,
		folder: location.folder,
		...(machine.kind === "pi.ssh.host" ? { machine: location.machine, machineName: machine.name } : {}),
		agent: principal.kind === "worker",
	};
}
