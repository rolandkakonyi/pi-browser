import { checkValue, defineFacet, type SessionId, Translations, uuidv7 } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import {
	CheckRow,
	ErrorLine,
	PublicIcon,
	plugin,
	useAction,
	useHeld,
	usePeople,
	useRegistry,
} from "@earendil-works/pi-roam/v1/web";
import { type SwitchLabel, switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { ConversationPicker } from "@earendil-works/pi-roam/v1/web/sessions";
import {
	type AttachReport,
	ComposerParts,
	SessionParts,
	type SidePartProps,
	sidePart,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useMemo, useState } from "react";
import { BROWSER_SWITCHES, Browser, BrowserToolsKind } from "./contract.ts";
import { feedback } from "./feedback.ts";
import { messages } from "./messages.ts";
import { BrowserPane } from "./pane.tsx";
import { browserPlugin } from "./plugin.ts";
import type { Annotation, Command, Reply } from "./protocol.ts";

const token = plugin(browserPlugin.name).sidePart<ConversationKey | undefined>("pane");
const labels = Object.fromEntries(
	BROWSER_SWITCHES.map((name) => [name, { label: messages.message("tool", name[0].toUpperCase() + name.slice(1)) }]),
) as Record<(typeof BROWSER_SWITCHES)[number], SwitchLabel>;

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	self.contribute(SessionParts, [
		sidePart({
			token,
			title: messages.message("title"),
			icon: PublicIcon,
			component: BrowserView,
			keepMounted: true,
			route: {
				parse: (segments) => {
					const [value] = segments;
					if (segments.length > 1 || (value !== undefined && checkValue(ConversationKey, value) !== undefined))
						return undefined;
					return { value: value as ConversationKey | undefined, inner: [] };
				},
				format: (value) => (value === undefined ? [] : [value]),
			},
		}),
	]);
	switchesPage(self, BrowserToolsKind, {
		makeRow: CheckRow,
		icon: PublicIcon,
		switches: BROWSER_SWITCHES,
		labels,
		title: messages.message("tools"),
		note: messages.message("note"),
		hiddenLine: messages.message("hidden"),
	});
});

function BrowserView({ session, conversation, route }: SidePartProps<ConversationKey | undefined>) {
	const active = route.value ?? conversation;
	return (
		<div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0, flex: 1, minWidth: 0 }}>
			<ConversationPicker session={session} value={active} onPick={route.go} />
			<Connected key={`${session}:${active}`} session={session} conversation={active} />
		</div>
	);
}

const none = [] as const;
function Connected({ session, conversation }: { session: SessionId; conversation: ConversationKey }) {
	const people = usePeople(session);
	const hold = useHeld(Browser, { session }, none);
	const browser = hold.kind === "ready" ? hold.held : undefined;
	const { overlap } = useAction(browser);
	const feed = useHeld(AgentConversation, { session, conversation }, none);
	const sender = feed.kind === "ready" ? feed.held : undefined;
	const submit = useAction(sender);
	const parts = useRegistry(ComposerParts);
	const files = parts?.get("pi.files.attach")?.value;
	const Attacher = files?.slot === "attach" ? files.component : undefined;
	const [upload, setUpload] = useState<AttachReport>({ kind: "loading" });
	const where = useMemo(() => ({ workspace: session, session, conversation }), [session, conversation]);
	if (!browser) {
		if (hold.kind === "loading") return null;
		return (
			<ErrorLine
				text={
					hold.kind === "failed"
						? hold.error
						: hold.kind === "unavailable"
							? (hold.why ?? "Browser unavailable")
							: undefined
				}
			/>
		);
	}
	const remote = browser.plain;
	async function run(command: Command, view?: string): Promise<Reply> {
		const result = await overlap((ctx) => remote.run({ conversation, command, view }, ctx));
		if (result.kind === "failed") throw new Error(result.error);
		const reply: Reply = JSON.parse(result.value.reply);
		if (reply.state) reply.state.frame = result.value.frame as Uint8Array<ArrayBuffer> | undefined;
		return reply;
	}
	async function send(annotations: Annotation[], message: string, view?: string) {
		const channel = sender?.can.send;
		if (!channel) throw new Error("You cannot send to this conversation.");
		if (!Attacher || upload.kind !== "attach")
			throw new Error(upload.kind === "none" ? upload.why : "File attachments are not available.");
		// Recheck the session before sharing captured content. A share may have changed since capture.
		async function recheck() {
			if (!view || !(await run({ action: "state" }, view)).state) throw new Error("Browser access changed.");
		}
		await recheck();
		const parts = await feedback(annotations, message, upload.attach);
		await recheck();
		const result = await submit.run((ctx) => channel.submit({ parts, whenBusy: "steer", requestId: uuidv7() }, ctx));
		if (result.kind !== "done")
			throw new Error(result.kind === "failed" ? result.error : "Sending feedback is already in progress.");
	}
	return (
		<>
			{Attacher && <Attacher where={where} report={setUpload} />}
			<BrowserPane
				run={run}
				send={send}
				nameOf={(id) =>
					people.kind === "ready"
						? people.rows.find((row) => row.party.kind === "person" && row.party.person === id)?.name
						: undefined
				}
			/>
		</>
	);
}
