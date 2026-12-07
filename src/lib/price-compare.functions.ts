import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";

const CompareInput = z.object({
  amazonUrl: z.string().url().max(2048),
  flipkartUrl: z.string().url().max(2048),
  amazonManualPrice: z.number().positive().max(100_000_000).optional(),
  flipkartManualPrice: z.number().positive().max(100_000_000).optional(),
});

const MAX_PAGE_BYTES = 1_000_000;
const MAX_REDIRECTS = 3;

type Store = "Amazon.in" | "Flipkart";

export type StorePrice = {
  store: Store;
  url: string;
  price: number | null;
  source: "page" | "manual" | "unavailable";
  note: string;
  title: string | null;
  imageUrl: string | null;
  rating: number | null;
  reviewCount: number | null;
};

export type PriceComparison = {
  amazon: StorePrice;
  flipkart: StorePrice;
};

function isAllowedStoreUrl(value: string, store: Store): boolean {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const domain = store === "Amazon.in" ? "amazon.in" : "flipkart.com";
    const isAmazonShortLink = store === "Amazon.in" && host === "amzn.in";
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      (!url.port || url.port === "443") &&
      (isAmazonShortLink || host === domain || host.endsWith(`.${domain}`))
    );
  } catch {
    return false;
  }
}

type ProductPage = { html: string; finalUrl: string };

async function readPage(url: string, store: Store): Promise<ProductPage> {
  let currentUrl = url;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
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
      if (!location || redirects === MAX_REDIRECTS) return { html: "", finalUrl: currentUrl };
      const nextUrl = new URL(location, currentUrl).toString();
      if (!isAllowedStoreUrl(nextUrl, store)) return { html: "", finalUrl: currentUrl };
      currentUrl = nextUrl;
      continue;
    }
    if (!response.ok || !response.body) return { html: "", finalUrl: currentUrl };

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "";
    let bytesRead = 0;
    while (bytesRead < MAX_PAGE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      bytesRead += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
    await reader.cancel();
    return { html: text + decoder.decode(), finalUrl: currentUrl };
  }
  return { html: "", finalUrl: currentUrl };
}

function parsePrice(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const normalized = String(value)
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;|&#xA0;/gi, " ")
    .replace(/&#8377;|&#x20b9;|&rupee;/gi, "₹")
    .replace(/[₹,\s]/g, "");
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null;
  const price = Number(normalized);
  return Number.isFinite(price) && price > 0 ? price : null;
}

function priceFromJsonLd(value: unknown): number | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const price = priceFromJsonLd(item);
      if (price !== null) return price;
    }
    return null;
  }
  if (typeof value !== "object" || value === null) return null;

  const record = value as Record<string, unknown>;
  const currency = record["priceCurrency"];
  const candidates = [record["price"], record["lowPrice"]];
  if (currency === undefined || currency === "INR") {
    for (const candidate of candidates) {
      const price = parsePrice(candidate);
      if (price !== null) return price;
    }
  }

  for (const child of Object.values(record)) {
    const price = priceFromJsonLd(child);
    if (price !== null) return price;
  }
  return null;
}

