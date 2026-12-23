import { browserPlugin } from "./plugin.ts";

export const messages = browserPlugin.messages({
	en: {
		title: "Browser",
		tools: "Browser tools",
		note: "Control Chromium in this conversation. Private tabs share project sign-ins. Taking over pauses agent access for the entire project.",
		hidden: "Agents cannot control the browser.",
		denied:
			"Browser requires an owner-only session on This device or SSH, or a local browser shared with participants.",
		error: (reason: string) => reason,
		tool: (label: string) => label,
	},
});
