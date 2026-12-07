import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  BadgeCheck,
  Download,
  ExternalLink,
  History,
  IndianRupee,
  Link2,
  Loader2,
  MessageSquareText,
  PackageSearch,
  Search,
  ShieldAlert,
  ShieldCheck,
  Star,
  Trash2,
} from "lucide-react";
import { scanListing, type ScanResult as ServerScanResult } from "@/lib/scan.functions";
import {
  compareProductPrices,
  type PriceComparison,
  type StorePrice,
} from "@/lib/price-compare.functions";
import { downloadComparisonReport } from "@/lib/comparison-report";
import { TrustDashboardPage } from "./-trust-dashboard";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "TrustScan — Fake Review & Dark Pattern Detector" },
      {
        name: "description",
        content:
          "Paste any Amazon, Flipkart or Meesho product link and get a risk score, fake review signals, dark patterns and a clear buy-or-not verdict.",
      },
      { property: "og:title", content: "TrustScan — Fake Review & Dark Pattern Detector" },
      {
        property: "og:description",
        content:
          "Scan e-commerce listings for fake reviews and dark patterns. Get a risk percentage and a buy-or-not suggestion in seconds.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: TrustDashboardPage,
});

type ScanResult = Omit<
  ServerScanResult,
  "riskPercent" | "fakeReviewPercent" | "darkPatternPercent" | "verdict"
> & {
  riskPercent: number | null;
  fakeReviewPercent: number | null;
  darkPatternPercent: number | null;
  likelyAuthenticPercent: number | null;
  suspiciousReviewPercent: number | null;
  reviewSampleCount: number;
  reviewAssessments: {
    reviewNumber: number;
    classification: "likely_authentic" | "suspicious" | "uncertain";
    confidencePercent: number;
    reason: string;
    text: string;
  }[];
  verdict: ServerScanResult["verdict"] | "insufficient_data";
};
type HistoryItem = ScanResult & { id: string; at: number; input: string; mode: string };
type ComparisonScans = { first: ScanResult; second: ScanResult };

function extensionReviewScanFrom(value: unknown): {
  productUrl: string;
  productTitle: string;
  reviews: string[];
} | null {
  if (typeof value !== "object" || value === null) return null;
  const message = value as Record<string, unknown>;
  if (message["type"] !== "BSMETER_EXTENSION_SCAN") return null;
  const payload = message["payload"];
  if (typeof payload !== "object" || payload === null) return null;
  const scan = payload as Record<string, unknown>;
  if (
    typeof scan["productUrl"] !== "string" ||
    typeof scan["title"] !== "string" ||
    !Array.isArray(scan["reviews"])
  ) {
    return null;
  }
  try {
    const url = new URL(scan["productUrl"]);
    const host = url.hostname.toLowerCase();
    const supportedHost =
      host === "amazon.in" ||
      host.endsWith(".amazon.in") ||
      host === "flipkart.com" ||
      host.endsWith(".flipkart.com");
    const reviews = scan["reviews"].filter(
      (review): review is string =>
        typeof review === "string" && review.trim().length >= 35 && review.trim().length <= 1200,
    );
    if (
      url.protocol !== "https:" ||
      !supportedHost ||
      reviews.length === 0 ||
      reviews.length > 20
    ) {
      return null;
    }
    return {
      productUrl: url.href,
      productTitle: scan["title"].trim().slice(0, 180) || "Retailer product",
      reviews,
    };
  } catch {
    return null;
  }
}

function extensionReviewScanErrorFrom(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const message = value as Record<string, unknown>;
  if (message["type"] !== "BSMETER_EXTENSION_ERROR") return null;
  return typeof message["message"] === "string"
    ? message["message"]
    : "The browser review scan could not be loaded.";
}

function normalizeVerdict(result: ScanResult): ScanResult {
  const reviewAssessments = Array.isArray(result.reviewAssessments) ? result.reviewAssessments : [];
  const reviewSampleCount =
    typeof result.reviewSampleCount === "number"
      ? result.reviewSampleCount
      : reviewAssessments.length;
  if (result.riskPercent === null) {
    return {
      ...result,
      reviewAssessments,
      reviewSampleCount,
      fakeReviewPercent: result.fakeReviewPercent,
      likelyAuthenticPercent:
        reviewSampleCount > 0 ? (result.likelyAuthenticPercent ?? null) : null,
      suspiciousReviewPercent:
        reviewSampleCount > 0 ? (result.suspiciousReviewPercent ?? null) : null,
      verdict: "insufficient_data",
      verdictLine: "There is not enough listing data to make a reliable recommendation.",
    };
  }
  const verdict = result.riskPercent < 35 ? "buy" : result.riskPercent < 65 ? "caution" : "avoid";
  const verdictLine =
    verdict === "buy"
      ? `Lower detected risk (${result.riskPercent}%). This is an estimate, not a guarantee; verify the seller and checkout details.`
      : verdict === "avoid"
        ? `High detected risk (${result.riskPercent}%). We recommend avoiding this listing unless you can independently verify it.`
        : `Moderate detected risk (${result.riskPercent}%). Review the findings and verify important details before buying.`;
  return {
    ...result,
    reviewAssessments,
    reviewSampleCount,
    fakeReviewPercent: result.fakeReviewPercent,
    likelyAuthenticPercent: reviewSampleCount > 0 ? (result.likelyAuthenticPercent ?? null) : null,
    suspiciousReviewPercent:
      reviewSampleCount > 0 ? (result.suspiciousReviewPercent ?? null) : null,
    verdict,
    verdictLine,
  };
}

