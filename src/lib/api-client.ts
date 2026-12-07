import type { ScanResult } from "@/lib/scan.functions";

const API_BASE_URL = import.meta.env["VITE_API_BASE_URL"]?.replace(/\/+$/, "") ?? "";
const TOKEN_KEY = "trustscan.api.session.v1";
const EMAIL_KEY = "trustscan.api.email.v1";

export type ScanInput = { mode: "url" | "text"; value: string };
export type ApiHistoryItem = {
  id: number;
  scannedAt: string;
  productTitle: string;
  platform: string;
  riskPercent: number | null;
  trustScore: number | null;
  verdict: string;
};
export type ApiDashboard = {
  totalWebsitesScanned: number;
  totalScans: number;
  fakeReviewsDetected: number;
  darkPatternsDetected: number;
  averageRiskPercent: number | null;
  averageTrustScore: number | null;
  detectionHistory: ApiHistoryItem[];
};
export type ApiAlert = {
  id: number;
  scanId: number;
  title: string;
  message: string;
  createdAt: string;
  read: boolean;
};

export const isFastApiConfigured = API_BASE_URL.length > 0;

export function getApiSession(): { token: string | null; email: string | null } {
  if (typeof window === "undefined") return { token: null, email: null };
  return {
    token: window.sessionStorage.getItem(TOKEN_KEY),
    email: window.sessionStorage.getItem(EMAIL_KEY),
  };
}

export function clearApiSession(): void {
  if (typeof window === "undefined") return;
  window.sessionStorage.removeItem(TOKEN_KEY);
  window.sessionStorage.removeItem(EMAIL_KEY);
}

async function requestApi(path: string, init: RequestInit = {}): Promise<unknown> {
  if (!API_BASE_URL) throw new Error("Set VITE_API_BASE_URL to enable the FastAPI backend.");
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json");
  const token = getApiSession().token;
  if (token) headers.set("Authorization", `Bearer ${token}`);

  const response = await fetch(`${API_BASE_URL}${path}`, { ...init, headers });
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`FastAPI returned an unreadable response (HTTP ${response.status}).`);
  }
  if (!response.ok) {
    const body = isRecord(payload) ? payload : {};
    const detail = body["detail"];
    throw new Error(
      typeof detail === "string" ? detail : `FastAPI request failed (HTTP ${response.status}).`,
    );
  }
  return payload;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function isRiskSignal(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value["severity"] === "string" &&
    typeof value["evidence"] === "string" &&
    (typeof value["name"] === "string" || typeof value["signal"] === "string")
  );
}

function isScanResult(value: unknown): value is ScanResult {
  if (!isRecord(value)) return false;
  return (
    isNullableNumber(value["riskPercent"]) &&
    isNullableNumber(value["fakeReviewPercent"]) &&
    isNullableNumber(value["darkPatternPercent"]) &&
    isNullableNumber(value["trustScore"]) &&
    ["buy", "caution", "avoid", "insufficient_data"].includes(String(value["verdict"])) &&
    typeof value["summary"] === "string" &&
    typeof value["verdictLine"] === "string" &&
    typeof value["productTitle"] === "string" &&
    typeof value["platform"] === "string" &&
    isNullableNumber(value["productPrice"]) &&
    (typeof value["currency"] === "string" || value["currency"] === null) &&
    (typeof value["imageUrl"] === "string" || value["imageUrl"] === null) &&
    isNullableNumber(value["rating"]) &&
    isNullableNumber(value["reviewCount"]) &&
    typeof value["reviewSampleCount"] === "number" &&
    typeof value["confidencePercent"] === "number" &&
    [
      "openrouter",
      "heuristic",
      "insufficient_data",
      "sklearn_tfidf_logistic_regression",
      "text_pattern_rules",
    ].includes(String(value["analysisSource"])) &&
    Array.isArray(value["darkPatterns"]) &&
    value["darkPatterns"].every(isRiskSignal) &&
    Array.isArray(value["fakeReviewSignals"]) &&
    value["fakeReviewSignals"].every(isRiskSignal) &&
    Array.isArray(value["suggestions"]) &&
    value["suggestions"].every((suggestion) => typeof suggestion === "string") &&
    Array.isArray(value["reviewAssessments"]) &&
    value["reviewAssessments"].every(
      (assessment) =>
        isRecord(assessment) &&
        typeof assessment["reviewNumber"] === "number" &&
        ["likely_authentic", "suspicious", "uncertain"].includes(
          String(assessment["classification"]),
        ) &&
        typeof assessment["confidencePercent"] === "number" &&
        typeof assessment["reason"] === "string" &&
        typeof assessment["text"] === "string",
    )
  );
}