function attributes(tag: string): Record<string, string> {
  const result: Record<string, string> = {};
  const pattern = /([a-zA-Z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  for (const match of tag.matchAll(pattern)) {
    result[(match[1] ?? "").toLowerCase()] = match[2] ?? match[3] ?? match[4] ?? "";
  }
  return result;
}

function canonicalProductUrl(html: string, store: Store, fallbackUrl: string): string {
  let candidate: string | undefined;
  for (const match of html.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = attributes(match[0]);
    if ((attrs["rel"] ?? "").toLowerCase().split(/\s+/).includes("canonical")) {
      candidate = attrs["href"];
      break;
    }
  }

  if (!candidate) {
    for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
      const attrs = attributes(match[0]);
      if ((attrs["property"] ?? "").toLowerCase() === "og:url") {
        candidate = attrs["content"];
        break;
      }
    }
  }

  try {
    const resolved = candidate ? new URL(candidate, fallbackUrl).toString() : fallbackUrl;
    return isAllowedStoreUrl(resolved, store) ? resolved : fallbackUrl;
  } catch {
    return fallbackUrl;
  }
}

type ProductMetadata = Pick<StorePrice, "title" | "imageUrl" | "rating" | "reviewCount">;

function decodeHtml(value: string): string {
  return value
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&nbsp;|&#160;|&#xA0;/gi, " ")
    .replace(/&#8377;|&#x20b9;|&rupee;/gi, "₹")
    .trim();
}

function parseNumber(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const parsed = Number(String(value).replace(/[,\s]/g, ""));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function parseCount(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const match = /^\s*([\d,.]+)\s*([KMB])?\s*$/i.exec(String(value));
  if (!match) return null;
  const amount = Number((match[1] ?? "").replace(/,/g, ""));
  const multiplier =
    { K: 1_000, M: 1_000_000, B: 1_000_000_000 }[
      (match[2] ?? "").toUpperCase() as "K" | "M" | "B"
    ] ?? 1;
  return Number.isFinite(amount) ? Math.round(amount * multiplier) : null;
}

function productFromJsonLd(value: unknown): Record<string, unknown> | null {
  if (Array.isArray(value)) {
    for (const item of value) {
      const product = productFromJsonLd(item);
      if (product) return product;
    }
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const types = record["@type"];
  if (
    (typeof types === "string" && types.toLowerCase().includes("product")) ||
    (Array.isArray(types) &&
      types.some((type) => typeof type === "string" && type.toLowerCase().includes("product")))
  ) {
    return record;
  }
  for (const child of Object.values(record)) {
    const product = productFromJsonLd(child);
    if (product) return product;
  }
  return null;
}

function metadataImage(value: unknown): string | null {
  const candidate = Array.isArray(value) ? value[0] : value;
  const raw =
    typeof candidate === "string"
      ? candidate
      : typeof candidate === "object" && candidate !== null
        ? (candidate as Record<string, unknown>)["url"]
        : null;
  if (typeof raw !== "string") return null;
  try {
    const url = new URL(raw.startsWith("//") ? `https:${raw}` : raw);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function amazonProductImage(html: string): string | null {
  for (const match of html.matchAll(/<img\b[^>]*>/gi)) {
    const attrs = attributes(match[0]);
    if ((attrs["id"] ?? "").toLowerCase() !== "landingimage") continue;

    for (const key of ["data-old-hires", "src", "data-src"]) {
      const imageUrl = metadataImage(decodeHtml(attrs[key] ?? ""));
      if (imageUrl) return imageUrl;
    }

    try {
      const images = JSON.parse(decodeHtml(attrs["data-a-dynamic-image"] ?? ""));
      if (typeof images === "object" && images !== null) {
        const imageUrl = metadataImage(Object.keys(images)[0]);
        if (imageUrl) return imageUrl;
      }
    } catch {
      // Ignore malformed image metadata and fall back to page metadata.
    }
    break;
  }
  return null;
}

function extractProductMetadata(html: string, store: Store): ProductMetadata {
  let title: string | null = null;
  let imageUrl: string | null = null;
  let rating: number | null = null;
  let reviewCount: number | null = null;

  for (const match of html.matchAll(
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    try {
      const product = productFromJsonLd(JSON.parse(match[1] ?? ""));
      if (!product) continue;
      const aggregate = product["aggregateRating"];
      const aggregateRating =
        typeof aggregate === "object" && aggregate !== null
          ? (aggregate as Record<string, unknown>)
          : {};
      title = typeof product["name"] === "string" ? product["name"].trim() || null : title;
      imageUrl = metadataImage(product["image"]) ?? imageUrl;
      rating = parseNumber(aggregateRating["ratingValue"]) ?? rating;
      reviewCount =
        parseCount(aggregateRating["reviewCount"] ?? aggregateRating["ratingCount"]) ?? reviewCount;
      break;
    } catch {
      // Ignore malformed structured data and inspect the page's metadata tags.
    }
  }

  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = attributes(match[0]);
    const key = (attrs["itemprop"] ?? attrs["property"] ?? attrs["name"] ?? "").toLowerCase();
    const content = decodeHtml(attrs["content"] ?? "");
    if (!content) continue;
    if (!title && (key === "og:title" || key === "twitter:title" || key === "title")) {
      title = content;
    } else if (!imageUrl && (key === "og:image" || key === "twitter:image")) {
      imageUrl = metadataImage(content);
    } else if (!rating && key === "ratingvalue") {
      rating = parseNumber(content);
    } else if (!reviewCount && (key === "reviewcount" || key === "ratingcount")) {
      reviewCount = parseCount(content);
    }
  }

  if (store === "Amazon.in") {
    imageUrl = amazonProductImage(html) ?? imageUrl;
  }

  if (!title) {
    const pageTitle = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
    title = pageTitle ? decodeHtml(pageTitle.replace(/<[^>]*>/g, " ")) || null : null;
  }

  return { title, imageUrl, rating, reviewCount };
}

function visiblePagePrice(html: string, store: Store): number | null {
  if (store === "Amazon.in") {
    const priceBlockIds = ["priceblock_dealprice", "priceblock_ourprice", "priceblock_saleprice"];
    for (const id of priceBlockIds) {
      const tag = new RegExp(
        `<(?:span|div)\\b[^>]*id=["']${id}["'][^>]*>([\\s\\S]*?)<\\/(?:span|div)>`,
        "i",
      ).exec(html)?.[1];
      const price = parsePrice(decodeHtml(tag ?? ""));
      if (price !== null) return price;
    }

    for (const id of ["corePriceDisplay_desktop_feature_div", "apex_desktop"]) {
      const start = html.search(new RegExp(`id=["']${id}["']`, "i"));
      if (start < 0) continue;
      const region = html.slice(start, start + 12000);
      for (const match of region.matchAll(
        /<span\b[^>]*class=["'][^"']*\ba-offscreen\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/gi,
      )) {
        const price = parsePrice(decodeHtml(match[1] ?? ""));
        if (price !== null) return price;
      }
    }

    const wholePrice = html.match(
      /<span\b[^>]*class=["'][^"']*\ba-price-whole\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i,
    )?.[1];
    return wholePrice ? parsePrice(decodeHtml(wholePrice).replace(/[.,]\s*$/, "")) : null;
  }

  for (const match of html.matchAll(
    /<[^>]*class=["'][^"']*(?:Nx9bqj|_30jeq3)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|span)>/gi,
  )) {
    const visiblePrice = /₹\s*([\d,]+(?:\.\d{1,2})?)/i.exec(
      decodeHtml((match[1] ?? "").replace(/<!--[\s\S]*?-->/g, " ").replace(/<[^>]*>/g, " ")),
    )?.[1];
    const price = parsePrice(visiblePrice);
    if (price !== null) return price;
  }
  return null;
}

function extractPagePrice(html: string, store: Store): number | null {
  const visiblePrice = visiblePagePrice(html, store);
  if (visiblePrice !== null) return visiblePrice;

  for (const match of html.matchAll(
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    try {
      const price = priceFromJsonLd(JSON.parse(match[1] ?? ""));
      if (price !== null) return price;
    } catch {
      // Ignore malformed structured data and try the page's other price signals.
    }
  }

  for (const match of html.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = attributes(match[0]);
    const key = (attrs["itemprop"] ?? attrs["property"] ?? attrs["name"] ?? "").toLowerCase();
    if (key === "price" || key === "product:price:amount" || key === "og:price:amount") {
      const price = parsePrice(attrs["content"]);
      if (price !== null) return price;
    }
  }

  if (store === "Amazon.in") {
    const priceTags = html.matchAll(
      /<(?:span|div)\b[^>]*(?:id=["']priceblock_(?:dealprice|ourprice|saleprice)["']|class=["'][^"']*\ba-offscreen\b[^"']*["'])[^>]*>([\s\S]*?)<\/(?:span|div)>/gi,
    );
    for (const match of priceTags) {
      const price = parsePrice(decodeHtml(match[1] ?? ""));
      if (price !== null) return price;
    }

    const wholePrice = html.match(
      /<span\b[^>]*class=["'][^"']*\ba-price-whole\b[^"']*["'][^>]*>([\s\S]*?)<\/span>/i,
    )?.[1];
    if (wholePrice) {
      const price = parsePrice(decodeHtml(wholePrice).replace(/[.,]\s*$/, ""));
      if (price !== null) return price;
    }
  } else {
    const statePrice =
      /["'](?:sellingPrice|finalPrice|currentPrice)["']\s*:\s*(?:["']\s*)?(?:₹\s*)?([\d,]+(?:\.\d{1,2})?)/i.exec(
        html,
      )?.[1];
    const statePriceValue = parsePrice(statePrice);
    if (statePriceValue !== null) return statePriceValue;

    for (const match of html.matchAll(
      /<[^>]*class=["'][^"']*(?:Nx9bqj|_30jeq3)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|span)>/gi,
    )) {
      const visiblePrice = /₹\s*([\d,]+(?:\.\d{1,2})?)/i.exec(
        (match[1] ?? "")
          .replace(/<!--[\s\S]*?-->/g, " ")
          .replace(/<[^>]*>/g, " ")
          .replace(/&nbsp;|&#160;|&#xA0;/gi, " ")
          .replace(/&#8377;|&#x20b9;|&rupee;/gi, "₹"),
      )?.[1];
      const price = parsePrice(visiblePrice);
      if (price !== null) return price;
    }
  }
  return null;
}

async function compareStorePrice(
  store: Store,
  url: string,
  manualPrice: number | undefined,
): Promise<StorePrice> {
  if (!isAllowedStoreUrl(url, store)) {
    throw new Error(`Enter a valid ${store} product page URL.`);
  }

  let pagePrice: number | null = null;
  let metadata: ProductMetadata = {
    title: null,
    imageUrl: null,
    rating: null,
    reviewCount: null,
  };
  let productUrl = url;
  try {
    const page = await readPage(url, store);
    productUrl = canonicalProductUrl(page.html, store, page.finalUrl);
    const html = page.html;
    pagePrice = extractPagePrice(html, store);
    metadata = extractProductMetadata(html, store);
  } catch {
    // Store pages often block automated requests; the manual price remains available.
  }

  if (pagePrice !== null) {
    return {
      store,
      url: productUrl,
      price: pagePrice,
      source: "page",
      note: "Price read from the product page.",
      ...metadata,
    };
  }
  if (manualPrice !== undefined) {
    return {
      store,
      url: productUrl,
      price: manualPrice,
      source: "manual",
      note: "Page price could not be read; using the price you entered.",
      ...metadata,
    };
  }
  return {
    store,
    url: productUrl,
    price: null,
    source: "unavailable",
    note: "Page price could not be read. Enter the visible price manually.",
    ...metadata,
  };
}

export const compareProductPrices = createServerFn({ method: "POST" })
  .validator((input: unknown) => CompareInput.parse(input))
  .handler(async ({ data }): Promise<PriceComparison> => {
    const [amazon, flipkart] = await Promise.all([
      compareStorePrice("Amazon.in", data.amazonUrl, data.amazonManualPrice),
      compareStorePrice("Flipkart", data.flipkartUrl, data.flipkartManualPrice),
    ]);
    return { amazon, flipkart };
  });