const HISTORY_KEY = "trustscan.history.v1";

const verdictMeta = {
  buy: {
    label: "Lower detected risk",
    tone: "text-success",
    ring: "border-success/40 bg-success/10",
  },
  caution: {
    label: "Review the signals",
    tone: "text-warning",
    ring: "border-warning/40 bg-warning/10",
  },
  avoid: { label: "High risk — avoid", tone: "text-danger", ring: "border-danger/40 bg-danger/10" },
  insufficient_data: {
    label: "Insufficient data",
    tone: "text-muted-foreground",
    ring: "border-border bg-muted/40",
  },
} as const;

function riskTone(p: number | null) {
  if (p === null) return "text-muted-foreground";
  if (p < 35) return "text-success";
  if (p < 65) return "text-warning";
  return "text-danger";
}

function sevTone(s: string) {
  if (s === "high") return "border-danger/40 bg-danger/10 text-danger";
  if (s === "medium") return "border-warning/40 bg-warning/10 text-warning";
  return "border-border bg-muted text-muted-foreground";
}

function Meter({ label, value }: { label: string; value: number | null }) {
  const scoreColor =
    value === null
      ? "var(--muted-foreground)"
      : value < 35
        ? "var(--success)"
        : value < 65
          ? "var(--warning)"
          : "var(--danger)";
  return (
    <div>
      <div className="mb-1.5 flex items-baseline justify-between">
        <span className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {label}
        </span>
        <span className={`font-display text-sm font-bold ${riskTone(value)}`}>
          {value === null ? "N/A" : `${value}%`}
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full transition-all duration-700"
          style={{
            width: value === null ? "0%" : `${Math.max(2, Math.min(100, value))}%`,
            backgroundColor: scoreColor,
          }}
        />
      </div>
    </div>
  );
}

function QualityBenchmark({ label, value }: { label: string; value: number | null }) {
  const tone =
    value === null
      ? "var(--muted-foreground)"
      : value >= 70
        ? "var(--success)"
        : value >= 45
          ? "var(--warning)"
          : "var(--danger)";
  return (
    <div className="bm-benchmark">
      <div className="bm-benchmark-label">
        <span>{label}</span>
        <strong style={{ color: tone }}>{value === null ? "N/A" : `${value}%`}</strong>
      </div>
      <div className="bm-benchmark-track">
        <div
          className="bm-benchmark-fill"
          style={{
            width: value === null ? "0%" : `${Math.max(0, Math.min(100, value))}%`,
            backgroundColor: tone,
          }}
        />
      </div>
    </div>
  );
}

