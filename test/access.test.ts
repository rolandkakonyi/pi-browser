import assert from "node:assert/strict";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	type SessionId,
	sessionOf,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { callerKey, makeWorkspace, SessionAccess, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ids, owner, person, ROOT_CONVERSATION, testServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { browserScope, checkView } from "../access.ts";
import type { Grant } from "../protocol.ts";
import { localServer } from "./plugin-root.ts";

it("binds access to the owner's session and checks effective sharing on each call", async (t) => {
	const server = await testServer(localServer, context);
	t.after(() => server.close(context));
	const user = await owner(server, context);
	const by = { kind: "person", person: user.person } as const;
	const things = await server.host.get(Things, {}, context);
	t.after(() => things.release());
	const pi = await things.pi({}, context);
	const project = await makeWorkspace(
		things,
		Project,
		{
			workspace: pi,
			name: "Web",
			input: { folder: server.home },
			by,
		},
		context,
	);
	async function createSession(workspace: WorkspaceId, shared: boolean) {
		const made = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace,
				name: "Test",
				input: { shared },
				by,
			},
			context,
		);
		return sessionOf(made.workspace);
	}
	const session = await createSession(project.workspace, true);
	const worker = { kind: "worker", session } as const;
	const scope = (principal: PiRoamPrincipal, at: SessionId = session, conversation = ROOT_CONVERSATION) =>
		server.host.root((ctx) => browserScope(things, at, conversation, ctx), context, { principal });
	const expected = {
		session,
		grant: undefined,
		locked: false,
		participant: false,
		noFiles: false,
		project: project.workspace,
		folder: server.home,
		conversation: `${session}:${ROOT_CONVERSATION}`,
		agent: false,
	};
	assert.deepEqual(await scope(user), expected);
	assert.deepEqual(await scope(worker), { ...expected, agent: true });
	const denied = /owner-only session/;
	// Exercise machine classification against the real session and shares, without an SSH target.
	function asMachine(principal: PiRoamPrincipal, kind: string, ticks: string[], share?: Grant) {
		const classified = new Proxy(things, {
			get(target, property) {
				if (property !== "answerOf") return Reflect.get(target, property, target);
				return async (...args: Parameters<typeof things.answerOf>) => {
					const answer = await target.answerOf(...args);
					return answer && { ...answer, kind, ticks, name: "Synthetic SSH" };
				};
			},
		});
		return server.host.root(
			(ctx) => browserScope(classified, session, ROOT_CONVERSATION, ctx, share, !!share),
			context,
			{
				principal,
			},
		);
	}
	const ssh = "pi.ssh.host";
	const remote = await asMachine(user, ssh, ["use"]);
	assert.ok(remote.machine);
	assert.equal(remote.machineName, "Synthetic SSH");
	assert.deepEqual(await asMachine(worker, ssh, ["work"]), { ...remote, agent: true });
	await assert.rejects(asMachine(user, ssh, ["work"]), denied);
	await assert.rejects(asMachine(worker, ssh, ["use"]), denied);
	await assert.rejects(asMachine(user, "pi.radius.machine", ["use"]), denied);
	const sub = ids.conversation("2");
	await assert.rejects(scope(user, session, sub), denied);
	const agentThing = await server.host.root(
		async (ctx) => {
			const access = await ctx.get(SessionAccess, { session, callerKey: callerKey(worker) });
			const thing = access.answer.value?.agentThing;
			assert.ok(thing);
			const agent = await ctx.get(AgentKind.contract, { workspace: session, thing });
			await withTicks(agent, "spawn")!.addAgent({ conversation: sub, name: "Reviewer" }, ctx);
			return thing;
		},
		context,
		{ principal: worker },
	);
	assert.deepEqual(await scope(worker, session, sub), { ...expected, agent: true, conversation: `${session}:${sub}` });
	await server.host.root(
		async (ctx) => {
			const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: agentThing });
			await withTicks(agent, "archive")!.archiveAgent({ conversation: sub, archived: true }, ctx);
		},
		context,
		{ principal: user },
	);
	await assert.rejects(scope(worker, session, sub), denied);
	assert.deepEqual(await scope(worker), { ...expected, agent: true });
	await assert.rejects(scope({ kind: "server" }), denied);
	const other = await createSession(pi, false);
	assert.equal((await scope(user, other)).project, other);
	await assert.rejects(scope(worker, other), denied);

	const store = await thingsStore(server.host, context);
	const external = { workspace: session, party: { kind: "agent", session: other } as const, thing: agentThing };
	await store.setRole({ ...external, role: "viewer", source: by, by }, context);
	await assert.rejects(scope(worker), denied);
	await store.unsetRole(external, context);
	assert.deepEqual(await scope(worker), { ...expected, agent: true });

	const guest = await person(server, { name: "Guest", in: [project.workspace], role: "viewer" }, context);
	await assert.rejects(scope(user), denied);
	await assert.rejects(scope(guest), denied);
	await assert.rejects(asMachine(user, ssh, ["use"]), denied);
	await assert.rejects(asMachine(worker, ssh, ["work"]), denied);
	await assert.rejects(asMachine(guest, ssh, ["use"]), denied);
	await assert.rejects(scope(worker), denied);
	const privateSession = await createSession(project.workspace, false);
	assert.equal((await scope(user, privateSession)).project, project.workspace);
	await person(server, { name: "Editor", in: [privateSession] }, context);
	await assert.rejects(scope(user, privateSession), denied);
	const grant = { id: "test", mode: "isolated", project: project.workspace } as const;
	const moved = await asMachine(user, ssh, ["use"], grant);
	assert.equal(moved.revokeOnly, true);
	assert.equal(moved.machine, undefined);
	await assert.rejects(asMachine(worker, ssh, ["work"], grant), denied);
	const access = (principal: PiRoamPrincipal, share?: typeof grant) =>
		server.host.root((ctx) => browserScope(things, session, ROOT_CONVERSATION, ctx, share, true), context, {
			principal,
		});
	assert.equal((await access(user)).locked, true);
	await assert.rejects(access(worker), denied);
	await assert.rejects(access(guest, grant), denied);
	const participant = await person(server, { name: "Participant", in: [session], role: "participant" }, context);
	await assert.rejects(access(participant), denied);
	assert.deepEqual(await access(participant, grant), {
		...expected,
		grant,
		person: participant.person,
		participant: true,
		noFiles: true,
	});
	assert.equal((await access(worker, grant)).noFiles, true);
	const shared = await access(user, grant);
	assert.equal(shared.noFiles, false);
	checkView(shared, "state");
	checkView(shared, "type", grant.id);
	for (const action of ["state", "upload", "type", "share"] as const) {
		assert.throws(() => checkView(shared, action, project.workspace), denied);
		assert.throws(() => checkView(expected, action, grant.id), denied);
	}
});
