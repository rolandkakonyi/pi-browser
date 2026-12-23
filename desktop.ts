import childProcess, { type ChildProcess } from "node:child_process";
import type { DesktopState } from "./protocol.ts";

// No automation connection: observe only whether the standalone browser process is running.
export class Desktop {
	state: DesktopState = "opening";
	private child?: ChildProcess;

	readonly conversation: string;
	readonly origin: string;

	constructor(conversation: string, origin: string) {
		this.conversation = conversation;
		this.origin = origin;
		if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY)
			throw new Error("Manual sign-in needs a graphical desktop on the Pi Roam server.");
	}

	open(executable: string, profile: string) {
		const child = childProcess.spawn(
			executable,
			[
				`--user-data-dir=${profile}`,
				"--no-first-run",
				"--no-default-browser-check",
				"--disable-background-mode",
				"--disable-extensions",
				"--disable-background-networking",
				// Use the same cookie store as Playwright's persistent Chromium profile.
				"--password-store=basic",
				"--use-mock-keychain",
				this.origin,
			],
			{ stdio: "ignore" },
		);
		this.child = child;
		child.once("spawn", () => {
			this.state = "open";
		});
		child.once("error", () => {
			this.state = "failed";
		});
		child.once("close", (code) => {
			this.child = undefined;
			this.state = code === 0 ? "closed" : "failed";
		});
	}

	stop() {
		this.child?.kill();
	}
}
