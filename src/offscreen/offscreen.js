"use strict";

/*
 * Offscreen helper. A service worker cannot create blob URLs, and Chrome blocks
 * very large `data:` URLs, so the backup payload is turned into a blob URL here
 * and handed back to the worker for chrome.downloads.download.
 */
const activeBlobs = new Set();

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.type !== "OFFSCREEN_BLOB") return false;
  try {
    const blob = new Blob([String(message.text || "")], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    activeBlobs.add(blob);
    // Keep the blob alive long enough for the download to finish, then release.
    setTimeout(() => {
      URL.revokeObjectURL(url);
      activeBlobs.delete(blob);
    }, 10 * 60 * 1000);
    sendResponse({ url });
  } catch (error) {
    sendResponse({ error: String(error && error.message ? error.message : error) });
  }
  return false;
});