function Index() {
  const scanServer = useServerFn(scanListing);
  const [depth, setDepth] = useState<"standard" | "advanced">("advanced");
  const [historyQuery, setHistoryQuery] = useState("");
  const scan = useCallback(
    async (
      input: { data: { mode: "url" | "text"; value: string } },
      reviewSamples: string[] = [],
    ): Promise<ScanResult> => {
      const result = await scanServer({
        data: { ...input.data, depth },
      });
      return normalizeVerdict({
        ...result,
        likelyAuthenticPercent: null,
        suspiciousReviewPercent: null,
        reviewSampleCount: reviewSamples.length,
        reviewAssessments: reviewSamples.map((text, index) => ({
          reviewNumber: index + 1,
          classification: "uncertain",
          confidencePercent: 0,
          reason: "The supplied scanner schema does not classify individual reviews.",
          text,
        })),
      });
    },
    [scanServer, depth],
  );
  const comparePrices = useServerFn(compareProductPrices);
  const [mode, setMode] = useState<"url" | "text">("url");
  const [value, setValue] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ScanResult | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [amazonUrl, setAmazonUrl] = useState("");
  const [flipkartUrl, setFlipkartUrl] = useState("");
  const [amazonManualPrice, setAmazonManualPrice] = useState("");
  const [flipkartManualPrice, setFlipkartManualPrice] = useState("");
  const [comparison, setComparison] = useState<PriceComparison | null>(null);
  const [comparisonScans, setComparisonScans] = useState<ComparisonScans | null>(null);
  const [comparisonLoading, setComparisonLoading] = useState(false);
  const [comparisonError, setComparisonError] = useState<string | null>(null);

  useEffect(() => {
    let handled = false;
    function receiveExtensionScan(event: MessageEvent) {
      if (event.source !== window || event.origin !== window.location.origin) return;
      const extensionError = extensionReviewScanErrorFrom(event.data);
      if (extensionError) {
        handled = true;
        setError(extensionError);
        return;
      }
      const extensionScan = extensionReviewScanFrom(event.data);
      if (!extensionScan || handled) return;
      handled = true;

      setValue(extensionScan.productUrl);
      setMode("url");
      setError(null);
      setResult(null);
      setLoading(true);
      const reviewText = [
        `Product title: ${extensionScan.productTitle}`,
        `Product URL: ${extensionScan.productUrl}`,
        "Actual review samples:",
        ...extensionScan.reviews.map((review, index) => `[Review ${index + 1}] ${review}`),
      ].join("\n\n");
      void scan({ data: { mode: "text", value: reviewText } }, extensionScan.reviews)
        .then((res) => {
          setResult(res);
          const nextHistory = [
            {
              ...res,
              id: crypto.randomUUID(),
              at: Date.now(),
              input: extensionScan.productUrl,
              mode: "url",
            },
            ...history,
          ].slice(0, 25);
          setHistory(nextHistory);
          localStorage.setItem(HISTORY_KEY, JSON.stringify(nextHistory));
        })
        .catch((err: unknown) => {
          setError(err instanceof Error ? err.message : "Could not analyze the loaded reviews.");
        })
        .finally(() => setLoading(false));
    }

    window.addEventListener("message", receiveExtensionScan);
    window.postMessage({ type: "BSMETER_EXTENSION_READY" }, window.location.origin);
    return () => window.removeEventListener("message", receiveExtensionScan);
  }, [history, scan]);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(HISTORY_KEY);
      if (raw) {
        const stored = JSON.parse(raw) as HistoryItem[];
        const normalized = stored.map((item) => ({
          ...normalizeVerdict(item),
          id: item.id,
          at: item.at,
          input: item.input,
          mode: item.mode,
        }));
        setHistory(normalized);
      }
    } catch {
      /* ignore */
    }
  }, []);

  function persist(next: HistoryItem[]) {
    setHistory(next);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(next.slice(0, 25)));
  }

  async function run() {
    if (value.trim().length < 4) {
      setError("Paste a product link or some review text first.");
      return;
    }
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const res = await scan({ data: { mode, value: value.trim() } });
      setResult(res);
      persist(
        [
          { ...res, id: crypto.randomUUID(), at: Date.now(), input: value.trim(), mode },
          ...history,
        ].slice(0, 25),
      );
    } catch {
      setError("Could not complete the scan. Please try again in a moment.");
    } finally {
      setLoading(false);
    }
  }

  async function runPriceComparison() {
    const amazonManual = amazonManualPrice.trim() ? Number(amazonManualPrice) : undefined;
    const flipkartManual = flipkartManualPrice.trim() ? Number(flipkartManualPrice) : undefined;
    if (
      (amazonManual !== undefined && (!Number.isFinite(amazonManual) || amazonManual <= 0)) ||
      (flipkartManual !== undefined && (!Number.isFinite(flipkartManual) || flipkartManual <= 0))
    ) {
      setComparisonError("Enter a valid price greater than ₹0, or leave the field blank.");
      return;
    }

    setComparisonLoading(true);
    setComparisonError(null);
    setComparison(null);
    setComparisonScans(null);
    try {
      const res = await comparePrices({
        data: {
          amazonUrl: amazonUrl.trim(),
          flipkartUrl: flipkartUrl.trim(),
          amazonManualPrice: amazonManual,
          flipkartManualPrice: flipkartManual,
        },
      });
      setComparison(res);
      const [first, second] = await Promise.all([
        scan({ data: { mode: "url", value: amazonUrl.trim() } }),
        scan({ data: { mode: "url", value: flipkartUrl.trim() } }),
      ]);
      setComparisonScans({ first, second });
      persist(
        [
          {
            ...second,
            id: crypto.randomUUID(),
            at: Date.now(),
            input: flipkartUrl.trim(),
            mode: "url",
          },
          {
            ...first,
            id: crypto.randomUUID(),
            at: Date.now(),
            input: amazonUrl.trim(),
            mode: "url",
          },
          ...history,
        ].slice(0, 25),
      );
    } catch (err) {
      setComparisonError(err instanceof Error ? err.message : "Could not complete the comparison.");
    } finally {
      setComparisonLoading(false);
    }
  }

  const vm = result ? verdictMeta[result.verdict] : null;
  const formatPrice = (price: number) =>
    new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: "INR",
      maximumFractionDigits: 2,
    }).format(price);

  const firstTrust =
    typeof comparisonScans?.first.riskPercent !== "number"
      ? null
      : 100 - comparisonScans.first.riskPercent;
  const secondTrust =
    typeof comparisonScans?.second.riskPercent !== "number"
      ? null
      : 100 - comparisonScans.second.riskPercent;
  const winner =
    firstTrust === null || secondTrust === null || firstTrust === secondTrust
      ? null
      : firstTrust > secondTrust
        ? "first"
        : "second";
  const comparisonScoresAvailable = firstTrust !== null && secondTrust !== null;
  const winnerTrust =
    firstTrust === null || secondTrust === null
      ? null
      : winner === "first"
        ? firstTrust
        : winner === "second"
          ? secondTrust
          : Math.round((firstTrust + secondTrust) / 2);
  const availableRatings = [comparison?.amazon.rating, comparison?.flipkart.rating].filter(
    (rating): rating is number => rating !== null && rating !== undefined,
  );
  const averageRating =
    availableRatings.length > 0
      ? availableRatings.reduce((sum, rating) => sum + rating, 0) / availableRatings.length
      : null;
  const availableReviewCounts = [
    comparison?.amazon.reviewCount,
    comparison?.flipkart.reviewCount,
  ].filter((count): count is number => count !== null && count !== undefined);
  const totalReviewCount =
    availableReviewCounts.length > 0
      ? availableReviewCounts.reduce((sum, count) => sum + count, 0)
      : null;
  const winnerProduct =
    winner === "first" ? comparison?.amazon : winner === "second" ? comparison?.flipkart : null;
  const previewResult = result ?? history[0] ?? null;
  const previewRisk =
    typeof previewResult?.riskPercent === "number" ? previewResult.riskPercent : null;
  const filteredHistory = history.filter((item) => {
    const query = historyQuery.trim().toLowerCase();
    if (!query) return true;
    return `${item.productTitle} ${item.platform} ${item.input}`.toLowerCase().includes(query);
  });

  function ComparisonProductCard({
    item,
    scanResult,
    number,
    isWinner,
  }: {
    item: StorePrice;
    scanResult: ScanResult;
    number: number;
    isWinner: boolean;
  }) {
    return (
      <article className="bm-product-card">
        <div className="bm-product-identity">
          {item.imageUrl ? (
            <img className="bm-product-image" src={item.imageUrl} alt="" loading="lazy" />
          ) : (
            <div className="bm-product-image bm-product-image-empty" aria-hidden="true">
              <PackageSearch />
            </div>
          )}
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className={isWinner ? "bm-product-label is-winner" : "bm-product-label"}>
                {isWinner ? "WINNER" : `PRODUCT ${number}`}
              </span>
              <span className="bm-product-store">{item.store}</span>
            </div>
            <h3 className="bm-product-title">{item.title ?? "Product details unavailable"}</h3>
            <div className="bm-product-rating">
              <Star className="size-3.5 fill-current" />
              <span>{item.rating === null ? "Rating unavailable" : item.rating.toFixed(1)}</span>
              {item.reviewCount !== null && (
                <span className="bm-review-count">
                  (
                  {new Intl.NumberFormat("en-IN", { notation: "compact" }).format(item.reviewCount)}{" "}
                  reviews)
                </span>
              )}
            </div>
          </div>
        </div>
        <div className="bm-product-facts">
          <span>
            <small>{item.store === "Amazon.in" ? "Amazon price" : "Price"}</small>
            <strong>
              {item.store === "Amazon.in" || item.price === null
                ? "Unavailable"
                : formatPrice(item.price)}
            </strong>
          </span>
          <span>
            <small>Trust score</small>
            <strong className={riskTone(scanResult.riskPercent)}>
              {scanResult.riskPercent === null
                ? "N/A"
                : `${Math.round(100 - scanResult.riskPercent)}%`}
            </strong>
          </span>
        </div>
        <a className="bm-view-product" href={item.url} target="_blank" rel="noreferrer">
          View Product <ExternalLink className="size-3.5" />
        </a>
        <p className="bm-price-note">
          {item.store === "Amazon.in"
            ? "Amazon may block automatic price reading. Check Amazon for the current price."
            : item.note}
        </p>
      </article>
    );
  }

  return (
    <main className="bm-app">
      <header className="bm-nav">
        <a className="bm-brand" href="/" aria-label="BS Meter home">
          <span className="bm-brand-icon">
            <ShieldCheck />
          </span>
          <span>BS Meter</span>
        </a>
        <nav className="bm-nav-links" aria-label="Main navigation">
          <a href="#scanner">Scan product</a>
          <a href="#comparison">Comparison</a>
        </nav>
        <a
          className="bm-nav-install"
          href="https://chromewebstore.google.com/search/BS%20Meter"
          target="_blank"
          rel="noreferrer"
        >
          <span className="bm-chrome-mark" aria-hidden="true">
            ●
          </span>
          Install for Chrome
          <span aria-hidden="true">⌄</span>
        </a>
      </header>

      <section className="bm-hero">
        <div className="bm-hero-copy">
          <span className="bm-amazon-mark" aria-label="Works with Amazon">
            <span>a</span>
            <i />
          </span>
          <p className="bm-hero-kicker">SHOP SMARTER. BUY WITH CONFIDENCE.</p>
          <h1>BS Meter: AI Fake Review Detector</h1>
          <p className="bm-hero-description">
            AI-powered fake review detector that analyzes reviews across marketplaces and flags
            likely fake or manipulated ones. Get instant BS scores and protect yourself from bad
            purchases.
          </p>
          <div className="bm-install-actions">
            <a
              href="https://chromewebstore.google.com/search/BS%20Meter"
              target="_blank"
              rel="noreferrer"
              className="bm-install-button"
            >
              <span className="bm-chrome-mark" aria-hidden="true">
                ●
              </span>{" "}
              Install for Chrome
            </a>
            <span className="bm-install-separator">OR</span>
            <a
              href="https://addons.mozilla.org/en-US/firefox/search/?q=BS%20Meter"
              target="_blank"
              rel="noreferrer"
              className="bm-install-button"
            >
              <span className="bm-firefox-mark" aria-hidden="true">
                ◉
              </span>{" "}
              Install for Firefox
            </a>
          </div>
          <p className="bm-browser-note">For Chromium-based and Firefox-based browsers</p>
          <a className="bm-hero-compare-link" href="#comparison">
            Compare two products <span aria-hidden="true">↘</span>
          </a>
        </div>

        <div className="bm-extension-wrap">
          <div className="bm-extension-card">
            <div className="bm-extension-header">
              <span className="bm-brand-icon">
                <ShieldCheck />
              </span>
              <strong>BS Meter</strong>
              <span className="bm-extension-settings" aria-hidden="true">
                ⚙
              </span>
            </div>
            <div className="bm-score-area">
              <div
                className="bm-score-ring"
                aria-label={
                  previewRisk === null ? "No risk score available" : `${previewRisk}% BS score`
                }
              >
                <svg viewBox="0 0 100 100" aria-hidden="true">
                  <circle className="bm-score-track" cx="50" cy="50" r="43" />
                  <circle
                    className="bm-score-progress"
                    cx="50"
                    cy="50"
                    r="43"
                    strokeDasharray={270.18}
                    strokeDashoffset={
                      previewRisk !== null ? 270.18 * (1 - previewRisk / 100) : 270.18
                    }
                  />
                </svg>
                <span className="bm-score-number">
                  {previewRisk === null ? "--" : `${previewRisk}%`}
                </span>
                <span className="bm-score-caption">BS SCORE</span>
              </div>
              <span
                className={
                  previewResult?.verdict === "buy" ? "bm-verdict-pill is-safe" : "bm-verdict-pill"
                }
              >
                <ShieldAlert className="size-3" />
                {previewResult
                  ? previewResult.verdict === "insufficient_data"
                    ? "Insufficient data"
                    : previewResult.verdict === "buy"
                      ? "Lower Risk"
                      : previewResult.verdict === "caution"
                        ? "Use Caution"
                        : "Not Recommended"
                  : "Scan a product to begin"}
              </span>
            </div>
            <div className="bm-warning-list">
              {[
                {
                  title: "Review spikes detected",
                  match: previewResult?.fakeReviewSignals.find((signal) =>
                    /spike|burst|surge/i.test(`${signal.signal} ${signal.evidence}`),
                  ),
                },
                {
                  title: "Low verified purchase ratio",
                  match: previewResult?.fakeReviewSignals.find((signal) =>
                    /verif|purchase/i.test(`${signal.signal} ${signal.evidence}`),
                  ),
                },
                {
                  title: "Suspicious review patterns",
                  match: previewResult?.fakeReviewSignals[0],
                },
              ].map(({ title, match }) => (
                <div className="bm-warning-row" key={title}>
                  <AlertTriangle className="size-3.5" />
                  <span>
                    <strong>{title}</strong>
                    <small>
                      {match
                        ? match.evidence
                        : previewResult
                          ? previewResult.verdict === "insufficient_data" ||
                            previewResult.reviewSampleCount === 0
                            ? "Not enough data to evaluate this signal."
                            : "No matching signal reported in this scan."
                          : "Scan a product to check this signal."}
                    </small>
                  </span>
                </div>
              ))}
            </div>
            {previewResult && (
              <span className="bm-preview-source">Live result · {previewResult.platform}</span>
            )}
          </div>
        </div>
      </section>

      <div className="bm-content">
        <section
          id="scanner"
          className="mt-9 rounded-3xl border border-border bg-card p-5 shadow-[var(--shadow-panel)] sm:p-6"
        >
          <div className="mb-5">
            <p className="bm-section-kicker">PRODUCT CHECK</p>
            <h2 className="text-xl font-semibold">Scan a product before you buy</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Amazon, Flipkart, Meesho, Myntra and more. Paste a product link or review text.
            </p>
          </div>
          <div className="mb-4 inline-flex rounded-full bg-muted p-1">
            {(["url", "text"] as const).map((m) => (
              <button
                key={m}
                onClick={() => setMode(m)}
                className={`inline-flex items-center gap-2 rounded-full px-4 py-1.5 text-sm font-medium transition-colors ${
                  mode === m
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {m === "url" ? (
                  <Link2 className="size-4" />
                ) : (
                  <MessageSquareText className="size-4" />
                )}
                {m === "url" ? "Product link" : "Paste reviews"}
              </button>
            ))}
          </div>

          <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-background px-3 py-2.5">
            <div>
              <p className="text-xs font-semibold">Analysis mode</p>
              <p className="text-[11px] text-muted-foreground">
                {depth === "advanced"
                  ? "Cross-check signals and inspect more page evidence."
                  : "Fast evidence-first scan."}
              </p>
            </div>
            <div className="inline-flex rounded-full bg-muted p-1">
              {(["standard", "advanced"] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => setDepth(option)}
                  className={`rounded-full px-3 py-1.5 text-xs font-semibold capitalize ${
                    depth === option
                      ? "bg-primary text-primary-foreground"
                      : "text-muted-foreground"
                  }`}
                >
                  {option}
                </button>
              ))}
            </div>
          </div>

          {mode === "url" ? (
            <input
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && run()}
              placeholder="https://www.flipkart.com/... or https://www.amazon.in/..."
              className="w-full rounded-xl border border-input bg-background px-4 py-3.5 text-sm outline-none focus:border-ring focus:ring-2 focus:ring-ring/30"
            />
          ) : (
            <textarea
              value={value}
              onChange={(e) => setValue(e.target.value)}
              rows={7}
              placeholder="Paste actual customer reviews. Separate each review with a blank line..."
              className="w-full resize-y rounded-xl border border-input bg-background px-4 py-3.5 text-sm outline-none focus:border-ring focus:ring-2 focus:ring-ring/30"
            />
          )}

          <button
            onClick={run}
            disabled={loading}
            className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-primary px-5 py-3.5 text-sm font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-60 sm:w-auto"
          >
            {loading ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <ShieldAlert className="size-4" />
            )}
            {loading ? "Scanning listing..." : "Scan now"}
          </button>
          <p className="mt-3 text-xs text-muted-foreground">
            To scan reviews automatically, open an Amazon.in or Flipkart product page and use the BS
            Meter browser extension.
          </p>

          {error && (
            <p className="mt-3 flex items-center gap-2 text-sm text-danger">
              <AlertTriangle className="size-4" /> {error}
            </p>
          )}
        </section>

        <section id="comparison" className="bm-comparison-section">
          <div className="bm-dashboard-heading">
            <div>
              <p className="bm-section-kicker">
                {comparisonScans ? "ANALYSIS COMPLETE" : "PRODUCT COMPARISON"}
              </p>
              <h2>Comparison Dashboard</h2>
            </div>
            {comparison && comparisonScans && (
              <button
                type="button"
                onClick={() =>
                  downloadComparisonReport(
                    comparison,
                    comparisonScans.first,
                    comparisonScans.second,
                  )
                }
                className="bm-export-button"
              >
                <Download className="size-3.5" /> Export PDF
              </button>
            )}
          </div>

          <div className="bm-compare-form">
            <div className="bm-compare-input">
              <label htmlFor="amazon-product-url">Product 1 · Amazon.in</label>
              <input
                id="amazon-product-url"
                type="url"
                value={amazonUrl}
                onChange={(event) => setAmazonUrl(event.target.value)}
                placeholder="https://www.amazon.in/dp/..."
              />
              <label htmlFor="amazon-price">Price if page reading fails (optional)</label>
              <input
                id="amazon-price"
                type="number"
                min="0.01"
                step="0.01"
                value={amazonManualPrice}
                onChange={(event) => setAmazonManualPrice(event.target.value)}
                placeholder="Enter visible price"
              />
            </div>
            <div className="bm-compare-vs" aria-hidden="true">
              VS
            </div>
            <div className="bm-compare-input">
              <label htmlFor="flipkart-product-url">Product 2 · Flipkart</label>
              <input
                id="flipkart-product-url"
                type="url"
                value={flipkartUrl}
                onChange={(event) => setFlipkartUrl(event.target.value)}
                placeholder="https://www.flipkart.com/..."
              />
              <label htmlFor="flipkart-price">Price if page reading fails (optional)</label>
              <input
                id="flipkart-price"
                type="number"
                min="0.01"
                step="0.01"
                value={flipkartManualPrice}
                onChange={(event) => setFlipkartManualPrice(event.target.value)}
                placeholder="Enter visible price"
              />
            </div>
            <div className="bm-compare-submit">
              <p>
                Listing facts are fetched from the product pages. The existing AI detector scores
                both listings.
              </p>
              <button
                type="button"
                onClick={runPriceComparison}
                disabled={comparisonLoading}
                className="bm-compare-button"
              >
                {comparisonLoading ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <IndianRupee className="size-4" />
                )}
                {comparisonLoading ? "Scanning both products..." : "Compare products"}
              </button>
            </div>
          </div>

          {comparisonError && (
            <p className="mt-3 flex items-center gap-2 text-sm text-danger" role="alert">
              <AlertTriangle className="size-4" /> {comparisonError}
            </p>
          )}

          {comparison && comparisonScans ? (
            <div className="bm-dashboard-results">
              <div className="bm-comparison-overview">
                <div className="bm-overview-copy">
                  <span className={winner ? "bm-winner-pill" : "bm-winner-pill is-neutral"}>
                    {winner
                      ? "♜ CLEAR WINNER"
                      : comparisonScoresAvailable
                        ? "TIED TRUST SCORES"
                        : "NOT ENOUGH DATA"}
                  </span>
                  <h3>
                    Product 1 <span>vs</span> Product 2
                  </h3>
                  <p>
                    {!comparisonScoresAvailable
                      ? "One or both pages did not provide enough readable evidence to recommend a product."
                      : winnerProduct?.title
                        ? `${winnerProduct.title} has a higher trust score based on the AI review and listing-risk analysis.`
                        : winner
                          ? `${winner === "first" ? "Product 1" : "Product 2"} has a higher trust score based on the AI review and listing-risk analysis.`
                          : "Both products received the same trust score from the AI review and listing-risk analysis."}
                  </p>
                </div>
                <div className="bm-overview-metrics">
                  <div>
                    <strong>{winnerTrust === null ? "—" : `${winnerTrust}%`}</strong>
                    <small>
                      {winner
                        ? "Winner trust"
                        : comparisonScoresAvailable
                          ? "Average trust"
                          : "Trust score"}
                    </small>
                  </div>
                  <div>
                    <strong>{averageRating === null ? "—" : averageRating.toFixed(2)}</strong>
                    <small>Avg. rating</small>
                  </div>
                  <div>
                    <strong>
                      {totalReviewCount === null
                        ? "—"
                        : new Intl.NumberFormat("en-IN", { notation: "compact" }).format(
                            totalReviewCount,
                          )}
                    </strong>
                    <small>Reviews found</small>
                  </div>
                </div>
              </div>

              <div className="bm-product-grid">
                <ComparisonProductCard
                  item={comparison.amazon}
                  scanResult={comparisonScans.first}
                  number={1}
                  isWinner={winner === "first"}
                />
                <ComparisonProductCard
                  item={comparison.flipkart}
                  scanResult={comparisonScans.second}
                  number={2}
                  isWinner={winner === "second"}
                />
              </div>

              <div className="bm-quality-grid">
                <section className="bm-quality-card">
                  <h3>Quality Benchmarks</h3>
                  <p>Calculated from each product's AI scan results.</p>
                  <QualityBenchmark
                    label="Product 1 · Review integrity"
                    value={
                      comparisonScans.first.fakeReviewPercent === null
                        ? null
                        : 100 - comparisonScans.first.fakeReviewPercent
                    }
                  />
                  <QualityBenchmark
                    label="Product 2 · Review integrity"
                    value={
                      comparisonScans.second.fakeReviewPercent === null
                        ? null
                        : 100 - comparisonScans.second.fakeReviewPercent
                    }
                  />
                  <QualityBenchmark
                    label="Product 1 · Listing transparency"
                    value={
                      comparisonScans.first.darkPatternPercent === null
                        ? null
                        : 100 - comparisonScans.first.darkPatternPercent
                    }
                  />
                  <QualityBenchmark
                    label="Product 2 · Listing transparency"
                    value={
                      comparisonScans.second.darkPatternPercent === null
                        ? null
                        : 100 - comparisonScans.second.darkPatternPercent
                    }
                  />
                </section>
                <section className="bm-confidence-card">
                  <h3>Trust Score</h3>
                  <div className="bm-confidence-ring">
                    <svg viewBox="0 0 100 100" aria-hidden="true">
                      <circle className="bm-confidence-track" cx="50" cy="50" r="42" />
                      <circle
                        className="bm-confidence-progress"
                        cx="50"
                        cy="50"
                        r="42"
                        strokeDasharray={263.89}
                        strokeDashoffset={263.89 * (1 - (winnerTrust ?? 0) / 100)}
                      />
                    </svg>
                    <strong>{winnerTrust ?? "—"}</strong>
                    <small>
                      {winner ? "Winner" : comparisonScoresAvailable ? "Average" : "N/A"}
                    </small>
                  </div>
                  <p>
                    {comparisonScoresAvailable
                      ? "Derived from the existing fake-review and dark-pattern risk scores."
                      : "A trust score cannot be calculated without readable listing evidence."}
                  </p>
                </section>
              </div>
              <p className="bm-dashboard-disclaimer">
                Product details and prices may be unavailable when a retailer blocks automated
                access. AI scores are estimates, not purchase guarantees. Confirm variants, reviews,
                and checkout totals with the retailer.
              </p>
            </div>
          ) : (
            <div className="bm-dashboard-empty">
              <PackageSearch />
              <p>
                Compare two listings to see their real page details, price data, and AI trust
                scores.
              </p>
            </div>
          )}
        </section>

        {result && vm && (
          <section className="mt-6 space-y-5">
            <div className={`rounded-3xl border p-6 ${vm.ring}`}>
              <div className="flex flex-wrap items-center justify-between gap-5">
                <div>
                  <p className="text-xs tracking-wide text-muted-foreground uppercase">
                    {result.platform}
                  </p>
                  <h2 className="mt-1 max-w-lg text-xl font-semibold">{result.productTitle}</h2>
                  <p
                    className={`mt-2 flex items-center gap-2 font-display text-lg font-bold ${vm.tone}`}
                  >
                    <BadgeCheck className="size-5" /> {vm.label}
                  </p>
                  <p className="mt-1 max-w-lg text-sm text-muted-foreground">
                    {result.verdictLine}
                  </p>
                  <p className="mt-2 text-xs text-muted-foreground">
                    AI risk estimates are not a guarantee of product quality or purchase outcome.
                  </p>
                </div>
                <div className="text-right">
                  <div
                    className={`font-display text-6xl font-bold ${riskTone(result.riskPercent)}`}
                  >
                    {result.riskPercent === null ? "N/A" : `${result.riskPercent}%`}
                  </div>
                  <p className="text-xs tracking-wide text-muted-foreground uppercase">
                    {result.riskPercent === null ? "Risk not assessed" : "Overall risk"}
                  </p>
                </div>
              </div>

              <div className="mt-6 grid gap-4 sm:grid-cols-2">
                <Meter label="Fake review risk" value={result.fakeReviewPercent} />
                <Meter label="Dark pattern risk" value={result.darkPatternPercent} />
              </div>
              <p className="mt-5 text-sm leading-relaxed text-muted-foreground">{result.summary}</p>
            </div>

            <div className="grid gap-5 md:grid-cols-2">
              <div className="rounded-3xl border border-border bg-card p-5">
                <h3 className="mb-3 text-sm font-semibold tracking-wide uppercase">
                  Dark patterns
                </h3>
                <ul className="space-y-3">
                  {result.darkPatterns.length === 0 && (
                    <li className="text-sm text-muted-foreground">None detected.</li>
                  )}
                  {result.darkPatterns.map((d, i) => (
                    <li key={i} className="rounded-xl border border-border bg-background p-3">
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-sm font-medium">{d.name}</span>
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${sevTone(d.severity)}`}
                        >
                          {d.severity}
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">{d.evidence}</p>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="rounded-3xl border border-border bg-card p-5">
                <h3 className="mb-3 text-sm font-semibold tracking-wide uppercase">
                  Fake review signals
                </h3>
                <ul className="space-y-3">
                  {result.fakeReviewSignals.length === 0 && (
                    <li className="text-sm text-muted-foreground">
                      {result.reviewSampleCount === 0
                        ? "No review text was available to assess."
                        : "No suspicious review signals were detected in the analyzed sample."}
                    </li>
                  )}
                  {result.fakeReviewSignals.map((s, i) => (
                    <li key={i} className="rounded-xl border border-border bg-background p-3">
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-sm font-medium">{s.signal}</span>
                        <span
                          className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${sevTone(s.severity)}`}
                        >
                          {s.severity}
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-muted-foreground">{s.evidence}</p>
                    </li>
                  ))}
                </ul>
              </div>
            </div>

            <div className="rounded-3xl border border-primary/30 bg-primary/5 p-5">
              <h3 className="mb-3 text-sm font-semibold tracking-wide uppercase">
                What you should do
              </h3>
              <ul className="space-y-2">
                {result.suggestions.map((s, i) => (
                  <li key={i} className="flex gap-2 text-sm text-foreground/90">
                    <span className="text-primary">•</span>
                    {s}
                  </li>
                ))}
              </ul>
            </div>
          </section>
        )}

        <section className="mt-12">
          <div className="mb-4 flex items-center justify-between">
            <h2 className="flex items-center gap-2 text-lg font-semibold">
              <History className="size-4 text-primary" /> Scan history
            </h2>
            {history.length > 0 && (
              <button
                onClick={() => persist([])}
                className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-danger"
              >
                <Trash2 className="size-3.5" /> Clear
              </button>
            )}
          </div>
          {history.length > 0 && (
            <div className="relative mb-3">
              <Search className="absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <input
                value={historyQuery}
                onChange={(event) => setHistoryQuery(event.target.value)}
                placeholder="Search past scans..."
                className="w-full rounded-xl border border-input bg-card py-2.5 pl-10 pr-3 text-sm outline-none focus:border-ring focus:ring-2 focus:ring-ring/30"
              />
            </div>
          )}
          {history.length === 0 ? (
            <p className="rounded-2xl border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
              Your past scans will appear here.
            </p>
          ) : filteredHistory.length === 0 ? (
            <p className="rounded-2xl border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
              No scans match "{historyQuery}".
            </p>
          ) : (
            <ul className="space-y-2">
              {filteredHistory.map((h) => (
                <li key={h.id}>
                  <button
                    onClick={() => {
                      setResult(h);
                      setValue(h.input);
                      setMode(h.mode === "text" ? "text" : "url");
                      window.scrollTo({ top: 0, behavior: "smooth" });
                    }}
                    className="flex w-full items-center justify-between gap-4 rounded-2xl border border-border bg-card px-4 py-3 text-left transition-colors hover:border-primary/40"
                  >
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium">{h.productTitle}</span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {h.platform} · {new Date(h.at).toLocaleString()}
                      </span>
                    </span>
                    <span className={`font-display text-lg font-bold ${riskTone(h.riskPercent)}`}>
                      {h.riskPercent === null ? "N/A" : `${h.riskPercent}%`}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </main>
  );
}
