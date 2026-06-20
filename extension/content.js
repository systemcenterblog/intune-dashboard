// No DOM access to the Intune portal page itself — just signal the background
// worker to enable the side panel for this tab.
chrome.runtime.sendMessage({ type: 'activateSidePanel' }).catch(() => {});
