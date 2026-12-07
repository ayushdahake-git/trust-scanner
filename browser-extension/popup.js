const analyzeButton = document.getElementById("analyze");
const statusMessage = document.getElementById("status");

function extractVisibleReviews() {
  const elements = document.querySelectorAll(
    '[data-hook="review-body"], [itemprop="reviewBody"], .ZmyHeo, .t-ZTKy',
  );
  const seen = new Set();
  const reviews = [];

  for (const element of elements) {
    const style = window.getComputedStyle(element);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      element.getClientRects().length === 0
    ) {
      continue;
    }
    const text = (element.innerText || element.textContent || "").replace(/\s+/g, " ").trim();
    const key = text.toLowerCase();
    if (text.length < 35 || seen.has(key)) continue;
    seen.add(key);
    reviews.push(text.slice(0, 1200));
    if (reviews.length === 20) break;
  }

  return { productUrl: window.location.href, title: document.title, reviews };
}

function showStatus(message, isError = false) {
  statusMessage.textContent = message;
  statusMessage.dataset.error = String(isError);
}

analyzeButton.addEventListener("click", async () => {
  analyzeButton.disabled = true;
  showStatus("Reading reviews currently loaded on this page...");

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url) throw new Error("Could not read the active tab.");

    const productUrl = new URL(tab.url);
    const hostname = productUrl.hostname.toLowerCase();
    const supported =
      hostname === "amazon.in" ||
      hostname.endsWith(".amazon.in") ||
      hostname === "flipkart.com" ||
      hostname.endsWith(".flipkart.com");
    if (!supported) {
      throw new Error("Open an Amazon.in or Flipkart product page first.");
    }

    const [result] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractVisibleReviews,
    });
    const scan = result?.result;
    if (!scan || !Array.isArray(scan.reviews) || scan.reviews.length === 0) {
      throw new Error("No loaded reviews found. Open or scroll to the reviews, then try again.");
    }

    const scanId = crypto.randomUUID();
    await chrome.storage.local.set({
      [`review-scan:${scanId}`]: { ...scan, createdAt: Date.now() },
    });
    await chrome.tabs.create({
      url: `http://localhost:8080/?extensionScan=${encodeURIComponent(scanId)}`,
    });
    showStatus(`Sending ${scan.reviews.length} reviews to Trust Scanner...`);
  } catch (error) {
    showStatus(
      error instanceof Error ? error.message : "Could not read reviews from this page.",
      true,
    );
    analyzeButton.disabled = false;
  }
});
