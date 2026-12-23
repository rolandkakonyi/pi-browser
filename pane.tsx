import {
	AddIcon,
	ChevronLeftIcon,
	ChevronRightIcon,
	CloseIcon,
	CodeIcon,
	ComputerIcon,
	DrawIcon,
	RefreshIcon,
	SearchIcon,
	UploadFileIcon,
} from "@earendil-works/pi-roam/v1/web";
import { type KeyboardEvent, type RefObject, useEffect, useEffectEvent, useRef, useState } from "react";
import styles from "./pane.module.css";
import {
	type Annotation,
	type BrowserState,
	type DesktopState,
	type Panel,
	type PopupFrame,
	siteOrigin,
} from "./protocol.ts";
import { bounds, Screen } from "./screen.tsx";
import { BrowserSharing } from "./sharing.tsx";
import { type Action, activeUrl, type Run, useBrowser } from "./use-browser.ts";

type BrowserProps = {
	nameOf?: (id: string) => string | undefined;
	run: Run;
	send: (annotations: Annotation[], message: string, view?: string) => Promise<void>;
};
type Note = { id: number; tab: string; annotation: Annotation };
type Tool = "annotate" | "desktop" | "files" | "elements" | Panel;

function target(value: string) {
	if (/^(https?:\/\/|about:blank$)/i.test(value)) return value;
	return /^(localhost|127\.0\.0\.1|\[::1\])(?:[:/?#]|$)/i.test(value) ? `http://${value}` : `https://${value}`;
}

function ActionPopup({ frame, act, name }: { frame: PopupFrame; act: Action; name: string }) {
	const image = useRef<HTMLImageElement>(null);
	const popup = frame.id;
	// Losing the view can revoke the RPC itself. The server also expires
	// unwatched popups and closes them on sharing or location changes.
	const dismiss = useEffectEvent(() => act({ action: "dismissPopup", popup }, undefined, () => {}));
	useEffect(() => {
		// The owner may have moved on to another input while Chromium was loading.
		if (document.hidden || document.activeElement !== document.body) {
			dismiss();
			return;
		}
		image.current?.focus();
		function outside(event: PointerEvent) {
			if (event.target !== image.current) dismiss();
		}
		document.addEventListener("pointerdown", outside, true);
		document.addEventListener("visibilitychange", dismiss);
		window.addEventListener("blur", dismiss);
		return () => {
			document.removeEventListener("pointerdown", outside, true);
			document.removeEventListener("visibilitychange", dismiss);
			window.removeEventListener("blur", dismiss);
			dismiss();
		};
	}, []);
	return (
		<img
			ref={image}
			className={styles.popup}
			width={frame.width}
			alt={name}
			draggable={false}
			tabIndex={-1}
			src={`data:image/jpeg;base64,${frame.jpeg}`}
			onClick={(event) => {
				const element = event.currentTarget;
				const box = element.getBoundingClientRect();
				act({
					action: "popupClick",
					popup,
					x: ((event.clientX - box.left) * frame.width) / box.width,
					y: ((event.clientY - box.top) * frame.height) / box.height,
				});
			}}
			onKeyDown={(event) => {
				event.preventDefault();
				event.stopPropagation();
				if (event.key === "Escape") act({ action: "dismissPopup", popup });
				else if (!event.metaKey && !event.altKey && !event.ctrlKey && !event.nativeEvent.isComposing)
					act({ action: "popupKey", popup, key: event.key });
			}}
		/>
	);
}

function ActionButton({ state, act, tab }: { state: BrowserState; act: Action; tab: BrowserState["tabs"][number] }) {
	const [confirm, setConfirm] = useState(false);
	const action = state.toolbar!;
	const origin = siteOrigin(tab.url);
	return (
		<>
			<button
				type="button"
				title={`${action.name} · pauses Pi`}
				disabled={origin === "about:blank" || !!state.popup}
				aria-expanded={confirm || !!state.popup}
				onClick={() => setConfirm(!confirm)}
			>
				Action
			</button>
			{confirm && (
				<div className={`${styles.popup} ${styles.consent}`}>
					<strong>
						{action.name} {action.version}
					</strong>
					<p>
						Only open code you trust. It can read and change the signed-in page at <bdi>{origin}</bdi>, see and
						manage other project tabs, and send data elsewhere. Separate windows don’t isolate permissions.
					</p>
					<p>Pi pauses across the project until Resume. Page changes may then be visible to Pi.</p>
					<button type="button" onClick={() => setConfirm(false)}>
						Cancel
					</button>
					<button
						type="button"
						className={styles.primary}
						onClick={() => {
							setConfirm(false);
							act({ action: "openPopup", tab: tab.id, url: tab.url, confirmAction: action.id });
						}}
					>
						Pause Pi and open action
					</button>
				</div>
			)}
			{state.popup?.jpeg && <ActionPopup key={state.popup.id} name={action.name} frame={state.popup} act={act} />}
		</>
	);
}

function Navigation({
	connecting,
	state,
	act,
	address,
}: {
	state: BrowserState;
	act: Action;
	address: RefObject<HTMLInputElement | null>;
	connecting: boolean;
}) {
	const tab = state.tabs.find((t) => t.id === state.active);
	const [draft, setDraft] = useState<string>();
	return (
		<>
			<div className={styles.tabs}>
				{state.tabs.map((t) => (
					<div key={t.id} data-active={t.id === state.active}>
						<button
							type="button"
							title={t.url}
							aria-current={t.id === state.active}
							onClick={() => act({ action: "switch", tab: t.id })}
						>
							{t.title || (t.url === "about:blank" ? "New tab" : t.url)}
						</button>
						<button
							type="button"
							aria-label={`Close ${t.title || "tab"}`}
							onClick={() => act({ action: "close", tab: t.id })}
						>
							<CloseIcon size={14} />
						</button>
					</div>
				))}
				<button type="button" title="New tab" aria-label="New tab" onClick={() => act({ action: "new" })}>
					<AddIcon />
				</button>
			</div>
			<form
				className={styles.bar}
				onSubmit={(e) => {
					e.preventDefault();
					const url = draft?.trim();
					if (url) act({ action: tab ? "navigate" : "new", url: target(url) }, () => setDraft(undefined));
				}}
			>
				<button
					type="button"
					disabled={!tab}
					title="Back"
					aria-label="Back"
					onClick={() => act({ action: "back" })}
				>
					<ChevronLeftIcon />
				</button>
				<button
					type="button"
					disabled={!tab}
					title="Forward"
					aria-label="Forward"
					onClick={() => act({ action: "forward" })}
				>
					<ChevronRightIcon />
				</button>
				<button
					type="button"
					disabled={!tab}
					title="Reload"
					aria-label="Reload"
					onClick={() => act({ action: "reload" })}
				>
					<RefreshIcon size={17} />
				</button>
				<input
					aria-label="Address"
					ref={address}
					placeholder="Enter a URL"
					autoComplete="off"
					spellCheck={false}
					inputMode="url"
					value={draft ?? (tab?.url === "about:blank" ? "" : (tab?.url ?? ""))}
					onChange={(e) => setDraft(e.target.value)}
					onFocus={(e) => {
						e.target.select();
						if (!state.collaborative) act({ action: "takeover" });
					}}
					onKeyDown={(e) => {
						if (e.key === "Escape") {
							setDraft(undefined);
							e.currentTarget.blur();
						}
					}}
				/>
				<button type="submit" disabled={!draft?.trim()}>
					Go
				</button>
				{!connecting && state.toolbar && tab && (
					<ActionButton key={`${state.toolbar.id}:${tab.url}`} tab={tab} state={state} act={act} />
				)}
			</form>
		</>
	);
}

function Connect({
	machine,
	name,
	paused,
	run,
	fail,
}: {
	machine: string;
	name: string;
	paused?: boolean;
	run: Run;
	fail: (message: string) => void;
}) {
	const [waiting, setWaiting] = useState(false);
	return (
		<form
			className={styles.empty}
			onSubmit={async (event) => {
				event.preventDefault();
				const origin = String(new window.FormData(event.currentTarget).get("origin")).trim();
				setWaiting(true);
				fail("");
				try {
					await run({ action: "connect", machine, origin });
				} catch (error) {
					fail(String(error));
				} finally {
					setWaiting(false);
				}
			}}
		>
			<strong>Connect to {name} over SSH</strong>
			<span>
				Allow this conversation to browse one service on the SSH host. This runs a Node.js helper there and opens a
				temporary Chromium profile here. Pi stays paused until you resume.
			</span>
			<div className={styles.row}>
				<input
					aria-label="Remote origin"
					type="url"
					name="origin"
					placeholder="http://localhost:3000"
					required
					autoComplete="off"
				/>
				<button type="submit" className={styles.primary} disabled={waiting}>
					{waiting ? "Connecting…" : "Connect"}
				</button>
			</div>
			{paused && (
				<button
					type="button"
					disabled={waiting}
					onClick={() => void run({ action: "resume" }).catch((error) => fail(String(error)))}
				>
					Resume Pi
				</button>
			)}
		</form>
	);
}

function ManualSignIn({
	url,
	act,
	close,
	fail,
}: {
	url?: string;
	act: Action;
	close: () => void;
	fail: (message: string) => void;
}) {
	const origin = siteOrigin(url);
	const [opening, setOpening] = useState(false);
	return (
		<div className={styles.panel}>
			<p>
				Open <strong>{origin === "about:blank" ? "a blank tab" : origin}</strong> on the Pi Roam server’s desktop
				without automation?
			</p>
			<p>
				This closes all browser tabs across this project. Save your work first. Pi stays paused. Use a test account
				and don’t save passwords.
			</p>
			<div className={styles.row}>
				<button type="button" disabled={opening} onClick={close}>
					Cancel
				</button>
				<button
					type="button"
					className={styles.primary}
					disabled={opening}
					onClick={() => {
						setOpening(true);
						act({ action: "desktop", origin }, close, (reason) => {
							setOpening(false);
							fail(String(reason));
						});
					}}
				>
					{opening ? "Opening…" : "Close tabs and open Chromium"}
				</button>
			</div>
		</div>
	);
}

function DesktopSignIn({ status, act, fail }: { status: DesktopState; act: Action; fail: (message: string) => void }) {
	const [returning, setReturning] = useState(false);
	const finished = status === "closed" || status === "failed";
	return (
		<div className={styles.empty}>
			<ComputerIcon size={28} />
			<strong>Manual sign-in · Pi paused</strong>
			{status === "opening" && <span>Opening Chromium…</span>}
			{status === "open" && (
				<span>
					Sign in on the Pi Roam server’s desktop, then quit Chromium (⌘Q on Mac). The pane won’t see your screen
					or keystrokes.
				</span>
			)}
			{status === "failed" && (
				<span>Chromium couldn’t start or exited unexpectedly. Check that the server has a graphical desktop.</span>
			)}
			{finished && (
				<>
					<span>
						Review the site in the pane before you resume Pi. Persistent sign-ins are shared across this project.
					</span>
					<button
						type="button"
						className={styles.primary}
						disabled={returning}
						onClick={() => {
							setReturning(true);
							act({ action: "returnToPane" }, undefined, (reason) => {
								setReturning(false);
								fail(String(reason));
							});
						}}
					>
						{returning ? "Returning…" : "Return to pane"}
					</button>
				</>
			)}
		</div>
	);
}

function FindBar({ act, close }: { act: Action; close: () => void }) {
	const input = useRef<HTMLInputElement>(null);
	const [found, setFound] = useState(true);
	useEffect(() => {
		input.current?.focus();
	}, []);
	function search(backwards = false) {
		const query = input.current?.value;
		if (query) act({ action: "find", query, backwards }, (reply) => setFound(reply.result === true));
	}
	return (
		<form
			className={styles.row}
			onSubmit={(e) => {
				e.preventDefault();
				search();
			}}
		>
			<input
				ref={input}
				aria-label="Find in page"
				type="text"
				placeholder="Find in page"
				maxLength={4096}
				onChange={() => setFound(true)}
				onKeyDown={(e) => {
					if (e.key === "Escape") {
						e.preventDefault();
						e.stopPropagation();
						close();
					}
					if (e.key === "Enter" && e.shiftKey) {
						e.preventDefault();
						search(true);
					}
				}}
			/>
			{!found && <output>No match</output>}
			<button type="button" aria-label="Previous match" onClick={() => search(true)}>
				<ChevronLeftIcon />
			</button>
			<button type="submit" aria-label="Next match">
				<ChevronRightIcon />
			</button>
			<button type="button" aria-label="Close find" onClick={close}>
				<CloseIcon />
			</button>
		</form>
	);
}

const presets = { Desktop: [1280, 800], Tablet: [768, 1024], Mobile: [390, 844] };
function Responsive({ state, act }: { state: BrowserState; act: Action }) {
	const { width, height } = state.viewport;
	return (
		<form
			className={styles.row}
			onSubmit={(event) => {
				event.preventDefault();
				const data = new window.FormData(event.currentTarget);
				act({ action: "resize", width: Number(data.get("width")), height: Number(data.get("height")) });
			}}
		>
			<button type="button" aria-pressed={state.fitPane} onClick={() => act({ action: "fit" })}>
				Fit pane
			</button>
			{Object.entries(presets).map(([name, [w, h]]) => (
				<button
					type="button"
					key={name}
					aria-pressed={!state.fitPane && width === w && height === h}
					onClick={() => act({ action: "resize", width: w, height: h })}
				>
					{name}
				</button>
			))}
			<input type="number" min="100" max="4096" required aria-label="Width" name="width" defaultValue={width} />×
			<input type="number" min="100" max="4096" required aria-label="Height" name="height" defaultValue={height} />
			<button type="submit">Apply</button>
			<button type="button" onClick={() => act({ action: "resize", width: height, height: width })}>
				Rotate
			</button>
		</form>
	);
}

function Files({ act, state }: { act: Action; state: BrowserState }) {
	const [direction, setDirection] = useState<"upload" | "download">("upload");
	const [success, setSuccess] = useState(false);
	return (
		<form
			className={styles.row}
			onChange={() => setSuccess(false)}
			onSubmit={(e) => {
				e.preventDefault();
				const data = new window.FormData(e.currentTarget);
				act(
					{
						action: direction,
						target: { tab: state.active, url: activeUrl(state) ?? "" },
						selector: String(data.get("selector")),
						path: String(data.get("path")),
					},
					() => setSuccess(true),
				);
			}}
		>
			<select
				aria-label="Transfer direction"
				value={direction}
				onChange={(e) => setDirection(e.target.value === "download" ? "download" : "upload")}
			>
				<option value="upload">Upload</option>
				<option value="download">Download</option>
			</select>
			<input
				required
				aria-label="Selector"
				name="selector"
				placeholder={direction === "upload" ? "File input selector" : "Download link selector"}
			/>
			<input required aria-label="Project path" name="path" placeholder="Project-relative path" />
			<button type="submit">Transfer</button>
			{success && <span>Done</span>}
		</form>
	);
}

function Pin({
	note,
	index,
	state,
	edit,
	selected,
}: {
	note: Note;
	index: number;
	state: BrowserState;
	edit: () => void;
	selected: boolean;
}) {
	const { region, scroll, url, viewport, comment } = note.annotation;
	if (
		note.tab !== state.active ||
		activeUrl(state) !== url ||
		viewport.width !== state.viewport.width ||
		viewport.height !== state.viewport.height
	)
		return null;
	const x = region.x + (scroll?.x ?? 0) - (state.scroll?.x ?? 0);
	const y = region.y + (scroll?.y ?? 0) - (state.scroll?.y ?? 0);
	return (
		<div className={styles.anchor} data-selected={selected} style={bounds({ ...region, x, y }, viewport)}>
			<button type="button" title={comment} aria-label={`Edit comment ${index}`} onClick={edit}>
				{index}
			</button>
		</div>
	);
}

export function BrowserPane({ run, send, nameOf }: BrowserProps) {
	const browser = useBrowser(run);
	// A sharing boundary must not carry over private notes, menu targets or form drafts.
	return (
		<Pane
			key={browser.sharing?.locked ? "locked" : browser.view}
			browser={browser}
			run={browser.run}
			nameOf={nameOf}
			send={send}
		/>
	);
}

function Pane({ browser, run, send, nameOf }: BrowserProps & { browser: ReturnType<typeof useBrowser> }) {
	const {
		pane,
		pendingSize,
		state,
		sharing,
		canInstall,
		installation,
		installing,
		install,
		act,
		clip,
		error,
		setError,
		connectionError,
	} = browser;
	const owner = sharing?.owner !== false;
	const sharingControl = sharing && <BrowserSharing sharing={sharing} run={run} fail={setError} />;
	const [tool, setTool] = useState<Tool>();
	const [output, setOutput] = useState<{ tab: string; tool: Tool; text: string }>();
	const active = state?.active ?? "";
	const display = output && output.tab === active && output.tool === tool ? output.text : "";
	const [responsive, setResponsive] = useState(false);
	const address = useRef<HTMLInputElement>(null);
	const [searching, setSearching] = useState(false);
	function find() {
		setSearching(true);
		if (!state?.collaborative) act({ action: "takeover" });
		pane.current?.querySelector<HTMLInputElement>('input[aria-label="Find in page"]')?.select();
	}
	function closeFind() {
		setSearching(false);
		pane.current?.querySelector<HTMLElement>('[role="application"]')?.focus();
	}
	function shortcut(e: KeyboardEvent) {
		if (!state || state.desktop || state.popup || e.nativeEvent.isComposing || e.shiftKey) return;
		const key = e.key.toLowerCase();
		const primary = e.metaKey || e.ctrlKey;
		if (primary && !e.altKey && key === "l") address.current?.select();
		else if (primary && !e.altKey && key === "f") find();
		else if (primary && !e.altKey && key === "t") act({ action: "new" });
		else if (primary && !e.altKey && key === "w" && active) act({ action: "close", tab: active });
		else if (active && ((primary && key === "r") || e.key === "F5")) act({ action: "reload" });
		else if (active && ((e.altKey && key === "arrowleft") || (e.metaKey && key === "["))) act({ action: "back" });
		else if (active && ((e.altKey && key === "arrowright") || (e.metaKey && key === "]"))) act({ action: "forward" });
		else return;
		e.preventDefault();
		e.stopPropagation();
	}
	const [notes, setNotes] = useState<Note[]>([]);
	const [draft, setDraft] = useState<Note>();
	const [message, setMessage] = useState("");
	const [sending, setSending] = useState(false);
	const serial = useRef(0);
	const dev = tool === "console" || tool === "errors" || tool === "network" || tool === "elements";
	const showNotes = tool === "annotate";
	const human = state?.control === "human";
	const size = state && `${state.viewport.width} × ${state.viewport.height}`;
	function open(next?: Tool) {
		setTool(next);
		setOutput(undefined);
		if (next === "console" || next === "errors" || next === "network") {
			act({ action: "diagnostics", panel: next }, (reply) =>
				setOutput({ tab: active, tool: next, text: Array.isArray(reply.result) ? reply.result.join("\n") : "" }),
			);
		} else if (next && !state?.collaborative) act({ action: "takeover" });
	}
	const interact: Action = (command, done, failed) => {
		if (command.action !== "inspect" && command.action !== "annotate") return act(command, done, failed);
		if (command.action === "annotate" && (draft || sending)) return;
		act(
			command,
			(reply) => {
				if (command.action === "inspect") {
					setTool("elements");
					setOutput({ tab: active, tool: "elements", text: String(reply.result) });
				}
				if (reply.annotation && state) {
					setTool("annotate");
					setDraft({ id: ++serial.current, tab: state.active, annotation: reply.annotation });
				}
			},
			failed,
		);
	};
	async function submit() {
		setSending(true);
		try {
			await send(
				notes.map((n) => n.annotation),
				message.trim(),
				browser.view,
			);
			setNotes([]);
			setMessage("");
			open();
		} catch (reason) {
			setError(String(reason));
		} finally {
			setSending(false);
		}
	}
	const pins = draft && !notes.some((n) => n.id === draft.id) ? [...notes, draft] : notes;
	return (
		<div className={styles.pane} ref={pane} onKeyDownCapture={shortcut}>
			{error && (
				<div className={styles.error} role="alert">
					{error}
					<button type="button" aria-label="Dismiss" onClick={() => setError("")}>
						<CloseIcon />
					</button>
				</div>
			)}
			{browser.remote ? (
				<Connect {...browser.remote} run={run} fail={setError} />
			) : !state ? (
				<div className={styles.empty}>
					<ComputerIcon size={28} />
					{sharing?.locked && sharing.mode !== "private" ? (
						<>
							<span>This session still shares a browser on This device.</span>
							<button
								type="button"
								onClick={() =>
									void run({ action: "share", mode: "private" }).catch((error) => setError(String(error)))
								}
							>
								Stop sharing local browser
							</button>
						</>
					) : sharing?.locked ? (
						<>
							<span>This session has other members. Choose a shared browser to get started.</span>
							{sharingControl}
						</>
					) : (
						<span>{connectionError || installation || "Starting browser…"}</span>
					)}
					{canInstall && installation !== undefined && (
						<button className={styles.primary} type="button" disabled={installing} onClick={install}>
							{installing ? "Installing…" : "Install Chromium"}
						</button>
					)}
				</div>
			) : state.desktop ? (
				<DesktopSignIn status={state.desktop} act={act} fail={setError} />
			) : (
				<>
					{state.remote && (
						<div className={styles.row}>
							SSH · {state.remote.origin}
							<button
								type="button"
								onClick={() => void run({ action: "disconnect" }).catch((error) => setError(String(error)))}
							>
								Disconnect
							</button>
						</div>
					)}
					<Navigation
						key={`nav-${state.active}`}
						connecting={browser.connecting}
						state={state}
						act={act}
						address={address}
					/>
					<div className={styles.row}>
						<button
							type="button"
							title="Responsive mode"
							aria-label="Responsive mode"
							disabled={!owner}
							aria-pressed={responsive}
							onClick={() => {
								setResponsive(!responsive);
								if (!state.collaborative) act({ action: "takeover" });
							}}
						>
							<ComputerIcon size={16} />
							{size}
						</button>
						{browser.videoMode && owner && (
							<button
								type="button"
								aria-pressed={!!browser.video}
								disabled={browser.connecting || (!browser.video && browser.videoMode !== "available")}
								aria-label={browser.video ? "Video on" : "Video"}
								aria-busy={browser.connecting}
								onClick={browser.toggleVideo}
								title={
									browser.videoFailed
										? "Video disconnected. Using JPEG."
										: browser.video
											? "Switch back to JPEG"
											: browser.connecting
												? "Connecting…"
												: browser.videoMode === "busy"
													? "Video in use"
													: "Use a direct encrypted video connection to this Pi server"
								}
							>
								{browser.connecting ? "…" : "Video"}
							</button>
						)}
						<button
							type="button"
							aria-label="Annotate"
							aria-pressed={showNotes}
							onClick={() => open(showNotes ? undefined : "annotate")}
						>
							<DrawIcon size={16} />
							Annotate{notes.length > 0 && ` (${notes.length})`}
						</button>
						<button
							type="button"
							title="Developer tools"
							aria-label="Developer tools"
							aria-pressed={dev}
							onClick={() => open(dev ? undefined : "console")}
						>
							<CodeIcon />
						</button>
						<button
							type="button"
							title="File transfer"
							disabled={!!state.remote || sharing?.files === false}
							aria-label="File transfer"
							aria-pressed={tool === "files"}
							onClick={() => open(tool === "files" ? undefined : "files")}
						>
							<UploadFileIcon size={17} />
						</button>
						<button
							type="button"
							aria-label="Find in page"
							title="Find in page"
							aria-pressed={searching}
							onClick={searching ? closeFind : find}
						>
							<SearchIcon size={16} />
						</button>
						<button
							type="button"
							aria-pressed={tool === "desktop"}
							title="Manual sign-in on the server desktop"
							disabled={!!state.remote || !!draft || sending || (sharing && sharing.mode !== "private")}
							onClick={() => open(tool === "desktop" ? undefined : "desktop")}
						>
							Sign in
						</button>
					</div>
					{searching && <FindBar key={`find-${active}`} act={act} close={closeFind} />}
					{responsive && <Responsive key={size} state={state} act={act} />}
					{tool === "files" && <Files key={JSON.stringify([active, activeUrl(state)])} act={act} state={state} />}
					{tool === "desktop" && (
						<ManualSignIn url={activeUrl(state)} act={act} close={() => open()} fail={setError} />
					)}
					{state.active ? (
						<Screen
							key={state.active}
							human={human}
							inert={!!state.popup}
							shared={!!sharing && sharing.mode !== "private"}
							url={activeUrl(state)}
							frame={state.frame}
							video={browser.video}
							viewport={state.viewport}
							pendingSize={owner && state.fitPane && !showNotes ? pendingSize : undefined}
							mode={showNotes ? "annotate" : tool === "elements" ? "inspect" : undefined}
							action={interact}
							run={run}
							clip={clip}
							find={find}
						>
							{showNotes &&
								pins.map((note, i) => (
									<Pin
										key={note.id}
										note={note}
										state={state}
										selected={note.id === draft?.id}
										index={i + 1}
										edit={() => {
											if (!sending && !draft) setDraft(note);
										}}
									/>
								))}
						</Screen>
					) : (
						<div className={styles.empty}>No open tabs. Enter a URL or open a new tab.</div>
					)}
					{dev && (
						<div className={styles.panel}>
							<div className={styles.row}>
								{(["console", "network", "errors", "elements"] as const).map((name) => (
									<button type="button" key={name} aria-pressed={tool === name} onClick={() => open(name)}>
										{name[0].toUpperCase() + name.slice(1)}
									</button>
								))}
								{tool !== "elements" && (
									<button type="button" aria-label="Refresh diagnostics" onClick={() => open(tool)}>
										<RefreshIcon size={16} />
									</button>
								)}
							</div>
							<pre>
								{display ||
									(tool === "elements"
										? "Click an element to inspect it."
										: "Refresh to check for new entries.")}
							</pre>
						</div>
					)}
					{showNotes && (
						<div className={styles.panel}>
							{draft ? (
								<form
									key={draft.id}
									className={styles.row}
									onSubmit={(event) => {
										event.preventDefault();
										const comment = String(new window.FormData(event.currentTarget).get("comment")).trim();
										if (!comment) return;
										const saved = { ...draft, annotation: { ...draft.annotation, comment } };
										setNotes(pins.map((n) => (n.id === draft.id ? saved : n)));
										setDraft(undefined);
									}}
								>
									<textarea
										name="comment"
										required
										aria-label="Comment"
										placeholder="Describe the change…"
										defaultValue={draft.annotation.comment}
									/>
									<button type="button" onClick={() => setDraft(undefined)}>
										Cancel
									</button>
									<button className={styles.primary} type="submit">
										Save comment
									</button>
								</form>
							) : (
								<>
									<p>Click an element or drag a region. Each comment includes a screenshot.</p>
									{notes.map((n, i) => (
										<div key={n.id} className={styles.note}>
											<button
												type="button"
												title={n.annotation.url}
												disabled={sending}
												onClick={() => setDraft(n)}
											>
												{i + 1}. {n.annotation.comment}
											</button>
											<button
												type="button"
												disabled={sending}
												aria-label={`Delete comment ${i + 1}`}
												onClick={() => setNotes(notes.filter((item) => item !== n))}
											>
												<CloseIcon size={16} />
											</button>
										</div>
									))}
									{notes.length > 0 && (
										<div className={styles.row}>
											<textarea
												aria-label="Message to Pi"
												placeholder="Optional message…"
												value={message}
												disabled={sending}
												onChange={(e) => setMessage(e.target.value)}
											/>
											<button type="button" className={styles.primary} disabled={sending} onClick={submit}>
												Send to Pi
											</button>
										</div>
									)}
								</>
							)}
						</div>
					)}
					<div className={styles.status} data-control={state.control}>
						<span>
							{state.lastInputBy && (
								<small className={styles.activity}>
									Last input: {nameOf?.(state.lastInputBy) || "Participant"}
								</small>
							)}
							{human
								? sharing && sharing.mode !== "private"
									? "Pi paused"
									: "You have control · Pi paused"
								: state.control === "agent"
									? "Pi is controlling this browser"
									: "Ready"}
						</span>
						{sharingControl}
						{owner && (
							<select
								aria-label="Pi control"
								title="Automatic takeover pauses Pi when you interact. In collaborative mode, pause Pi yourself before entering private data."
								value={state.collaborative ? "together" : "auto"}
								onChange={(e) => act({ action: "collaborate", enabled: e.target.value === "together" })}
							>
								<option value="auto">Auto takeover</option>
								<option value="together">Collaborative</option>
							</select>
						)}
						{human ? (
							owner && (
								<button
									type="button"
									className={styles.primary}
									onClick={() => act({ action: "resume" }, () => open())}
								>
									Resume
								</button>
							)
						) : (
							<button type="button" onClick={() => act({ action: "takeover" })}>
								{state.collaborative ? "Pause Pi" : "Take over"}
							</button>
						)}
					</div>
				</>
			)}
		</div>
	);
}