export async function scanWithFastApi(input: ScanInput): Promise<ScanResult | null> {
  if (!API_BASE_URL) return null;
  const payload = await requestApi("/scans", {
    method: "POST",
    body: JSON.stringify(input),
  });
  if (!isScanResult(payload)) {
    throw new Error("FastAPI returned a scan response with an unexpected shape.");
  }
  return payload;
}

export async function authenticateWithFastApi(
  mode: "login" | "register",
  email: string,
  password: string,
): Promise<void> {
  const payload = await requestApi(`/auth/${mode}`, {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
  if (!isRecord(payload) || typeof payload["access_token"] !== "string") {
    throw new Error("FastAPI returned an invalid sign-in response.");
  }
  window.sessionStorage.setItem(TOKEN_KEY, payload["access_token"]);
  window.sessionStorage.setItem(EMAIL_KEY, email.trim().toLowerCase());
}

export async function fetchApiDashboard(): Promise<ApiDashboard> {
  const payload = await requestApi("/dashboard");
  if (!isApiDashboard(payload)) {
    throw new Error("FastAPI returned an invalid dashboard response.");
  }
  return payload;
}

function isApiDashboard(value: unknown): value is ApiDashboard {
  return (
    isRecord(value) &&
    typeof value["totalWebsitesScanned"] === "number" &&
    typeof value["totalScans"] === "number" &&
    typeof value["fakeReviewsDetected"] === "number" &&
    typeof value["darkPatternsDetected"] === "number" &&
    isNullableNumber(value["averageRiskPercent"]) &&
    isNullableNumber(value["averageTrustScore"]) &&
    Array.isArray(value["detectionHistory"]) &&
    value["detectionHistory"].every(isApiHistoryItem)
  );
}

function isApiHistoryItem(value: unknown): value is ApiHistoryItem {
  return (
    isRecord(value) &&
    typeof value["id"] === "number" &&
    typeof value["scannedAt"] === "string" &&
    typeof value["productTitle"] === "string" &&
    typeof value["platform"] === "string" &&
    isNullableNumber(value["riskPercent"]) &&
    isNullableNumber(value["trustScore"]) &&
    typeof value["verdict"] === "string"
  );
}

export async function fetchApiHistory(): Promise<ApiHistoryItem[]> {
  const payload = await requestApi("/history");
  if (!Array.isArray(payload) || !payload.every(isApiHistoryItem)) {
    throw new Error("FastAPI returned an invalid history response.");
  }
  return payload;
}

function isApiAlert(value: unknown): value is ApiAlert {
  return (
    isRecord(value) &&
    typeof value["id"] === "number" &&
    typeof value["scanId"] === "number" &&
    typeof value["title"] === "string" &&
    typeof value["message"] === "string" &&
    typeof value["createdAt"] === "string" &&
    typeof value["read"] === "boolean"
  );
}

export async function fetchApiAlerts(): Promise<ApiAlert[]> {
  const payload = await requestApi("/alerts");
  if (!Array.isArray(payload) || !payload.every(isApiAlert)) {
    throw new Error("FastAPI returned invalid alerts.");
  }
  return payload;
}

export async function fetchApiReport(scanId: number): Promise<ScanResult> {
  const payload = await requestApi(`/reports/${scanId}`);
  if (!isScanResult(payload)) throw new Error("FastAPI returned an invalid scan report.");
  return payload;
}

export async function markApiAlertRead(alertId: number): Promise<void> {
  await requestApi(`/alerts/${alertId}/read`, { method: "POST" });
}
