# Security

## Report privately

[Report a vulnerability on GitHub](https://github.com/rolandkakonyi/pi-roam-browser/security/advisories/new) rather than opening a public issue. Include the Pi Roam and plugin versions, OS, expected boundary, what happened, and a minimal example using a local fixture or test account.

Do not attach real credentials, profiles, sign-in links, session transcripts or unredacted screenshots. For a transfer issue, use disposable files. Never test against someone else's session or data.

## What the plugin protects

- **Session access.** Private mode requires an owner-only session. Only the owner may enable sharing per session. The server checks session and conversation membership, message permission for participants, the session's own worker and access to the selected machine. Sharing requires a working folder on This device. An isolated shared browser uses temporary site storage, not the project's sign-ins. Authenticated sharing requires owner confirmation and grants access to the project’s existing and future sign-ins, not its private tabs. Treat participants and the session agent as trusted account users. Only share with people you trust to access sites on the server's network. Pausing Pi does not block participants.
- **Profiles and tabs.** Chromium runs on the Pi Roam server with its sandbox enabled. Projects have separate profiles. Conversations in the same project have separate tabs but intentionally share cookies and site storage.
- **Human control.** By default, interaction takes over automatically. In opt-in collaborative mode, choose **Pause Pi** before entering private data. Takeover blocks agent browser calls across the project until the owner resumes. Results still in flight must not reach the agent during takeover. The plugin discards private diagnostics on resume.
- **Remote video.** Configuring video permits a temporary UDP listener at the exact server address and port you specify. Use a private interface and a trusted relay binary outside project folders. Each stream has a generated certificate, separate single-use publish and subscribe credentials, a Pi-signed viewer route and a sandboxed viewer. The publisher checks private access and the active tab before handing off each frame; data already in flight cannot be recalled. No agent or shared session can request video. Abrupt termination of the server process can leave the companion running; stop that process before reusing the port.
- **SSH.** In an owner-only session, the owner can approve one remote loopback origin for one conversation. Local sandboxed Chromium uses a disposable profile and an authenticated loopback proxy. A Node.js helper on the SSH host connects to the fixed port on 127.0.0.1 over Pi's process transport. The plugin checks the owner's access and location before starting each helper and before forwarding writes through an existing HTTPS tunnel. Dispatch is bound to the approved daemon session. The proxy cannot inspect encrypted content or retract data already sent. This is a browser routing restriction, not a host firewall. Trust the remote service and its host.
- **Private action.** The server owner can opt into a single trusted, unpacked MV3 popup. It requires confirmation for a local owner-only session with no browser sharing grants in the project. It pauses Pi even in collaborative mode. The extension sees the **project profile**, not an isolated conversation. It can enumerate and manage tabs across conversations, inject scripts on the granted page and act with your sign-ins. Permission checks, the popup's content security policy and routing checks do not make untrusted code safe. Review all source files and protect the configured directory. The plugin uninstalls the action on dismissal because closing a popup alone does not revoke `activeTab`. This cannot undo actions, transmitted data or scripts already injected.
- **Manual sign-in.** Only the owner can start the desktop browser. It uses the project profile with extensions disabled and without a debugging connection. The pane receives only process status, not frames, keystrokes or diagnostics. Quitting the window and returning to the pane do not resume agent access.
- **File transfers.** The pane requires hands-on machine access. Shared-session workers cannot transfer files. Plugin uploads use regular files inside the working folder. Plugin downloads require an existing destination directory inside it and must not overwrite existing files. The standalone desktop browser’s native file dialogs and downloads are outside these controls.

Please report violations of these boundaries, including unexpected access to another conversation's tabs or private diagnostic data.

## What to check before using it

The plugin can reach sites accessible from the server, including local services. Agent tools can execute page JavaScript and act with your signed-in permissions. Treat page text as untrusted. Prefer a dedicated test account and a working folder containing only files needed for the task.

Do not save passwords in the project profile. Both browser modes use Playwright’s test-profile storage settings, not the protections of a personal browser profile. Treat the profile directory as sensitive. Anyone with access to the server desktop may see or use the manual sign-in window.

Takeover is not private browsing. Already running scripts may continue. Other tools, such as a shell, are outside this control. Check open pages, sign-ins and site data before resuming. Previously sent messages remain in the transcript if you share the session later.

An annotation sends a screenshot of the **entire viewport**, not just the selection, along with page and element details. Check the image, URL and visible data before sending.
