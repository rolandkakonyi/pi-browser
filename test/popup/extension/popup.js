async function start() {
	const tabs = await chrome.tabs.query({ currentWindow: true });
	const button = document.querySelector("button");
	// Try the same two tabs from the real popup and the ordinary-tab control.
	const access = await Promise.all(
		tabs
			.filter((tab) => tab.index < 2)
			.sort((a, b) => a.index - b.index)
			.map(async (tab) => {
				try {
					const [value] = await chrome.scripting.executeScript({
						target: { tabId: tab.id },
						func: () => document.title,
					});
					return value.result;
				} catch (error) {
					return error.message;
				}
			}),
	);
	const popup = chrome.extension.getViews({ type: "popup" }).includes(window);
	document.body.dataset.access = JSON.stringify({ popup, access });
	if (!popup) return;
	const tab = tabs.find((entry) => entry.active);
	const select = document.querySelector("select");
	if (tab.title === "In-page picker") select.className = "custom";
	button.textContent = "Apply to active tab";
	button.disabled = false;
	select.onchange = () => {
		document.body.dataset.changed = select.value;
	};
	button.onclick = async () => {
		const note = document.querySelector("input").value;
		await chrome.scripting.executeScript({
			target: { tabId: tab.id },
			func: (value) => {
				document.title = value;
			},
			args: [`${note} ${select.value}`],
		});
		window.close();
	};
}
void start();
