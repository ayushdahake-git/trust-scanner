import { createServerFn } from "@tanstack/react-start";
import { createOpenAI } from "@ai-sdk/openai";
import { streamText, Output } from "ai";
import { z } from "zod";

const RUN_ID_HEADER = "X-Lovable-AIG-Run-ID";

function createRunIdFetch() {
  let runId: string | undefined;
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (runId && !headers.has(RUN_ID_HEADER)) headers.set(RUN_ID_HEADER, runId);
    const response = await fetch(input, { ...init, headers });
    runId ??= response.headers.get(RUN_ID_HEADER)?.trim() || undefined;
    return response;
  };
}

const ScanInput = z.object({
  mode: z.enum(["url", "text"]),
  value: z.string().min(3).max(20000),
});

const ResultSchema = z.object({
  productTitle: z.string(),
  platform: z.string(),
  riskPercent: z.number(),
  fakeReviewPercent: z.number(),
  darkPatternPercent: z.number(),
  verdict: z.enum(["buy", "caution", "avoid"]),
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

export type ScanResult = z.infer<typeof ResultSchema>;

function stripHtml(html: string) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export const scanListing = createServerFn({ method: "POST" })
  .inputValidator((input: unknown) => ScanInput.parse(input))
  .handler(async ({ data }): Promise<ScanResult> => {
    // Custom key (for running the downloaded ZIP locally) wins if present,
    // otherwise fall back to the Lovable AI Gateway key (preview/published app).
    const customKey = process.env["OPENAI_API_KEY"];
    const key = customKey || process.env["LOVABLE_API_KEY"];
    if (!key)
      throw new Error(
        "No AI key found. Create a .env file in the project folder with: OPENAI_API_KEY=sk-... (your own OpenAI key).",
      );

    let source = data.value;
    let fetchNote = "";

    if (data.mode === "url") {
      try {
        const res = await fetch(data.value, {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36",
            "Accept-Language": "en-IN,en;q=0.9",
          },
        });
        const html = await res.text();
        const text = stripHtml(html).slice(0, 14000);
        source =
          text.length > 300
            ? `Product page URL: ${data.value}\n\nExtracted page text:\n${text}`
            : `Product page URL: ${data.value}\n\n(The page blocked automated reading, only the URL is available.)`;
        if (text.length <= 300) fetchNote = "blocked";
      } catch {
        source = `Product page URL: ${data.value}\n\n(The page could not be fetched.)`;
        fetchNote = "blocked";
      }
    }

    const modelId = process.env["OPENAI_MODEL"] || "gpt-4o-mini";
    const baseUrl = process.env["OPENAI_BASE_URL"] || "https://api.openai.com/v1";

    const ai = customKey
      ? createOpenAI({ baseURL: baseUrl, apiKey: key })
      : createOpenAI({
          baseURL: "https://ai.gateway.lovable.dev/v1",
          apiKey: key,
          headers: { "Lovable-API-Key": key, "X-Lovable-AIG-SDK": "vercel-ai-sdk" },
          fetch: createRunIdFetch(),
        });

    const result = streamText({
      model: customKey ? ai(modelId) : ai.responses("openai/gpt-6-astra"),
      system: `You are a consumer-protection analyst for Indian and global e-commerce (Amazon, Flipkart, Meesho, Myntra, Ajio, AliExpress, Shopify stores).
Analyse the supplied product listing / review text for:
1. Fake or incentivised review signals (repetitive phrasing, generic 5-star bursts, unverified purchases, review count vs rating mismatch, seller-farmed language, translated-sounding text).
2. Dark patterns (false urgency, fake countdowns, drip pricing, confirmshaming, forced continuity, hidden charges, basket sneaking, fake scarcity, inflated MRP / fake discount, disguised ads, hard-to-cancel).
Return honest numeric risk scores 0-100 where higher = riskier. riskPercent is the overall risk.
verdict: "buy" (risk < 35), "caution" (35-64), "avoid" (>= 65).
If page content is unavailable, infer cautiously from the URL/platform and say so in summary, and keep confidence-appropriate mid scores.
Give 3-5 short, practical suggestions in simple English. Keep every string concise.`,
      prompt: `${source}\n\n${fetchNote === "blocked" ? "Note: page text could not be read." : ""}`,
      output: Output.object({ schema: ResultSchema }),
      // Reasoning options only apply to the gateway model; a plain OpenAI
      // key with e.g. gpt-4o-mini does not accept them.
      ...(customKey
        ? {}
        : {
            providerOptions: {
              openai: {
                forceReasoning: true,
                reasoningEffort: "low",
                reasoningSummary: "auto",
                store: false,
                include: ["reasoning.encrypted_content"],
              },
            },
          }),
    });

    return await result.output;
  });
