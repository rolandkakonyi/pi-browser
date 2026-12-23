import { Menu, type Popup } from "@earendil-works/pi-roam/v1/web";
import { type RefObject, useState } from "react";
import type { clipboard } from "./clipboard.ts";
import styles from "./pane.module.css";
import type { PageContext, Point } from "./protocol.ts";
import type { Action } from "./use-browser.ts";

export type MenuTarget = {
	page: PageContext;
	url?: string;
	at: Point;
	anchor: { getBoundingClientRect: () => DOMRect };
};

export function PageMenu({
	target,
	popup,
	input,
	action,
	clip,
	find,
}: {
	target: MenuTarget;
	popup: Popup;
	input: RefObject<HTMLDivElement | null>;
	action: Action;
	clip: ReturnType<typeof clipboard>;
	find: () => void;
}) {
	const { page, at, anchor } = target;
	const { link, image, selected, editable } = page;
	const [saving, setSaving] = useState(false);
	function close() {
		setSaving(false);
		input.current?.focus({ preventScroll: true });
	}
	return (
		<>
			<Menu.Root popup={popup}>
				<Menu.Portal>
					<Menu.Positioner anchor={anchor} align="start" sideOffset={2}>
						<Menu.Popup aria-label="Page actions">
							{link && (
								<>
									<Menu.Item onClick={() => action({ action: "new", url: link })}>
										Open link in new tab
									</Menu.Item>
									<Menu.Item onClick={() => clip.address(link)}>Copy link address</Menu.Item>
								</>
							)}
							{image && (
								<>
									<Menu.Item onClick={() => clip.image(at)}>Copy image</Menu.Item>
									{!page.noSave && <Menu.Item onClick={() => setSaving(true)}>Save image as…</Menu.Item>}
								</>
							)}
							{selected && editable && <Menu.Item onClick={clip.cut}>Cut</Menu.Item>}
							{selected && <Menu.Item onClick={clip.copy}>Copy</Menu.Item>}
							{editable && <Menu.Item onClick={clip.paste}>Paste</Menu.Item>}
							{!link && !image && !editable && !selected && (
								<>
									<Menu.Item onClick={() => action({ action: "back" })}>Back</Menu.Item>
									<Menu.Item onClick={() => action({ action: "forward" })}>Forward</Menu.Item>
									<Menu.Item onClick={() => action({ action: "reload" })}>Reload</Menu.Item>
								</>
							)}
							<Menu.Item onClick={clip.selectAll}>Select all</Menu.Item>
							<Menu.Item onClick={find}>Find in page</Menu.Item>
							<Menu.Item onClick={() => action({ action: "inspect", ...at })}>Inspect element</Menu.Item>
							<Menu.Item onClick={() => action({ action: "annotate", ...at })}>Annotate element</Menu.Item>
						</Menu.Popup>
					</Menu.Positioner>
				</Menu.Portal>
			</Menu.Root>
			{saving && (
				<form
					className={styles.save}
					onKeyDown={(e) => {
						if (e.key === "Escape") close();
					}}
					onSubmit={(e) => {
						e.preventDefault();
						const path = String(new window.FormData(e.currentTarget).get("path"));
						action({ action: "saveImage", ...at, path }, close);
					}}
				>
					<label>
						Save PNG in working folder
						<input aria-label="Image path" name="path" defaultValue="image.png" required />
					</label>
					<button type="button" onClick={close}>
						Cancel
					</button>
					<button className={styles.primary} type="submit">
						Save image
					</button>
				</form>
			)}
		</>
	);
}
