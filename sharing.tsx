import { useState } from "react";
import styles from "./pane.module.css";
import type { Sharing, SharingMode } from "./protocol.ts";
import type { Run } from "./use-browser.ts";

const labels = {
	private: "Private",
	isolated: "Shared, isolated",
	authenticated: "Shared, authenticated",
};

export function BrowserSharing({ sharing, run, fail }: { sharing: Sharing; run: Run; fail: (value: string) => void }) {
	const [open, setOpen] = useState(false);
	const [mode, setMode] = useState(sharing.mode);
	const [confirmed, setConfirmed] = useState(false);
	const [busy, setBusy] = useState(false);
	async function apply() {
		setBusy(true);
		try {
			await run({ action: "share", mode, ...(mode === "authenticated" ? { confirmSignIns: confirmed } : {}) });
			setOpen(false);
		} catch (e) {
			fail(String(e));
		} finally {
			setBusy(false);
		}
	}
	if (!sharing.owner) return <span>{labels[sharing.mode]}</span>;
	return (
		<>
			<button
				type="button"
				aria-label="Browser sharing"
				aria-expanded={open}
				onClick={() => {
					setMode(sharing.mode);
					setConfirmed(false);
					setOpen(!open);
				}}
			>
				{labels[sharing.mode]}
			</button>
			{open && (
				<fieldset className={styles.sharing} aria-label="Share this session’s browser">
					{(Object.keys(labels) as SharingMode[]).map((value) => (
						<label key={value}>
							<input
								type="radio"
								name="sharing"
								checked={mode === value}
								onChange={() => {
									setMode(value);
									setConfirmed(false);
								}}
							/>
							{labels[value]}
						</label>
					))}
					{mode === "authenticated" ? (
						<>
							<p>
								Everyone who can message this session, now or later, and Pi can use and change this project's
								signed-in accounts and site data. Private tabs stay separate. Stopping sharing cannot undo
								actions or revoke copied data.
							</p>
							<label>
								<input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
								Share project sign-ins with this session
							</label>
						</>
					) : (
						<p>
							{mode === "private"
								? "Only available in owner-only sessions. Stops sharing and closes shared tabs."
								: "People who can message this session can browse with you and Pi. Uses temporary site data separate from project sign-ins. Switching modes closes shared tabs."}
						</p>
					)}
					<div className={styles.row}>
						<button type="button" disabled={busy} onClick={() => setOpen(false)}>
							Cancel
						</button>
						<button
							className={styles.primary}
							type="button"
							disabled={busy || mode === sharing.mode || (mode === "authenticated" && !confirmed)}
							onClick={apply}
						>
							Apply sharing
						</button>
					</div>
				</fieldset>
			)}
		</>
	);
}
