chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (
    message?.type !== "BSMETER_CONSUME_REVIEW_SCAN" ||
    typeof message.scanId !== "string" ||
    !/^[0-9a-f-]{36}$/i.test(message.scanId)
  ) {
    return;
  }

  let senderUrl;
  try {
    senderUrl = new URL(sender.url);
  } catch {
    sendResponse({ ok: false });
    return;
  }
  if (
    senderUrl.protocol !== "http:" ||
    !["localhost", "127.0.0.1"].includes(senderUrl.hostname) ||
    senderUrl.port !== "8080"
  ) {
    sendResponse({ ok: false });
    return;
  }

  const key = `review-scan:${message.scanId}`;
  chrome.storage.local.get(key, (stored) => {
    const scan = stored[key];
    chrome.storage.local.remove(key, () => {
      if (
        !scan ||
        typeof scan.createdAt !== "number" ||
        Date.now() - scan.createdAt > 5 * 60 * 1000
      ) {
        sendResponse({ ok: false });
        return;
      }
      sendResponse({ ok: true, data: scan });
    });
  });
  return true;
});
