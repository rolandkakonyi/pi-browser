async function readTitle(tab) {
	try {
		const [value] = await chrome.scripting.executeScript({
			target: { tabId: tab.id },
			func: () => document.title,
		});
		return value.result;
	} catch (error) {
		return error.message;
	}
}

async function start() {
	const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
	const button = document.querySelector("button");
	const popup = chrome.extension.getViews({ type: "popup" }).includes(window);
	// Include both windows, excluding the ordinary-tab control at index 2.
	const all = (await chrome.tabs.query({})).filter((t) => t.index < 2).sort((a, b) => a.index - b.index);
	const access = await Promise.all(all.map(readTitle));
	const [last] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
	document.body.dataset.access = JSON.stringify({
		popup,
		access,
		tabs: all.map(({ windowId, index, id, active }) => ({ windowId, index, id, active })),
		current: tab.id,
		last: last.id,
	});
	if (!popup) return;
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
