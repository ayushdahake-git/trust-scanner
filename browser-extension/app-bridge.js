const scanId = new URLSearchParams(window.location.search).get("extensionScan");

if (scanId && /^[0-9a-f-]{36}$/i.test(scanId)) {
  let requested = false;

  window.addEventListener("message", (event) => {
    if (
      event.source !== window ||
      event.origin !== window.location.origin ||
      event.data?.type !== "BSMETER_EXTENSION_READY" ||
      requested
    ) {
      return;
    }
    requested = true;

    chrome.runtime.sendMessage({ type: "BSMETER_CONSUME_REVIEW_SCAN", scanId }, (response) => {
      if (chrome.runtime.lastError || !response?.ok) {
        window.postMessage(
          {
            type: "BSMETER_EXTENSION_ERROR",
            message: "The browser review scan expired. Try again.",
          },
          window.location.origin,
        );
      } else {
        window.postMessage(
          { type: "BSMETER_EXTENSION_SCAN", payload: response.data },
          window.location.origin,
        );
      }
      window.history.replaceState(null, "", window.location.pathname + window.location.hash);
    });
  });
}
