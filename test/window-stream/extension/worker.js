// Exercise the real toolbar popup, not a tab navigated to popup.html.
chrome.runtime.onInstalled.addListener(async () => {
	for (let i = 0; i < 3; i++) {
		await new Promise((resolve) => setTimeout(resolve, 2200));
		const { id } = await chrome.windows.getLastFocused();
		await chrome.action.openPopup({ windowId: id });
	}
});
