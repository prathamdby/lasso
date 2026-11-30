/**
 * Offscreen document for the Chrome download path (§8.8).
 *
 * Offscreen documents only get `chrome.runtime`, so this page does exactly one
 * thing: turn a Blob into an object URL, and revoke it when the service worker
 * asks or when the five-minute fallback TTL expires. The Blob arrives by
 * structured clone (client.postMessage or BroadcastChannel), never through
 * runtime messaging, which is JSON and capped at 64 MiB.
 *
 * The page is built for Chrome and Edge only; `manifest.include` in the HTML
 * entrypoint keeps Firefox and Safari from shipping it.
 */

import { serveOffscreenRequests } from "../../src/protocol/offscreen";

const dispose = serveOffscreenRequests({
  makeUrl: (blob) => URL.createObjectURL(blob),
  revokeUrl: (url) => {
    URL.revokeObjectURL(url);
  },
});

window.addEventListener("pagehide", dispose);
