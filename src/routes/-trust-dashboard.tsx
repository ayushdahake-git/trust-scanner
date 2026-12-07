import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useServerFn } from "@tanstack/react-start";
import {
  authenticateWithFastApi,
  clearApiSession,
  fetchApiAlerts,
  fetchApiDashboard,
  fetchApiHistory,
  fetchApiReport,
  getApiSession,
  isFastApiConfigured,
  markApiAlertRead,
  scanWithFastApi,
  type ApiAlert,
  type ApiDashboard,
  type ApiHistoryItem,
} from "@/lib/api-client";
import {
  AlertTriangle,
  BarChart3,
  Bell,
  ChevronDown,
  Gauge,
  Home,
  Info,
  Link2,
  Loader2,
  MessageCircle,
  Send,
  Settings,
  ShieldCheck,
  ShoppingCart,
  Star,
  X,
  Zap,
} from "lucide-react";
import { askTrustAssistant } from "@/lib/chat.functions";
import { scanListing, type ScanResult } from "@/lib/scan.functions";

type SavedScan = { id: string; scannedAt: number; result: ScanResult; url: string };
type ChatMessage = { role: "user" | "assistant"; text: string };
type IssueCard = { name: string; detail: string; level: string; kind: "pattern" | "review" };

function isSavedScan(value: unknown): value is SavedScan {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  const result = record["result"];
  if (typeof result !== "object" || result === null) return false;
  const scan = result as Record<string, unknown>;
  return (
    typeof record["id"] === "string" &&
    typeof record["scannedAt"] === "number" &&
    typeof record["url"] === "string" &&
    typeof scan["productTitle"] === "string" &&
    typeof scan["platform"] === "string" &&
    Array.isArray(scan["darkPatterns"]) &&
    Array.isArray(scan["fakeReviewSignals"]) &&
    Array.isArray(scan["suggestions"])
  );
}

