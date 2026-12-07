import { createOpenAI } from "@ai-sdk/openai";
import { createServerFn } from "@tanstack/react-start";
import { generateObject } from "ai";
import { z } from "zod";

const ScanInput = z.object({
  mode: z.enum(["url", "text"]),
  value: z.string().min(3).max(20000),
  depth: z.enum(["standard", "advanced"]).optional(),
});

const AnalysisSchema = z.object({
  riskPercent: z.number().min(0).max(100).nullable(),
  fakeReviewPercent: z.number().min(0).max(100).nullable(),
  darkPatternPercent: z.number().min(0).max(100).nullable(),
  verdict: z.enum(["buy", "caution", "avoid", "insufficient_data"]),
  verdictLine: z.string(),
  summary: z.string(),
  darkPatterns: z.array(
    z.object({
      name: z.string(),
      severity: z.enum(["low", "medium", "high"]),
      evidence: z.string(),
    }),
  ),
  fakeReviewSignals: z.array(
    z.object({
      signal: z.string(),
      severity: z.enum(["low", "medium", "high"]),
      evidence: z.string(),
    }),
  ),
  suggestions: z.array(z.string()),
});

const ReviewAssessmentSchema = z.object({
  reviewNumber: z.number().int().positive(),
  classification: z.enum(["likely_authentic", "suspicious", "uncertain"]),
  confidencePercent: z.number().min(0).max(100),
  reason: z.string(),
  text: z.string(),
});

export const ResultSchema = AnalysisSchema.extend({
  trustScore: z.number().min(0).max(100).nullable().optional(),
  dataCoverage: z
    .object({
      pageTextCharacters: z.number().int().nonnegative(),
      suppliedTextCharacters: z.number().int().nonnegative(),
      reviewSamples: z.number().int().nonnegative(),
      pageFetched: z.boolean(),
      pageTruncated: z.boolean(),
      completeWebsiteScan: z.boolean(),
      note: z.string(),
    })
    .optional(),
  productTitle: z.string(),
  platform: z.string(),
  productPrice: z.number().positive().nullable(),
  currency: z.string().nullable(),
  imageUrl: z.string().url().nullable(),
  rating: z.number().min(0).max(5).nullable(),
  reviewCount: z.number().int().nonnegative().nullable(),
  reviewSampleCount: z.number().int().nonnegative(),
  confidencePercent: z.number().min(0).max(100),
  analysisSource: z.enum([
    "openrouter",
    "heuristic",
    "insufficient_data",
    "sklearn_tfidf_logistic_regression",
    "text_pattern_rules",
  ]),
  reviewAssessments: z.array(ReviewAssessmentSchema).default([]),
});

export type ScanResult = z.infer<typeof ResultSchema>;

const STORES = [
  { domain: "amazon.in", label: "Amazon India" },
  { domain: "flipkart.com", label: "Flipkart" },
  { domain: "meesho.com", label: "Meesho" },
  { domain: "myntra.com", label: "Myntra" },
] as const;
const MAX_PAGE_BYTES = 2_000_000;
const MAX_REDIRECTS = 3;

type ProductMetadata = {
  productTitle: string;
  platform: string;
  productPrice: number | null;
  currency: string | null;
  imageUrl: string | null;
  rating: number | null;
  reviewCount: number | null;
  reviews: string[];
};

function isMarketplaceUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      (!url.port || url.port === "443") &&
      STORES.some(({ domain }) => host === domain || host.endsWith(`.${domain}`))
    );
  } catch {
    return false;
  }
}

function marketplaceFor(value: string): string {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return (
      STORES.find(({ domain }) => host === domain || host.endsWith(`.${domain}`))?.label ??
      "Unknown retailer"
    );
  } catch {
    return "Unknown retailer";
  }
}

function decodeHtml(value: string): string {
  return value
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&nbsp;|&#160;|&#xA0;/gi, " ")
    .replace(/&#8377;|&#x20b9;|&rupee;/gi, "₹")
    .replace(/&#(\d+);/g, (_, code: string) => {
      const point = Number(code);
      return point <= 0x10ffff ? String.fromCodePoint(point) : "";
    })
    .trim();
}

