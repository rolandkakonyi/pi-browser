// Unlike the routing probe, never query other windows or read any page.
async function start() {
	if (!chrome.extension.getViews({ type: "popup" }).includes(window)) return;
	const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
	const select = document.querySelector("select");
	select.className = "custom";
	const button = document.querySelector("button");
	button.textContent = "Apply to active tab";
	button.disabled = false;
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
	document.body.dataset.route = `${tab.windowId}:${tab.index}`;
}
void start();
