import { createFileRoute } from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import { useEffect, useState } from "react";
import {
  AlertTriangle,
  BadgeCheck,
  History,
  Link2,
  Loader2,
  MessageSquareText,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { scanListing, type ScanResult } from "@/lib/scan.functions";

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
  component: Index,
});

type HistoryItem = ScanResult & { id: string; at: number; input: string; mode: string };

const HISTORY_KEY = "trustscan.history.v1";

const verdictMeta = {
  buy: { label: "Safe to buy", tone: "text-success", ring: "border-success/40 bg-success/10" },
  caution: {
    label: "Buy with caution",
    tone: "text-warning",
    ring: "border-warning/40 bg-warning/10",
  },
  avoid: { label: "Better to avoid", tone: "text-danger", ring: "border-danger/40 bg-danger/10" },
} as const;

function riskTone(p: number) {
  if (p < 35) return "text-success";
  if (p < 65) return "text-warning";
  return "text-danger";
}

function sevTone(s: string) {
  if (s === "high") return "border-danger/40 bg-danger/10 text-danger";
  if (s === "medium") return "border-warning/40 bg-warning/10 text-warning";
  return "border-border bg-muted text-muted-foreground";
}

function Meter({ label, value }: { label: string; value: number }) {
  return (
    <div>
      <div className="mb-1.5 flex items-baseline justify-between">
        <span className="text-xs font-medium tracking-wide text-muted-foreground uppercase">
          {label}
        </span>
        <span className={`font-display text-sm font-bold ${riskTone(value)}`}>{value}%</span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full transition-all duration-700"
          style={{
            width: `${Math.max(2, Math.min(100, value))}%`,
            backgroundColor:
              value < 35 ? "var(--success)" : value < 65 ? "var(--warning)" : "var(--danger)",
          }}
        />
      </div>
    </div>
  );
}

function Index() {
  const scan = useServerFn(scanListing);
  const [mode, setMode] = useState<"url" | "text">("url");
  const [value, setValue] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ScanResult | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(HISTORY_KEY);
      if (raw) setHistory(JSON.parse(raw) as HistoryItem[]);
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

  const vm = result ? verdictMeta[result.verdict] : null;

  return (
    <main className="mx-auto min-h-screen w-full max-w-5xl px-5 pt-14 pb-24">
      <header className="text-center">
        <span className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-3 py-1 text-xs font-medium text-muted-foreground">
          <ShieldCheck className="size-3.5 text-primary" />
          Amazon · Flipkart · Meesho · Myntra · any store
        </span>
        <h1 className="mt-5 text-4xl leading-tight font-bold sm:text-5xl">
          Is this listing honest?
        </h1>
        <p className="mx-auto mt-3 max-w-xl text-sm text-muted-foreground sm:text-base">
          Paste a product link or its reviews. Get a risk score, the fake-review signals, the dark
          patterns used on you, and a straight answer on whether to buy.
        </p>
      </header>

      <section className="mt-9 rounded-3xl border border-border bg-card p-5 shadow-[var(--shadow-panel)] sm:p-6">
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
              {m === "url" ? <Link2 className="size-4" /> : <MessageSquareText className="size-4" />}
              {m === "url" ? "Product link" : "Paste reviews"}
            </button>
          ))}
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
            placeholder="Paste the product description, offer text and a few reviews here..."
            className="w-full resize-y rounded-xl border border-input bg-background px-4 py-3.5 text-sm outline-none focus:border-ring focus:ring-2 focus:ring-ring/30"
          />
        )}

        <button
          onClick={run}
          disabled={loading}
          className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-xl bg-primary px-5 py-3.5 text-sm font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-60 sm:w-auto"
        >
          {loading ? <Loader2 className="size-4 animate-spin" /> : <ShieldAlert className="size-4" />}
          {loading ? "Scanning listing..." : "Scan now"}
        </button>

        {error && (
          <p className="mt-3 flex items-center gap-2 text-sm text-danger">
            <AlertTriangle className="size-4" /> {error}
          </p>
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
                <p className={`mt-2 flex items-center gap-2 font-display text-lg font-bold ${vm.tone}`}>
                  <BadgeCheck className="size-5" /> {vm.label}
                </p>
                <p className="mt-1 max-w-lg text-sm text-muted-foreground">{result.verdictLine}</p>
              </div>
              <div className="text-right">
                <div className={`font-display text-6xl font-bold ${riskTone(result.riskPercent)}`}>
                  {result.riskPercent}%
                </div>
                <p className="text-xs tracking-wide text-muted-foreground uppercase">Overall risk</p>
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
              <h3 className="mb-3 text-sm font-semibold tracking-wide uppercase">Dark patterns</h3>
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
                  <li className="text-sm text-muted-foreground">None detected.</li>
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
            <h3 className="mb-3 text-sm font-semibold tracking-wide uppercase">What you should do</h3>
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
        {history.length === 0 ? (
          <p className="rounded-2xl border border-dashed border-border p-6 text-center text-sm text-muted-foreground">
            Your past scans will appear here.
          </p>
        ) : (
          <ul className="space-y-2">
            {history.map((h) => (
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
                    {h.riskPercent}%
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