function stripHtml(html: string): string {
  return decodeHtml(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function readAttributes(tag: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  const pattern = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  for (const match of tag.matchAll(pattern)) {
    attributes[(match[1] ?? "").toLowerCase()] = decodeHtml(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attributes;
}

function parseNumeric(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const parsed = Number(String(value).replace(/[₹,\s]/g, ""));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function parseCount(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  const match = /^([\d,.]+)\s*([KMB])?$/i.exec(text);
  if (!match) return parseNumeric(value);
  const amount = Number((match[1] ?? "").replace(/,/g, ""));
  const multiplier =
    { K: 1_000, M: 1_000_000, B: 1_000_000_000 }[
      (match[2] ?? "").toUpperCase() as "K" | "M" | "B"
    ] ?? 1;
  return Number.isFinite(amount) ? Math.round(amount * multiplier) : null;
}

function findProduct(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const product = findProduct(item);
      if (product) return product;
    }
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const type = record["@type"];
  if (
    (typeof type === "string" && type.toLowerCase().includes("product")) ||
    (Array.isArray(type) &&
      type.some((entry) => typeof entry === "string" && entry.toLowerCase().includes("product")))
  ) {
    return record;
  }
  for (const child of Object.values(record)) {
    const product = findProduct(child);
    if (product) return product;
  }
  return null;
}

function findOffer(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const offer = findOffer(item);
      if (offer) return offer;
    }
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (record["price"] !== undefined || record["lowPrice"] !== undefined) return record;
  for (const child of Object.values(record)) {
    const offer = findOffer(child);
    if (offer) return offer;
  }
  return null;
}

function safeImageUrl(value: unknown, baseUrl: string): string | null {
  const raw =
    typeof value === "string"
      ? value
      : Array.isArray(value)
        ? value.find((entry) => safeImageUrl(entry, baseUrl) !== null)
        : typeof value === "object" && value !== null
          ? (value as Record<string, unknown>)["url"]
          : null;
  if (typeof raw !== "string") {
    if (typeof raw === "object" && raw !== null) {
      return safeImageUrl(raw, baseUrl);
    }
    return null;
  }
  try {
    const imageUrl = new URL(raw, baseUrl);
    return imageUrl.protocol === "https:" && !imageUrl.username && !imageUrl.password
      ? imageUrl.toString()
      : null;
  } catch {
    return null;
  }
}

function productMetadata(html: string, pageUrl: string): ProductMetadata {
  let title: string | null = null;
  let imageUrl: string | null = null;
  let price: number | null = null;
  let currency: string | null = null;
  let rating: number | null = null;
  let reviewCount: number | null = null;
  const reviews: string[] = [];

  for (const match of html.matchAll(
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    try {
      const parsed = JSON.parse(match[1] ?? "") as unknown;
      const product = findProduct(parsed);
      if (!product) continue;
      if (typeof product["name"] === "string") title = product["name"].trim() || title;
      imageUrl = safeImageUrl(product["image"], pageUrl) ?? imageUrl;
      const offer = findOffer(product["offers"]);
      if (offer) {
        price = parseNumeric(offer["price"] ?? offer["lowPrice"]) ?? price;
        currency = typeof offer["priceCurrency"] === "string" ? offer["priceCurrency"] : currency;
      }
      const aggregate =
        typeof product["aggregateRating"] === "object" && product["aggregateRating"] !== null
          ? (product["aggregateRating"] as Record<string, unknown>)
          : null;
      rating = parseNumeric(aggregate?.["ratingValue"]) ?? rating;
      reviewCount =
        parseCount(aggregate?.["reviewCount"] ?? aggregate?.["ratingCount"]) ?? reviewCount;
      const reviewEntries = Array.isArray(product["review"])
        ? product["review"]
        : product["review"]
          ? [product["review"]]
          : [];
      for (const entry of reviewEntries) {
        if (typeof entry !== "object" || entry === null) continue;
        const body = (entry as Record<string, unknown>)["reviewBody"];
        if (typeof body === "string" && body.trim().length >= 25) reviews.push(body.trim());
      }
      break;
    } catch {
      // Some retailer pages contain invalid or incomplete JSON-LD.
    }
  }

  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attributes = readAttributes(match[0]);
    const key = (
      attributes["itemprop"] ??
      attributes["property"] ??
      attributes["name"] ??
      ""
    ).toLowerCase();
    const content = attributes["content"] ?? "";
    if (!title && ["og:title", "twitter:title", "title"].includes(key)) title = content;
    if (!imageUrl && ["og:image", "twitter:image"].includes(key)) {
      imageUrl = safeImageUrl(content, pageUrl);
    }
    if (!price && ["product:price:amount", "og:price:amount", "price"].includes(key)) {
      price = parseNumeric(content);
    }
    if (
      !currency &&
      ["product:price:currency", "og:price:currency", "pricecurrency"].includes(key)
    ) {
      currency = content;
    }
    if (!rating && key === "ratingvalue") rating = parseNumeric(content);
    if (!reviewCount && ["reviewcount", "ratingcount"].includes(key)) {
      reviewCount = parseCount(content);
    }
  }

  if (!imageUrl && marketplaceFor(pageUrl) === "Amazon India") {
    for (const match of html.matchAll(/<img\b[^>]*>/gi)) {
      const attributes = readAttributes(match[0]);
      if ((attributes["id"] ?? "").toLowerCase() !== "landingimage") continue;
      imageUrl =
        safeImageUrl(attributes["data-old-hires"], pageUrl) ??
        safeImageUrl(attributes["src"], pageUrl) ??
        safeImageUrl(attributes["data-src"], pageUrl);
      break;
    }
  }

  if (!price && marketplaceFor(pageUrl) === "Amazon India") {
    for (const id of ["priceblock_dealprice", "priceblock_ourprice", "priceblock_saleprice"]) {
      const value = new RegExp(
        `<(?:span|div)\\b[^>]*id=["']${id}["'][^>]*>([\\s\\S]*?)<\\/(?:span|div)>`,
        "i",
      ).exec(html)?.[1];
      const priceMatch = /₹?\s*([\d,]+(?:\.\d{1,2})?)/.exec(stripHtml(value ?? ""));
      const candidate = parseNumeric(priceMatch?.[1]);
      if (candidate) {
        price = candidate;
        currency = "INR";
        break;
      }
    }
    if (!price) {
      const regionStart = html.search(
        /id=["'](?:corePriceDisplay_desktop_feature_div|apex_desktop)["']/i,
      );
      if (regionStart >= 0) {
        const region = html.slice(regionStart, regionStart + 12_000);
        for (const match of region.matchAll(
          /<span\b[^>]*class=["'][^"']*\ba-offscreen\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/gi,
        )) {
          const priceMatch = /₹?\s*([\d,]+(?:\.\d{1,2})?)/.exec(stripHtml(match[1] ?? ""));
          const candidate = parseNumeric(priceMatch?.[1]);
          if (candidate) {
            price = candidate;
            currency = "INR";
            break;
          }
        }
      }
    }
  }

  if (!price && marketplaceFor(pageUrl) === "Flipkart") {
    for (const match of html.matchAll(
      /<[^>]*class=["'][^"']*(?:Nx9bqj|_30jeq3)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|span)>/gi,
    )) {
      const priceMatch = /₹\s*([\d,]+(?:\.\d{1,2})?)/i.exec(stripHtml(match[1] ?? ""));
      const candidate = parseNumeric(priceMatch?.[1]);
      if (candidate) {
        price = candidate;
        currency = "INR";
        break;
      }
    }
  }

  if (reviews.length === 0) {
    for (const match of html.matchAll(
      /<(?:span|div|p)\b[^>]*itemprop=["']reviewBody["'][^>]*>([\s\S]*?)<\/(?:span|div|p)>/gi,
    )) {
      const body = stripHtml(match[1] ?? "");
      if (body.length >= 25) reviews.push(body);
      if (reviews.length >= 20) break;
    }
  }

  if (!title) {
    const pageTitle = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
    title = pageTitle ? stripHtml(pageTitle) : null;
  }

  return {
    productTitle: title || "Product details unavailable",
    platform: marketplaceFor(pageUrl),
    productPrice: price && price > 0 ? price : null,
    currency: currency || (price ? "INR" : null),
    imageUrl,
    rating: rating !== null && rating <= 5 ? rating : null,
    reviewCount,
    reviews: [...new Set(reviews)].slice(0, 20),
  };
}

async function fetchMarketplacePage(
  url: string,
): Promise<{ html: string; url: string; accessDeniedStatus: number | null }> {
  let currentUrl = url;
  for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount += 1) {
    const response = await fetch(currentUrl, {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36",
        "Accept-Language": "en-IN,en;q=0.9",
      },
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location || redirectCount === MAX_REDIRECTS) break;
      const nextUrl = new URL(location, currentUrl).toString();
      if (!isMarketplaceUrl(nextUrl)) break;
      currentUrl = nextUrl;
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      return { html: "", url: currentUrl, accessDeniedStatus: response.status };
    }
    if (!response.ok || !response.body) break;
    const contentType = response.headers.get("content-type") ?? "";
    if (contentType && !contentType.toLowerCase().includes("text/html")) break;

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let html = "";
    let bytesRead = 0;
    try {
      while (bytesRead < MAX_PAGE_BYTES) {
        const { done, value } = await reader.read();
        if (done) break;
        bytesRead += value.byteLength;
        html += decoder.decode(value, { stream: true });
      }
    } finally {
      await reader.cancel();
    }
    return { html: html + decoder.decode(), url: currentUrl, accessDeniedStatus: null };
  }
  return { html: "", url: currentUrl, accessDeniedStatus: null };
}

function emptyAnalysis(summary: string): z.infer<typeof AnalysisSchema> {
  return {
    riskPercent: null,
    fakeReviewPercent: null,
    darkPatternPercent: null,
    verdict: "insufficient_data",
    verdictLine: "The retailer did not expose enough product/review data to assess this listing.",
    summary,
    darkPatterns: [],
    fakeReviewSignals: [],
    suggestions: [
      "Open the product page and check the seller, return policy, and checkout total.",
      "Paste review samples below or use the browser extension to assess actual reviews.",
    ],
  };
}

function heuristicAnalysis(
  text: string,
  reviewSampleCount: number,
): z.infer<typeof AnalysisSchema> {
  if (text.trim().length < 80) {
    return emptyAnalysis("No readable product evidence was returned by the retailer.");
  }
  const urgency =
    /\b(only \d+ left|hurry|ends (today|tonight|soon)|flash sale|limited (stock|time)|selling fast|countdown)\b/i.test(
      text,
    );
  const discountClaims = /\b(save \d+%|(\d+)% off|was ₹|mrp|discount)\b/i.test(text);
  const repeatedPraise = /\b(amazing|excellent|perfect|best product|superb|highly recommend)\b/gi;
  const praiseCount = [...text.matchAll(repeatedPraise)].length;
  const genericReviews = /\b(good product|nice product|very good|awesome product)\b/gi;
  const genericCount = [...text.matchAll(genericReviews)].length;
  const darkPatternPercent = Math.min(95, 12 + (urgency ? 38 : 0) + (discountClaims ? 12 : 0));
  const fakeReviewPercent =
    reviewSampleCount === 0
      ? null
      : Math.min(95, 12 + Math.max(0, genericCount - 1) * 12 + Math.max(0, praiseCount - 2) * 8);
  const scores = [darkPatternPercent, fakeReviewPercent].filter(
    (score): score is number => score !== null,
  );
  const riskPercent = Math.round(scores.reduce((sum, score) => sum + score, 0) / scores.length);
  const verdict = riskPercent < 35 ? "buy" : riskPercent < 65 ? "caution" : "avoid";
  return {
    riskPercent,
    fakeReviewPercent,
    darkPatternPercent,
    verdict,
    verdictLine:
      verdict === "buy"
        ? "Lower signals were found in this sample; this does not guarantee a safe purchase."
        : verdict === "avoid"
          ? "Several risk signals were found. Verify independently before buying."
          : "Some risk signals were found. Check the listing details before buying.",
    summary:
      "This is a local text-pattern estimate because the OpenRouter API is not configured. It is not proof that reviews are fake.",
    darkPatterns: urgency
      ? [
          {
            name: "Urgency or scarcity wording",
            severity: "medium",
            evidence:
              "The supplied page text contains urgency language; confirm whether the offer is genuinely time-limited.",
          },
        ]
      : [],
    fakeReviewSignals:
      reviewSampleCount > 0 && (genericCount > 1 || praiseCount > 3)
        ? [
            {
              signal: "Repeated generic or promotional phrasing",
              severity: genericCount > 3 ? "high" : "medium",
              evidence:
                "Some supplied review samples use similar generic praise. Similar wording alone cannot establish fraud.",
            },
          ]
        : [],
    suggestions: [
      "Check several low-star and recent reviews, not only the highest-rated ones.",
      "Compare the displayed discount with the seller's price history when available.",
      "Confirm seller, return terms, and final price at checkout.",
    ],
  };
}

export const scanListing = createServerFn({ method: "POST" })
  .validator((input: unknown) => ScanInput.parse(input))
  .handler(async ({ data }): Promise<ScanResult> => {
    let pageUrl = "";
    let html = "";
    let accessDeniedStatus: number | null = null;
    let metadata: ProductMetadata = {
      productTitle: data.mode === "text" ? "Review text supplied" : "Product details unavailable",
      platform: "Review text",
      productPrice: null,
      currency: null,
      imageUrl: null,
      rating: null,
      reviewCount: null,
      reviews: [],
    };

    if (data.mode === "url") {
      if (!isMarketplaceUrl(data.value)) {
        throw new Error("Use an HTTPS product URL from Amazon.in, Flipkart, Meesho, or Myntra.");
      }
      pageUrl = data.value;
      try {
        const page = await fetchMarketplacePage(data.value);
        html = page.html;
        pageUrl = page.url;
        accessDeniedStatus = page.accessDeniedStatus;
        if (html) metadata = productMetadata(html, pageUrl);
      } catch {
        html = "";
      }
      metadata.platform = marketplaceFor(pageUrl);
    }

    const pageText = html
      ? stripHtml(html).slice(0, data.depth === "advanced" ? 20_000 : 8_000)
      : "";
    const reviewTexts =
      data.mode === "text"
        ? data.value
            .split(/\n\s*\n/)
            .map((review) => review.trim())
            .filter((review) => review.length >= 25)
            .slice(0, 30)
        : metadata.reviews;
    const reviewSampleCount = reviewTexts.length;
    const source = [
      pageText,
      reviewTexts.length ? `Actual review samples:\n${reviewTexts.join("\n\n")}` : "",
    ]
      .filter(Boolean)
      .join("\n\n")
      .slice(0, data.depth === "advanced" ? 24_000 : 10_000);
    const key = process.env["OPENROUTER_API_KEY"];

    let analysis: z.infer<typeof AnalysisSchema>;
    let analysisSource: ScanResult["analysisSource"];
    let confidencePercent = 0;

    if (source.length < 80) {
      analysis = emptyAnalysis(
        accessDeniedStatus
          ? `${metadata.platform} denied automated access (HTTP ${accessDeniedStatus}). Product details and reviews are unavailable for this scan; scores are withheld rather than guessed.`
          : "The retailer did not return readable product details or actual review text. Scores are withheld rather than guessed.",
      );
      analysisSource = "insufficient_data";
    } else if (!key) {
      analysis = heuristicAnalysis(source, reviewSampleCount);
      analysisSource = "heuristic";
      confidencePercent = Math.min(55, 20 + Math.min(reviewSampleCount, 10) * 3);
    } else {
      const openrouter = createOpenAI({
        baseURL: "https://openrouter.ai/api/v1",
        apiKey: key,
        headers: {
          "HTTP-Referer": "https://trust-scanner.app",
          "X-Title": "Trust Scanner",
        },
      });
      try {
        const { object } = await generateObject({
          model: openrouter("openai/gpt-4o-mini"),
          system: `You are a careful consumer-protection analyst. Analyze only evidence present in the supplied page/review text. Do not invent prices, ratings, review counts, or signals. Fake-review scores are allowed only when actual review samples are included; otherwise set fakeReviewPercent to null and fakeReviewSignals to []. A pattern is a suspicion, never proof that a review is fake. When source content is too limited, return null risk scores and verdict "insufficient_data". Return 0-100 risk scores and 3 practical buying suggestions. Verdict: buy below 35, caution 35-64, avoid 65 or above. ${data.depth === "advanced" ? "Separate observed evidence from inference and lower confidence when sources conflict." : "Be concise and evidence-based."}`,
          prompt: `Store: ${metadata.platform}\nProduct metadata extracted from structured page data: ${JSON.stringify(
            {
              title: metadata.productTitle,
              price: metadata.productPrice,
              currency: metadata.currency,
              rating: metadata.rating,
              reviewCount: metadata.reviewCount,
              actualReviewSampleCount: reviewSampleCount,
            },
          )}\n\nPage text and review samples:\n${source}`,
          schema: AnalysisSchema,
        });
        analysis = object;
        if (reviewSampleCount === 0) {
          analysis.fakeReviewPercent = null;
          analysis.fakeReviewSignals = [];
        }
        analysisSource = "openrouter";
        confidencePercent =
          source.length > 3000 && reviewSampleCount >= 3 ? 82 : source.length > 800 ? 62 : 40;
      } catch (error) {
        console.error("scanListing: OpenRouter request failed:", error);
        analysis = heuristicAnalysis(source, reviewSampleCount);
        analysisSource = "heuristic";
        confidencePercent = Math.min(45, 15 + Math.min(reviewSampleCount, 10) * 3);
      }
    }

    if (
      reviewSampleCount > 0 &&
      analysis.fakeReviewPercent === null &&
      analysis.fakeReviewSignals.length > 0
    ) {
      const severityScores = analysis.fakeReviewSignals.map((signal) =>
        signal.severity === "high" ? 75 : signal.severity === "medium" ? 50 : 25,
      );
      analysis.fakeReviewPercent = Math.round(
        severityScores.reduce((sum, score) => sum + score, 0) / severityScores.length,
      );
    }

    return ResultSchema.parse({
      ...analysis,
      productTitle: metadata.productTitle,
      platform: metadata.platform,
      productPrice: metadata.productPrice,
      currency: metadata.currency,
      imageUrl: metadata.imageUrl,
      rating: metadata.rating,
      reviewCount: metadata.reviewCount,
      reviewSampleCount,
      confidencePercent,
      analysisSource,
    });
  });
