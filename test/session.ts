import { BACKGROUND_CONTEXT as context, SIGN_IN_STORAGE } from "@earendil-works/pi-roam/v1";
import { CodingApp, Project } from "@earendil-works/pi-roam/v1/coding";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	ids,
	owner,
	type PagePerson,
	type TestServer,
	targetPath,
	testModelProvider,
} from "@earendil-works/pi-roam/v1/testing";
import type { Browser } from "playwright";

// Only the model is scripted. Its calls go through code mode, the session worker and the plugin's server facet.
export async function session(server: TestServer, url: string, piece: string[] = [], pair = false) {
	const user = await owner(server, context);
	const by = { kind: "person", person: user.person } as const;
	const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	const evaluate = callAnswer("codemode", {
		code: `return await tools.rolandkakonyi__browser__tools__evaluate({script:"fetch('/probe').then(r => r.ok)"})`,
	});
	const provider = await testModelProvider(
		server,
		{
			workspace: pi,
			by: user,
			script: [
				callAnswer("codemode", {
					code: `return await tools.rolandkakonyi__browser__tools__navigate({url:${JSON.stringify(url)}})`,
				}),
				"Navigation complete",
				evaluate,
				"First attempt complete",
				evaluate,
				"Second attempt complete",
				"Feedback received",
			],
		},
		context,
	);
	const token = await tokenFor(server, user);
	return server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const { workspace: project } = await makeWorkspace(
			things,
			Project,
			{ workspace: pi, name: "Test project", input: { folder: server.home, private: true }, by },
			ctx,
		);
		const create = async () => {
			const { workspace } = await makeWorkspace(
				things,
				SessionWorkspace,
				{
					workspace: project,
					name: "Test session",
					input: { shared: false, model: { provider, model: ids.model("faux-1"), thinking: "off" } },
					by,
				},
				ctx,
			);
			return {
				token,
				workspace,
				path: targetPath(
					[pi, project, workspace],
					{ kind: "workspace", workspace },
					{ kind: "app", app: CodingApp },
					piece,
				),
			};
		};
		return { ...(await create()), second: pair ? await create() : undefined };
	}, context);
}

export async function tokenFor(server: TestServer, user: PagePerson) {
	const { token } = await server.host.root(
		async (ctx) =>
			(await ctx.get(SignIns, {})).issue(
				{
					person: user.person,
					name: user.name,
					provider: "test",
					subject: user.person,
					label: "browser test",
					kind: "browser",
				},
				ctx,
			),
		context,
	);
	return token;
}

export async function openSession(
	server: TestServer,
	browser: Browser,
	token: string,
	path: string,
	deviceScaleFactor = 1,
) {
	const origin = `http://127.0.0.1:${server.port}`;
	const page = await browser.newPage({
		deviceScaleFactor,
		viewport: { width: 1600, height: 1000 },
		storageState: {
			cookies: [],
			origins: [{ origin, localStorage: [{ name: SIGN_IN_STORAGE, value: token }] }],
		},
	});
	page.setDefaultTimeout(15_000);
	await page.goto(origin + path);
	return page;
}
