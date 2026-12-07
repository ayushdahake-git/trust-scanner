import type { PriceComparison, StorePrice } from "./price-compare.functions";
import type { ScanResult as ServerScanResult } from "./scan.functions";

type ScanResult = Pick<
  ServerScanResult,
  | "productTitle"
  | "platform"
  | "verdictLine"
  | "summary"
  | "darkPatterns"
  | "fakeReviewSignals"
  | "suggestions"
> & {
  riskPercent: number | null;
  fakeReviewPercent: number | null;
  darkPatternPercent: number | null;
};
type ReportProduct = {
  details: StorePrice;
  scan: ScanResult;
};

function printable(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/[ \t]+/g, " ")
    .trim();
}

function wrap(value: string, maxLength = 88): string[] {
  const words = printable(value).split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    if (line && `${line} ${word}`.length > maxLength) {
      lines.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) lines.push(line);
  return lines.length > 0 ? lines : [""];
}

function productLines(label: string, product: ReportProduct): string[] {
  const { details, scan } = product;
  const lines = [
    `${label}: ${details.title ?? "Product details unavailable"}`,
    `Store: ${details.store}`,
    `Product URL: ${details.url}`,
    `${details.store === "Amazon.in" ? "Amazon price" : "Price"}: ${details.store === "Amazon.in" || details.price === null ? "Unavailable" : `INR ${details.price.toFixed(2)} (${details.source})`}`,
    `Rating: ${details.rating === null ? "Unavailable" : `${details.rating} out of 5`}`,
    `Review count: ${details.reviewCount === null ? "Unavailable" : details.reviewCount}`,
    `Overall risk: ${scan.riskPercent === null ? "Not assessed" : `${scan.riskPercent}%`}`,
    `Fake review risk: ${scan.fakeReviewPercent === null ? "Not assessed" : `${scan.fakeReviewPercent}%`}`,
    `Dark pattern risk: ${scan.darkPatternPercent === null ? "Not assessed" : `${scan.darkPatternPercent}%`}`,
    `Summary: ${scan.summary}`,
    "Suggestions:",
    ...scan.suggestions.map((suggestion) => `- ${suggestion}`),
    "Detected review signals:",
    ...(scan.fakeReviewSignals.length > 0
      ? scan.fakeReviewSignals.map((signal) => `- ${signal.signal}: ${signal.evidence}`)
      : ["- None reported by the scan."]),
    "",
  ];
  return lines.flatMap((line) => wrap(line));
}

function createPdf(lines: string[]): Uint8Array {
  const pages: string[][] = [];
  for (let index = 0; index < lines.length; index += 48) {
    pages.push(lines.slice(index, index + 48));
  }
  const objects: string[] = [];
  const pageIds = pages.map((_, index) => 4 + index * 2);
  objects[1] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`;
  objects[3] = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";

  pages.forEach((pageLines, index) => {
    const pageId = pageIds[index] ?? 4;
    const streamId = pageId + 1;
    const text = [
      "BT",
      "/F1 10 Tf",
      "50 755 Td",
      "12 TL",
      ...pageLines.map((line) => `(${line.replace(/[\\()]/g, "\\$&")}) Tj T*`),
      "ET",
    ].join("\n");
    objects[pageId] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${streamId} 0 R >>`;
    objects[streamId] = `<< /Length ${text.length} >>\nstream\n${text}\nendstream`;
  });

  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  for (let id = 1; id < objects.length; id += 1) {
    offsets[id] = pdf.length;
    pdf += `${id} 0 obj\n${objects[id] ?? ""}\nendobj\n`;
  }
  const xrefOffset = pdf.length;
  pdf += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id += 1) {
    pdf += `${String(offsets[id] ?? 0).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return new TextEncoder().encode(pdf);
}

export function downloadComparisonReport(
  comparison: PriceComparison,
  firstScan: ScanResult,
  secondScan: ScanResult,
): void {
  const products: [ReportProduct, ReportProduct] = [
    { details: comparison.amazon, scan: firstScan },
    { details: comparison.flipkart, scan: secondScan },
  ];
  const firstTrust = firstScan.riskPercent === null ? null : 100 - firstScan.riskPercent;
  const secondTrust = secondScan.riskPercent === null ? null : 100 - secondScan.riskPercent;
  const winner =
    firstTrust === null || secondTrust === null
      ? "No recommendation; one or both listings did not provide enough data."
      : firstTrust === secondTrust
        ? "No clear winner; both products have the same trust score."
        : `${firstTrust > secondTrust ? (comparison.amazon.title ?? "Product 1") : (comparison.flipkart.title ?? "Product 2")} has the higher trust score.`;
  const lines = [
    "BS Meter - Product Comparison Report",
    `Generated: ${new Date().toLocaleString()}`,
    "",
    `Comparison: ${winner}`,
    `Product 1 trust score: ${firstTrust === null ? "Not assessed" : `${firstTrust}%`}`,
    `Product 2 trust score: ${secondTrust === null ? "Not assessed" : `${secondTrust}%`}`,
    `Review integrity (Product 1): ${firstScan.fakeReviewPercent === null ? "Not assessed" : `${100 - firstScan.fakeReviewPercent}%`}`,
    `Listing transparency (Product 1): ${firstScan.darkPatternPercent === null ? "Not assessed" : `${100 - firstScan.darkPatternPercent}%`}`,
    `Review integrity (Product 2): ${secondScan.fakeReviewPercent === null ? "Not assessed" : `${100 - secondScan.fakeReviewPercent}%`}`,
    `Listing transparency (Product 2): ${secondScan.darkPatternPercent === null ? "Not assessed" : `${100 - secondScan.darkPatternPercent}%`}`,
    "",
    ...productLines("Product 1", products[0]),
    ...productLines("Product 2", products[1]),
    "Risk scores are AI-generated estimates, not guarantees. They depend on the listing data available at scan time.",
    "Confirm product details, variants, and final price on the retailer's website.",
  ];
  const pdfBytes = createPdf(lines);
  const pdfBuffer = new ArrayBuffer(pdfBytes.byteLength);
  new Uint8Array(pdfBuffer).set(pdfBytes);
  const blob = new Blob([pdfBuffer], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `bs-meter-comparison-${new Date().toISOString().slice(0, 10)}.pdf`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