export function TrustDashboardPage() {
  const scanServer = useServerFn(scanListing);
  const askAssistant = useServerFn(askTrustAssistant);
  const [url, setUrl] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [manualPrice, setManualPrice] = useState("");
  const [scanResult, setScanResult] = useState<ScanResult | null>(null);
  const [currentProductUrl, setCurrentProductUrl] = useState("");
  const [imageFailed, setImageFailed] = useState(false);
  const [reviewResult, setReviewResult] = useState<ScanResult | null>(null);
  const [reviewText, setReviewText] = useState("");
  const [reviewLoading, setReviewLoading] = useState(false);
  const [savedScans, setSavedScans] = useState<SavedScan[]>([]);
  const [chatOpen, setChatOpen] = useState(false);
  const [chatInput, setChatInput] = useState("");
  const [chatLoading, setChatLoading] = useState(false);
  const [chatError, setChatError] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      role: "assistant",
      text: "Hi! I can explain a scan or help you think through product risks. Reviews are estimates, not certainties.",
    },
  ]);
  const [showReviewForm, setShowReviewForm] = useState(false);
  const [activeTab, setActiveTab] = useState("Dark Patterns");
  const [activeNav, setActiveNav] = useState("Home");
  const [panelOpen, setPanelOpen] = useState(false);
  const [selectedIssue, setSelectedIssue] = useState<IssueCard | null>(null);
  const [apiEmail, setApiEmail] = useState("");
  const [apiPassword, setApiPassword] = useState("");
  const [apiMode, setApiMode] = useState<"login" | "register">("login");
  const [apiAccountEmail, setApiAccountEmail] = useState<string | null>(null);
  const [apiAccountError, setApiAccountError] = useState("");
  const [apiAccountBusy, setApiAccountBusy] = useState(false);
  const [apiDashboard, setApiDashboard] = useState<ApiDashboard | null>(null);
  const [apiHistory, setApiHistory] = useState<ApiHistoryItem[]>([]);
  const [apiAlerts, setApiAlerts] = useState<ApiAlert[]>([]);

  const navItems = [
    ["Home", Home],
    ["Scan Product", Link2],
    ["My Reports", BarChart3],
    ["Analytics", Gauge],
    ["Settings", Settings],
    ["About", Info],
  ] as const;

  const refreshApiData = useCallback(async () => {
    try {
      const [dashboard, history, alerts] = await Promise.all([
        fetchApiDashboard(),
        fetchApiHistory(),
        fetchApiAlerts(),
      ]);
      setApiDashboard(dashboard);
      setApiHistory(history);
      setApiAlerts(alerts);
      setApiAccountError("");
    } catch (requestError) {
      setApiAccountError(
        requestError instanceof Error ? requestError.message : "Could not load account data.",
      );
    }
  }, []);

  useEffect(() => {
    try {
      const saved = JSON.parse(
        window.localStorage.getItem("trustscan.dashboard.history.v1") ?? "[]",
      ) as unknown;
      if (Array.isArray(saved)) {
        const valid = saved.filter(isSavedScan).slice(0, 20);
        setSavedScans(valid);
        if (valid[0]) {
          setScanResult(valid[0].result);
          setCurrentProductUrl(valid[0].url);
          setUrl(valid[0].url);
        }
      }
    } catch {
      window.localStorage.removeItem("trustscan.dashboard.history.v1");
    }
    if (isFastApiConfigured) {
      const session = getApiSession();
      setApiAccountEmail(session.email);
      if (session.token) void refreshApiData();
    }
  }, [refreshApiData]);

  async function submitAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setApiAccountBusy(true);
    setApiAccountError("");
    try {
      await authenticateWithFastApi(apiMode, apiEmail, apiPassword);
      setApiAccountEmail(apiEmail.trim().toLowerCase());
      setApiPassword("");
      await refreshApiData();
    } catch (requestError) {
      setApiAccountError(
        requestError instanceof Error ? requestError.message : "Could not sign in.",
      );
    } finally {
      setApiAccountBusy(false);
    }
  }

  const risk = scanResult?.riskPercent ?? null;
  const productTitle = scanResult?.productTitle ?? "No product scanned yet";
  const hasResult = scanResult !== null;

  async function runScan() {
    if (!url.trim()) {
      setError("Paste a product URL from Amazon.in, Flipkart, Meesho, or Myntra.");
      return;
    }
    setLoading(true);
    setError("");
    setReviewResult(null);
    try {
      const input = { mode: "url" as const, value: url.trim() };
      const result =
        (await scanWithFastApi(input)) ??
        (await scanServer({ data: { ...input, depth: "advanced" } }));
      setScanResult(result);
      setCurrentProductUrl(url.trim());
      setImageFailed(false);
      setManualPrice("");
      const saved = {
        id: crypto.randomUUID(),
        scannedAt: Date.now(),
        result,
        url: url.trim(),
      };
      setSavedScans((current) => {
        const next = [saved, ...current].slice(0, 20);
        window.localStorage.setItem("trustscan.dashboard.history.v1", JSON.stringify(next));
        return next;
      });
      if (isFastApiConfigured && apiAccountEmail) await refreshApiData();
    } catch (scanError) {
      setError(scanError instanceof Error ? scanError.message : "Could not analyze this product.");
    } finally {
      setLoading(false);
    }
  }

  async function runReviewScan() {
    if (reviewText.trim().length < 25) {
      setError("Paste at least one full review (25 characters or more) to assess review signals.");
      return;
    }
    setReviewLoading(true);
    setError("");
    try {
      const input = { mode: "text" as const, value: reviewText.trim() };
      const result =
        (await scanWithFastApi(input)) ??
        (await scanServer({ data: { ...input, depth: "advanced" } }));
      setReviewResult(result);
    } catch (scanError) {
      setError(scanError instanceof Error ? scanError.message : "Could not assess these reviews.");
    } finally {
      setReviewLoading(false);
    }
  }

  async function sendChatMessage() {
    const question = chatInput.trim();
    if (!question || chatLoading) return;
    const nextMessages: ChatMessage[] = [...messages, { role: "user", text: question }];
    setMessages(nextMessages);
    setChatInput("");
    setChatError("");
    setChatLoading(true);
    try {
      const context = scanResult
        ? JSON.stringify({
            product: scanResult.productTitle,
            platform: scanResult.platform,
            price: scanResult.productPrice,
            currency: scanResult.currency,
            risk: scanResult.riskPercent,
            reviewRisk: scanResult.fakeReviewPercent,
            summary: scanResult.summary,
            suggestions: scanResult.suggestions,
          })
        : "";
      const response = await askAssistant({ data: { question, context } });
      setMessages((current) => [...current, { role: "assistant", text: response.answer }]);
    } catch (chatException) {
      setChatError(
        chatException instanceof Error ? chatException.message : "Chatbot request failed.",
      );
    } finally {
      setChatLoading(false);
    }
  }

  const verdict =
    risk === null
      ? "Scan for a verdict"
      : risk >= 65
        ? "Buy with Caution"
        : risk >= 35
          ? "Review Before Buying"
          : "Lower detected risk";
  const verdictTone =
    risk === null ? "unknown" : risk >= 65 ? "caution" : risk >= 35 ? "review" : "safe";
  const reviewAnalysis = reviewResult ?? scanResult;
  const formatPrice = (price: number | null | undefined, currency: string | null | undefined) => {
    if (price == null) return "Not available from page";
    try {
      return new Intl.NumberFormat("en-IN", {
        style: "currency",
        currency: currency || "INR",
        maximumFractionDigits: 2,
      }).format(price);
    } catch {
      return `${currency ?? ""} ${price}`;
    }
  };
  const issueCards: IssueCard[] = scanResult
    ? [
        ...(scanResult.darkPatterns ?? []).map((item) => ({
          name: item.name,
          detail: item.evidence,
          level: item.severity,
          kind: "pattern" as const,
        })),
        ...(scanResult.fakeReviewSignals ?? []).map((item) => ({
          name: item.signal,
          detail: item.evidence,
          level: item.severity,
          kind: "review" as const,
        })),
      ].slice(0, 4)
    : [];
  const currentReviews = reviewAnalysis?.reviewSampleCount ?? 0;
  const manualPriceValue = Number(manualPrice);
  const displayedPrice =
    scanResult?.productPrice ??
    (manualPrice.trim() && Number.isFinite(manualPriceValue) && manualPriceValue > 0
      ? manualPriceValue
      : null);
  const detailRows =
    activeTab === "Dark Patterns"
      ? scanResult?.darkPatterns.length
        ? scanResult.darkPatterns.map((item) => ({
            icon: "⚠",
            text: `${item.name}: ${item.evidence}`,
            level: item.severity,
            tone: item.severity,
          }))
        : scanResult
          ? [
              {
                icon: "ℹ",
                text: scanResult.dataCoverage?.pageFetched
                  ? scanResult.dataCoverage.pageTruncated
                    ? "No matching dark-pattern wording was found in the accessible page portion. The page scan was partial."
                    : "No matching dark-pattern wording was found in the accessible page text; this does not prove the listing is risk-free."
                  : `The listing text was unavailable, so dark patterns could not be assessed. ${scanResult.dataCoverage?.note ?? ""}`,
                level: "Coverage",
                tone: "low",
              },
            ]
          : []
      : activeTab === "Fake Reviews"
        ? reviewAnalysis?.fakeReviewSignals.length
          ? reviewAnalysis.fakeReviewSignals.map((item) => ({
              icon: "⚠",
              text: `${item.signal}: ${item.evidence}`,
              level: item.severity,
              tone: item.severity,
            }))
          : reviewAnalysis
            ? [
                {
                  icon: "ℹ",
                  text:
                    currentReviews > 0
                      ? "No specific suspicious wording was flagged in the supplied review samples. This is an estimate, not proof of authenticity."
                      : "No review text was accessible, so fake-review risk is not assessed. Paste review samples or analyze reviews visible on the retailer page with the browser extension.",
                  level: currentReviews > 0 ? "Estimate" : "No review data",
                  tone: "low",
                },
              ]
            : []
        : activeTab === "Pricing"
          ? displayedPrice !== null
            ? [
                {
                  icon: "●",
                  text: `${
                    scanResult?.productPrice !== null && scanResult?.productPrice !== undefined
                      ? "Price read from page"
                      : "Manual price (not verified)"
                  }: ${formatPrice(displayedPrice, scanResult?.currency)}`,
                  level:
                    scanResult?.productPrice !== null && scanResult?.productPrice !== undefined
                      ? "Page data"
                      : "Unverified",
                  tone: "low",
                },
              ]
            : scanResult
              ? [
                  {
                    icon: "ℹ",
                    text: `The retailer did not expose a readable price. Enter the visible price above to show it here; manually entered prices are not verified. ${scanResult.dataCoverage?.note ?? ""}`,
                    level: "Unavailable",
                    tone: "low",
                  },
                ]
              : []
          : (scanResult?.suggestions ?? []).map((item) => ({
              icon: "●",
              text: item,
              level: "Tip",
              tone: "low",
            }));

  return (
    <main className="ts-shell">
      <aside className="ts-sidebar">
        <div className="ts-brand">
          <span className="ts-brand-icon">
            <ShoppingCart />
          </span>
          <strong>
            Trust
            <br />
            Scanner
          </strong>
        </div>
        <p className="ts-brand-subtitle">
          AI-Driven E-commerce
          <br />
          Dark Pattern &amp; Fake Review
          <br />
          Detection System
        </p>

        <nav className="ts-nav" aria-label="Main navigation">
          {navItems.map(([label, Icon]) => (
            <button
              key={label}
              className={activeNav === label ? "is-active" : ""}
              type="button"
              onClick={() => {
                setActiveNav(label);
                if (label === "Scan Product") {
                  document.getElementById("ts-url")?.focus();
                } else if (label === "Home") {
                  window.scrollTo({ top: 0, behavior: "smooth" });
                } else {
                  setPanelOpen(true);
                }
              }}
            >
              <Icon /> <span>{label}</span>
            </button>
          ))}
        </nav>

        <div className="ts-bot-card">
          <div className="ts-bot" aria-hidden="true">
            <span className="ts-bot-ear left" />
            <span className="ts-bot-ear right" />
            <span className="ts-bot-eye left" />
            <span className="ts-bot-eye right" />
            <span className="ts-bot-smile" />
          </div>
          <span>Shop Smart...</span>
          <strong>Stay Safe!</strong>
        </div>
      </aside>

      <section className="ts-workspace">
        <header className="ts-topbar">
          <label className="ts-urlbar" htmlFor="ts-url">
            <Link2 />
            <input
              id="ts-url"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              onKeyDown={(event) => event.key === "Enter" && runScan()}
              placeholder="Paste an Amazon.in, Flipkart, Meesho, or Myntra product URL"
            />
          </label>
          <button className="ts-scan-button" type="button" onClick={runScan} disabled={loading}>
            {loading ? <Loader2 className="ts-spin" /> : <Zap />}
            {loading ? "Scanning" : "Scan Now"}
          </button>
          <button
            className="ts-bell"
            type="button"
            aria-label="Notifications"
            onClick={() => {
              setActiveNav("Notifications");
              setPanelOpen(true);
            }}
          >
            <Bell />
            <span />
          </button>
          <button
            className="ts-profile"
            type="button"
            onClick={() => {
              setActiveNav("Profile");
              setPanelOpen(true);
            }}
          >
            <span>{apiAccountEmail?.[0]?.toUpperCase() ?? "G"}</span>
            {apiAccountEmail ?? "Guest"}
            <ChevronDown />
          </button>
        </header>

        {error && (
          <p className="ts-error" role="alert">
            <AlertTriangle /> {error}
          </p>
        )}

        <div className="ts-banner">
          <div className="ts-chip">
            <span>AI</span>
          </div>
          <div>
            <strong>Analyze. Detect. Decide.</strong>
            <span>Find hidden tricks, fake reviews and risky products with the power of AI.</span>
          </div>
          <p>
            Powered by <b className="gemini">◆</b>{" "}
            <em>{isFastApiConfigured ? "scikit-learn + text signals" : "OpenRouter"}</em>
          </p>
        </div>

        <section className="ts-analysis">
          <article className="ts-product-card">
            <span className="ts-card-icon">
              <ShoppingCart />
            </span>
            <strong>Product Analysis</strong>
            <div className="ts-product-body">
              {scanResult?.imageUrl && !imageFailed ? (
                <img
                  className="ts-product-image"
                  src={scanResult.imageUrl}
                  alt={productTitle}
                  referrerPolicy="no-referrer"
                  onError={() => setImageFailed(true)}
                />
              ) : (
                <div className="ts-product-image ts-product-image-empty">
                  <ShoppingCart />
                  <span>{scanResult ? "Image unavailable" : "Scan a product"}</span>
                </div>
              )}
              <div className="ts-product-copy">
                <h1>{productTitle}</h1>
                {scanResult?.rating !== null && scanResult?.rating !== undefined ? (
                  <p>
                    <Star /> {scanResult.rating.toFixed(1)}
                    <span>
                      {scanResult.reviewCount === null
                        ? "Rating from listing"
                        : `(${scanResult.reviewCount.toLocaleString("en-IN")} ratings)`}
                    </span>
                  </p>
                ) : (
                  <p className="ts-product-unavailable">Rating not available from page</p>
                )}
                <div className="ts-price">
                  <strong>
                    {scanResult
                      ? formatPrice(displayedPrice, scanResult.currency)
                      : "Price appears after scan"}
                  </strong>
                </div>
                {scanResult?.productPrice === null && (
                  <label className="ts-manual-price">
                    <span>
                      {manualPrice
                        ? "Your entered price (not verified)"
                        : "Price hidden by store? Enter what you see"}
                    </span>
                    <input
                      type="number"
                      min="0.01"
                      step="0.01"
                      value={manualPrice}
                      onChange={(event) => setManualPrice(event.target.value)}
                      placeholder="₹ price"
                    />
                  </label>
                )}
                <div className="ts-delivery">
                  <span className="green">{scanResult?.platform ?? "Supported stores"}</span>
                  <span className="blue">
                    {scanResult?.productPrice
                      ? "Current page price"
                      : "Price may be blocked by store"}
                  </span>
                </div>
                {currentProductUrl && (
                  <a href={currentProductUrl} target="_blank" rel="noreferrer">
                    View Product →
                  </a>
                )}
              </div>
            </div>
          </article>

          <article className={`ts-verdict-card ${verdictTone}`}>
            <div className="ts-verdict-icon">!</div>
            <div className="ts-verdict-copy">
              <strong>Overall Verdict</strong>
              <h2>{verdict}</h2>
              <p>
                {hasResult
                  ? scanResult.summary
                  : "Paste a supported product link and scan to get an evidence-based result."}
              </p>
              <span className="ts-trust-score">
                Product trust score:{" "}
                <strong>
                  {scanResult?.trustScore ?? (risk === null ? "N/A" : 100 - risk)}
                  {risk === null && scanResult?.trustScore == null ? "" : "/100"}
                </strong>
              </span>
            </div>
            <div
              className="ts-risk-ring"
              style={{
                background:
                  risk === null
                    ? "#3d3d5a"
                    : `conic-gradient(#ff5a68 0 ${risk * 0.72}%, #ffb04a ${risk * 0.72}% ${risk}%, #3d272f ${risk}% 100%)`,
              }}
            >
              <span>
                <strong>{risk === null ? "—" : `${risk}%`}</strong>
                <small>
                  {scanResult
                    ? `${scanResult.analysisSource} · ${scanResult.confidencePercent}% confidence`
                    : "No scan yet"}
                </small>
              </span>
            </div>
          </article>
        </section>

        <section className="ts-issues">
          <p className="ts-issues-title">
            <span>▣</span> Detected Issues
          </p>
          <div className="ts-issue-grid">
            {issueCards.map((issue, index) => (
              <article
                className={`ts-issue ts-issue-${index % 4}`}
                key={`${issue.kind}-${issue.name}`}
                role="button"
                tabIndex={0}
                onClick={() => setSelectedIssue(issue)}
                onKeyDown={(event) => event.key === "Enter" && setSelectedIssue(issue)}
              >
                <div className="ts-issue-glyph">{issue.kind === "pattern" ? "⚠" : "▰"}</div>
                <div>
                  <strong>{issue.name}</strong>
                  <span>{issue.level} signal</span>
                  <p>{issue.detail}</p>
                  <b>{issue.kind === "review" ? "Review signal" : "Listing signal"}</b>
                </div>
                <small>›</small>
              </article>
            ))}
            {!scanResult && (
              <p className="ts-empty-feature">
                Scan a supported product to see evidence-based issue cards.
              </p>
            )}
            {scanResult && issueCards.length === 0 && (
              <p className="ts-empty-feature">
                No specific issue signals were returned for this scan.
              </p>
            )}
          </div>
        </section>

        <section className="ts-bottom-grid">
          <article className="ts-detailed">
            <h3>
              <span>▣</span> Detailed Analysis
            </h3>
            <div className="ts-tabs">
              {(["Dark Patterns", "Fake Reviews", "Pricing", "Others"] as const).map((tab) => (
                <button
                  key={tab}
                  type="button"
                  className={activeTab === tab ? "is-active" : ""}
                  onClick={() => setActiveTab(tab)}
                >
                  {tab}
                </button>
              ))}
            </div>
            {detailRows.map((row) => (
              <div className="ts-detail-row" key={row.text}>
                <span className={row.tone === "low" ? "good" : ""}>{row.icon}</span>
                <p>{row.text}</p>
                <b className={row.tone}>{row.level}</b>
              </div>
            ))}
            {detailRows.length === 0 && (
              <p className="ts-empty-analysis">
                {scanResult
                  ? `No ${activeTab.toLowerCase()} evidence was found in the available scan data.`
                  : "Run a scan to populate this analysis."}
              </p>
            )}
          </article>

          <article className="ts-review">
            <h3>
              <Star /> Review Analysis
              <button
                type="button"
                className="ts-review-toggle"
                onClick={() => setShowReviewForm((visible) => !visible)}
              >
                {showReviewForm ? "Hide review checker" : "Check review samples"}
              </button>
            </h3>
            <div className="ts-review-content">
              <div
                className="ts-review-ring"
                style={{
                  background:
                    reviewAnalysis?.fakeReviewPercent == null
                      ? "#3d456b"
                      : `conic-gradient(#ff5d55 0 ${reviewAnalysis.fakeReviewPercent}%, #43568f ${reviewAnalysis.fakeReviewPercent}% 100%)`,
                }}
              >
                <span>
                  <strong>
                    {reviewAnalysis?.fakeReviewPercent == null
                      ? "—"
                      : `${reviewAnalysis.fakeReviewPercent}%`}
                  </strong>
                  <small>Suspicion estimate</small>
                  <em>{currentReviews ? `${currentReviews} samples` : "No samples"}</em>
                </span>
              </div>
              <div className="ts-review-bars">
                {(reviewAnalysis?.fakeReviewSignals ?? []).slice(0, 4).map((signal) => (
                  <p key={signal.signal} title={signal.evidence}>
                    <i className={signal.severity} /> {signal.signal}
                  </p>
                ))}
                {currentReviews === 0 && (
                  <p className="ts-no-review-data">
                    No actual review samples found on the page. Paste reviews to assess language
                    patterns.
                  </p>
                )}
                {currentReviews > 0 && (reviewAnalysis?.fakeReviewSignals ?? []).length === 0 && (
                  <p className="ts-no-review-data">
                    No specific suspicious patterns were reported.
                  </p>
                )}
              </div>
            </div>
          </article>
        </section>

        {showReviewForm && (
          <section className="ts-review-form">
            <div>
              <span className="ts-review-form-icon">
                <MessageCircle />
              </span>
              <div>
                <h3>Review authenticity check</h3>
                <p>
                  Paste customer review text (separate reviews with a blank line). We estimate
                  patterns; we cannot verify reviewer identities or prove authenticity.
                </p>
              </div>
            </div>
            <textarea
              value={reviewText}
              onChange={(event) => setReviewText(event.target.value)}
              rows={4}
              placeholder={
                "The product arrived quickly and works well...\n\nGood product, very nice..."
              }
            />
            <button type="button" onClick={runReviewScan} disabled={reviewLoading}>
              {reviewLoading ? <Loader2 className="ts-spin" /> : <ShieldCheck />}
              {reviewLoading ? "Assessing samples..." : "Analyze review samples"}
            </button>
            {reviewResult && (
              <p className="ts-review-result-note">
                Assessed {reviewResult.reviewSampleCount} review samples ·{" "}
                {reviewResult.analysisSource} analysis · {reviewResult.confidencePercent}%
                confidence estimate
              </p>
            )}
          </section>
        )}

        <section className="ts-summary">
          <article className="ts-risk-summary">
            <h3>
              <BarChart3 /> Risk Summary
            </h3>
            {[
              {
                label: "Dark pattern",
                value: scanResult?.darkPatternPercent ?? null,
                color: "#ef6f79",
              },
              {
                label: "Review suspicion",
                value: reviewAnalysis?.fakeReviewPercent ?? null,
                color: "#5e79e8",
              },
              {
                label: "Overall",
                value: scanResult?.riskPercent ?? null,
                color: "#52c5f1",
              },
            ].map(({ label, value, color }) => (
              <div className="ts-summary-row" key={label}>
                <span>{label}</span>
                <div>
                  <i style={{ width: `${value ?? 0}%`, background: color }} />
                </div>
                <b>{value === null ? "N/A" : `${value}%`}</b>
              </div>
            ))}
          </article>

          <article className="ts-insights">
            <h3>
              <Zap /> Key Insights
            </h3>
            {scanResult ? (
              <>
                <p>{scanResult.summary}</p>
                {scanResult.suggestions.slice(0, 3).map((suggestion) => (
                  <p key={suggestion}>✓ {suggestion}</p>
                ))}
              </>
            ) : (
              <p>
                Scan a listing to see observations and practical suggestions based on available
                evidence.
              </p>
            )}
          </article>

          <article className="ts-cta">
            <ShieldCheck />
            <div>
              <strong>Shop Smart. Stay Protected.</strong>
              <span>Let AI protect you from online shopping traps</span>
              <button type="button" onClick={() => document.getElementById("ts-url")?.focus()}>
                Scan Another Product →
              </button>
            </div>
          </article>
        </section>
        {selectedIssue && (
          <div
            className="ts-modal-backdrop"
            role="presentation"
            onClick={() => setSelectedIssue(null)}
          >
            <article
              className="ts-modal"
              role="dialog"
              aria-modal="true"
              aria-label={`${selectedIssue.name} details`}
              onClick={(event) => event.stopPropagation()}
            >
              <button
                type="button"
                className="ts-modal-close"
                onClick={() => setSelectedIssue(null)}
              >
                ×
              </button>
              <span className="ts-modal-kicker">Detected issue</span>
              <h2>{selectedIssue.name}</h2>
              <p>{selectedIssue.detail}</p>
              <b>{selectedIssue.level}</b>
            </article>
          </div>
        )}
        {panelOpen && (
          <div
            className="ts-modal-backdrop"
            role="presentation"
            onClick={() => setPanelOpen(false)}
          >
            <article
              className="ts-modal ts-info-modal"
              role="dialog"
              aria-modal="true"
              aria-label={activeNav}
              onClick={(event) => event.stopPropagation()}
            >
              <button type="button" className="ts-modal-close" onClick={() => setPanelOpen(false)}>
                ×
              </button>
              <span className="ts-modal-kicker">{activeNav}</span>
              {activeNav === "Notifications" ? (
                <>
                  <h2>{apiAlerts.filter((alert) => !alert.read).length} protection updates</h2>
                  <p>
                    {apiAccountEmail
                      ? "Alerts are saved to your account."
                      : "Sign in to sync risk alerts across sessions."}
                  </p>
                  <div className="ts-report-list">
                    {apiAlerts.map((alert) => (
                      <button
                        key={alert.id}
                        type="button"
                        onClick={async () => {
                          if (!alert.read) {
                            await markApiAlertRead(alert.id);
                            await refreshApiData();
                          }
                        }}
                      >
                        <span>
                          {alert.title}: {alert.message}
                        </span>
                        <b>{alert.read ? "Read" : "New"}</b>
                      </button>
                    ))}
                  </div>
                </>
              ) : activeNav === "Profile" ? (
                <>
                  <h2>{apiAccountEmail ?? "Account"}</h2>
                  {!isFastApiConfigured ? (
                    <p>FastAPI is optional. Configure VITE_API_BASE_URL to enable accounts.</p>
                  ) : apiAccountEmail ? (
                    <>
                      <p>Signed in. Scans are saved to your PostgreSQL account history.</p>
                      <button
                        type="button"
                        onClick={() => {
                          clearApiSession();
                          setApiAccountEmail(null);
                          setApiDashboard(null);
                          setApiHistory([]);
                          setApiAlerts([]);
                        }}
                      >
                        Sign out
                      </button>
                    </>
                  ) : (
                    <form className="ts-account-form" onSubmit={submitAccount}>
                      <label>
                        Email
                        <input
                          type="email"
                          autoComplete="email"
                          value={apiEmail}
                          onChange={(event) => setApiEmail(event.target.value)}
                          required
                        />
                      </label>
                      <label>
                        Password {apiMode === "register" && "(at least 12 characters)"}
                        <input
                          type="password"
                          autoComplete={
                            apiMode === "register" ? "new-password" : "current-password"
                          }
                          minLength={apiMode === "register" ? 12 : 1}
                          value={apiPassword}
                          onChange={(event) => setApiPassword(event.target.value)}
                          required
                        />
                      </label>
                      <button type="submit" disabled={apiAccountBusy}>
                        {apiAccountBusy
                          ? "Please wait..."
                          : apiMode === "register"
                            ? "Create account"
                            : "Sign in"}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setApiMode(apiMode === "login" ? "register" : "login");
                          setApiAccountError("");
                        }}
                      >
                        {apiMode === "login" ? "Create a new account" : "I already have an account"}
                      </button>
                    </form>
                  )}
                  {apiAccountError && (
                    <p className="ts-error" role="alert">
                      {apiAccountError}
                    </p>
                  )}
                </>
              ) : activeNav === "My Reports" ? (
                <>
                  <h2>{savedScans.length ? "Saved scan reports" : "No saved reports yet"}</h2>
                  <p>
                    {apiAccountEmail
                      ? `${apiHistory.length} reports synced to your account; ${savedScans.length} also saved on this device.`
                      : "Local reports stay in this browser. Sign in to save them in PostgreSQL."}
                  </p>
                  <div className="ts-report-list">
                    {apiHistory.map((saved) => (
                      <button
                        key={`api-${saved.id}`}
                        type="button"
                        onClick={async () => {
                          try {
                            setScanResult(await fetchApiReport(saved.id));
                            setCurrentProductUrl("");
                            setPanelOpen(false);
                          } catch (requestError) {
                            setApiAccountError(
                              requestError instanceof Error
                                ? requestError.message
                                : "Could not open this report.",
                            );
                          }
                        }}
                      >
                        <span>
                          {saved.productTitle} · {saved.platform}
                        </span>
                        <b>{saved.riskPercent === null ? "N/A" : `${saved.riskPercent}%`}</b>
                      </button>
                    ))}
                    {savedScans.map((saved) => (
                      <button
                        key={saved.id}
                        type="button"
                        onClick={() => {
                          setScanResult(saved.result);
                          setCurrentProductUrl(saved.url);
                          setUrl(saved.url);
                          setImageFailed(false);
                          setPanelOpen(false);
                        }}
                      >
                        <span>{saved.result.productTitle}</span>
                        <b>
                          {saved.result.riskPercent === null
                            ? "N/A"
                            : `${saved.result.riskPercent}%`}
                        </b>
                      </button>
                    ))}
                  </div>
                </>
              ) : activeNav === "Analytics" ? (
                <>
                  <h2>Risk analytics</h2>
                  <p>
                    {apiDashboard
                      ? `Account totals: ${apiDashboard.totalWebsitesScanned} websites scanned, ${apiDashboard.fakeReviewsDetected} review samples flagged, and ${apiDashboard.darkPatternsDetected} dark-pattern signals. Average trust score: ${apiDashboard.averageTrustScore ?? "N/A"}.`
                      : `Current estimate: ${risk === null ? "not available" : `${risk}% overall risk`}. Review suspicion: ${reviewAnalysis?.fakeReviewPercent == null ? "not assessed" : `${reviewAnalysis.fakeReviewPercent}%`}. Sign in to view account-wide metrics.`}
                  </p>
                </>
              ) : activeNav === "Settings" ? (
                <>
                  <h2>Scan settings</h2>
                  <p>
                    {isFastApiConfigured
                      ? "Scans use the FastAPI service when configured. The existing TanStack scan and chat services remain available."
                      : "FastAPI is not configured in this browser. Set VITE_API_BASE_URL and start the API to enable accounts and persistent scan storage."}
                  </p>
                  <p>
                    OpenRouter credentials remain server-side; never paste API keys into the
                    browser.
                  </p>
                </>
              ) : (
                <>
                  <h2>About Trust Scanner</h2>
                  <p>
                    AI-assisted e-commerce review and dark-pattern analysis for safer buying
                    decisions.
                  </p>
                </>
              )}
            </article>
          </div>
        )}
        {chatOpen ? (
          <section className="ts-chat-window" aria-label="Trust Scanner shopping assistant">
            <header>
              <span className="ts-chat-avatar">
                <ShieldCheck />
              </span>
              <div>
                <strong>Trust Assistant</strong>
                <small>Shopping risk guide · OpenRouter</small>
              </div>
              <button type="button" aria-label="Close chat" onClick={() => setChatOpen(false)}>
                <X />
              </button>
            </header>
            <div className="ts-chat-messages" aria-live="polite">
              {messages.map((message, index) => (
                <p className={`ts-chat-message ${message.role}`} key={`${message.role}-${index}`}>
                  {message.text}
                </p>
              ))}
              {chatLoading && (
                <p className="ts-chat-message assistant">Checking the scan context…</p>
              )}
              {chatError && <p className="ts-chat-error">{chatError}</p>}
            </div>
            <form
              className="ts-chat-input"
              onSubmit={(event) => {
                event.preventDefault();
                void sendChatMessage();
              }}
            >
              <input
                value={chatInput}
                onChange={(event) => setChatInput(event.target.value)}
                maxLength={1000}
                placeholder="Ask about this product..."
                aria-label="Ask the assistant"
              />
              <button type="submit" disabled={chatLoading || !chatInput.trim()} aria-label="Send">
                <Send />
              </button>
            </form>
          </section>
        ) : (
          <button
            type="button"
            className="ts-chat-launcher"
            aria-label="Open shopping assistant"
            onClick={() => setChatOpen(true)}
          >
            <MessageCircle />
            <span>Ask Trust AI</span>
          </button>
        )}
      </section>
    </main>
  );
}
