import ipaddress
import json
import logging
import re
import socket
from collections.abc import Iterable
from dataclasses import dataclass, field
from urllib.parse import urljoin, urlsplit

import httpx
from bs4 import BeautifulSoup

from app.core.config import settings
from app.services.review_model import review_assessments

logger = logging.getLogger(__name__)
MAX_PAGE_BYTES = 2_000_000
MAX_REDIRECTS = 3
ALLOWED_STORES = {
    "amazon.in": "Amazon India",
    "amzn.in": "Amazon India",
    "flipkart.com": "Flipkart",
    "meesho.com": "Meesho",
    "myntra.com": "Myntra",
}

DARK_PATTERN_RULES: tuple[tuple[str, str, str, re.Pattern[str]], ...] = (
    (
        "Fake urgency",
        "Urgency language may pressure a quick decision; the scan cannot verify whether the deadline is genuine.",
        "medium",
        re.compile(r"\b(?:hurry|ends?\s+(?:today|tonight|soon)|last\s+chance|act\s+now|limited[- ]time)\b", re.I),
    ),
    (
        "Hidden charges",
        "The text refers to fees or charges that may appear later; confirm the final checkout total.",
        "high",
        re.compile(r"\b(?:handling fee|convenience fee|hidden charges?|fee(?:s)?\s+at\s+checkout|shipping charges? extra)\b", re.I),
    ),
    (
        "Misleading discount claim",
        "A large or unverified discount claim was found. The original price could not be independently checked.",
        "medium",
        re.compile(r"\b(?:up\s+to\s+100%\s+off|(?:was|mrp|list price)\s*[:₹]?\s*[\d,.]+|save\s+\d{2,3}%|(?:\d{2,3})%\s+off)\b", re.I),
    ),
    (
        "Forced action",
        "The text suggests an account or subscription may be required; check for a genuine guest/skip option.",
        "medium",
        re.compile(r"\b(?:must\s+(?:sign|log)\s+in\s+to\s+(?:continue|buy)|create\s+an?\s+account\s+to\s+continue|subscribe\s+to\s+continue)\b", re.I),
    ),
    (
        "Confirm shaming",
        "A refusal option appears framed negatively, which can pressure users into accepting an offer.",
        "medium",
        re.compile(r"\b(?:no\s+thanks[, ]+(?:i\s+)?(?:hate|don.t\s+want|prefer\s+to\s+miss)|i\s+don.t\s+care\s+about\s+saving)\b", re.I),
    ),
    (
        "Hidden subscription or cancellation",
        "Subscription renewal or cancellation friction language was found; verify renewal terms and cancellation steps.",
        "high",
        re.compile(r"\b(?:auto[- ]renew(?:al)?|cancel\s+(?:only\s+)?by\s+phone|cancellation\s+fee|difficult\s+to\s+cancel|subscription\s+renews?)\b", re.I),
    ),
    (
        "Scarcity manipulation",
        "A limited-stock claim can create pressure; inventory was not independently verified.",
        "medium",
        re.compile(r"\b(?:only\s+\d+\s+(?:left|remaining)|limited\s+stock|selling\s+fast|high\s+demand)\b", re.I),
    ),
    (
        "Misleading countdown timer",
        "A countdown or expiring timer was mentioned; this scan cannot confirm that it resets or is genuine.",
        "medium",
        re.compile(r"\b(?:countdown\s+timer|offer\s+ends?\s+in\s+\d+|time\s+left\s*[:=]|\d{1,2}:\d{2}:\d{2}\s+remaining)\b", re.I),
    ),
)


@dataclass
class PageData:
    url: str
    title: str = "Product details unavailable"
    platform: str = "Unknown retailer"
    text: str = ""
    price: float | None = None
    currency: str | None = None
    image_url: str | None = None
    rating: float | None = None
    review_count: int | None = None
    reviews: list[str] = field(default_factory=list)
    access_note: str | None = None
    page_fetched: bool = False
    page_truncated: bool = False


def _store_for_host(hostname: str) -> str | None:
    host = hostname.lower().rstrip(".")
    for domain, label in ALLOWED_STORES.items():
        if host == domain or host.endswith(f".{domain}"):
            return label
    return None


def _validated_store_url(value: str) -> str:
    if len(value) > 2048:
        raise ValueError("Product URLs must be 2048 characters or fewer.")
    try:
        parsed = urlsplit(value)
        hostname = (parsed.hostname or "").lower().rstrip(".")
        if (
            parsed.scheme != "https"
            or not hostname
            or parsed.username is not None
            or parsed.password is not None
            or parsed.port not in (None, 443)
            or _store_for_host(hostname) is None
        ):
            raise ValueError
    except (ValueError, UnicodeError) as error:
        raise ValueError(
            "Use an HTTPS product URL from Amazon.in, Flipkart, Meesho, or Myntra."
        ) from error
    return value


def _assert_public_dns(hostname: str) -> None:
    try:
        addresses = {
            entry[4][0]
            for entry in socket.getaddrinfo(hostname, 443, type=socket.SOCK_STREAM)
        }
    except OSError as error:
        raise ValueError("The retailer host could not be resolved.") from error
    if not addresses or any(not ipaddress.ip_address(address).is_global for address in addresses):
        raise ValueError("The retailer host resolved to a non-public IP address.")


def _bounded_page_bytes(chunks: Iterable[bytes]) -> tuple[bytes, bool]:
    content = bytearray()
    for chunk in chunks:
        remaining = MAX_PAGE_BYTES - len(content)
        if len(chunk) > remaining:
            content.extend(chunk[:remaining])
            return bytes(content), True
        content.extend(chunk)
    return bytes(content), False


def _fetch_page(value: str) -> tuple[str, str, bool]:
    current_url = _validated_store_url(value)
    timeout = httpx.Timeout(10.0, connect=5.0)
    with httpx.Client(timeout=timeout, follow_redirects=False) as client:
        for redirect_count in range(MAX_REDIRECTS + 1):
            parsed = urlsplit(current_url)
            _assert_public_dns(parsed.hostname or "")
            with client.stream(
                "GET",
                current_url,
                headers={
                    "User-Agent": "TrustScanner/1.0 (product metadata scan)",
                    "Accept": "text/html",
                    "Accept-Language": "en-IN,en;q=0.9",
                },
            ) as response:
                if 300 <= response.status_code < 400:
                    location = response.headers.get("location")
                    if not location or redirect_count >= MAX_REDIRECTS:
                        raise ValueError("The retailer redirected too many times.")
                    current_url = _validated_store_url(urljoin(current_url, location))
                    continue
                if response.status_code in (401, 403, 429):
                    raise PermissionError(
                        f"The retailer denied automated access (HTTP {response.status_code})."
                    )
                response.raise_for_status()
                content_type = response.headers.get("content-type", "").lower()
                if content_type and "text/html" not in content_type:
                    raise ValueError("The retailer response was not an HTML product page.")
                content, truncated = _bounded_page_bytes(response.iter_bytes())
                return (
                    content.decode(response.encoding or "utf-8", errors="replace"),
                    current_url,
                    truncated,
                )
    raise ValueError("Could not retrieve a product page from the retailer.")


def _find_product(value: object) -> dict[str, object] | None:
    if isinstance(value, list):
        for child in value:
            found = _find_product(child)
            if found:
                return found
    elif isinstance(value, dict):
        types = value.get("@type", [])
        if isinstance(types, str):
            types = [types]
        if isinstance(types, list) and any(
            isinstance(item, str) and "product" in item.lower() for item in types
        ):
            return value
        for child in value.values():
            found = _find_product(child)
            if found:
                return found
    return None


def _number(value: object) -> float | None:
    if isinstance(value, (str, int, float)):
        match = re.search(r"\d+(?:[,.]\d+)*", str(value))
        if match:
            try:
                return float(match.group().replace(",", ""))
            except ValueError:
                return None
    return None


def _secure_image_url(value: object) -> str | None:
    if not isinstance(value, str) or len(value) > 2048:
        return None
    try:
        parsed = urlsplit(value)
        if parsed.scheme == "https" and parsed.hostname and not parsed.username and not parsed.password:
            return value
    except ValueError:
        return None
    return None


def _price_from_text(value: str) -> float | None:
    match = re.search(r"(?:₹|INR|Rs\.?)\s*([\d,]+(?:\.\d{1,2})?)", value, re.I)
    if not match:
        return None
    price = _number(match.group(1))
    return price if price is not None and 0 < price <= 100_000_000 else None


def _extract_page(html: str, url: str) -> PageData:
    soup = BeautifulSoup(html, "html.parser")
    structured_product: dict[str, object] | None = None
    for script in soup.find_all("script", attrs={"type": "application/ld+json"}):
        try:
            raw = script.string or script.get_text()
            structured_product = _find_product(json.loads(raw))
        except (json.JSONDecodeError, TypeError):
            continue
        if structured_product:
            break
    for removable in soup(["script", "style", "noscript", "svg"]):
        removable.decompose()
    platform = _store_for_host(urlsplit(url).hostname or "") or "Unknown retailer"
    data = PageData(url=url, platform=platform)
    title_meta = soup.find("meta", attrs={"property": "og:title"})
    data.title = (
        (title_meta.get("content", "").strip() if title_meta else "")
        or (soup.title.get_text(" ", strip=True) if soup.title else "")
        or data.title
    )[:500]
    image_meta = soup.find("meta", attrs={"property": "og:image"})
    image = image_meta.get("content", "") if image_meta else ""
    data.image_url = _secure_image_url(image)

    product = structured_product
    if product:
        if isinstance(product.get("name"), str):
            data.title = product["name"].strip()[:500] or data.title
        candidate_image = product.get("image")
        if isinstance(candidate_image, list):
            candidate_image = candidate_image[0] if candidate_image else None
        if isinstance(candidate_image, dict):
            candidate_image = candidate_image.get("url")
        data.image_url = _secure_image_url(candidate_image) or data.image_url
        offers = product.get("offers")
        if isinstance(offers, list):
            offers = offers[0] if offers else {}
        if isinstance(offers, dict):
            price = _number(offers.get("price") or offers.get("lowPrice"))
            data.price = price if price and price > 0 else None
            currency = offers.get("priceCurrency")
            data.currency = currency[:8] if isinstance(currency, str) else None
        aggregate = product.get("aggregateRating")
        if isinstance(aggregate, dict):
            rating = _number(aggregate.get("ratingValue"))
            data.rating = rating if rating is not None and 0 <= rating <= 5 else None
            data.review_count = int(_number(aggregate.get("reviewCount") or aggregate.get("ratingCount")) or 0) or None
        entries = product.get("review", [])
        if isinstance(entries, dict):
            entries = [entries]
        if isinstance(entries, list):
            data.reviews.extend(
                entry["reviewBody"].strip()
                for entry in entries
                if isinstance(entry, dict)
                and isinstance(entry.get("reviewBody"), str)
                and len(entry["reviewBody"].strip()) >= 25
            )

    meta_values: dict[str, str] = {}
    for meta in soup.find_all("meta"):
        key = str(meta.get("itemprop") or meta.get("property") or meta.get("name") or "").lower()
        content = str(meta.get("content") or "").strip()
        if key and content:
            meta_values.setdefault(key, content)
    if data.price is None:
        for key in ("product:price:amount", "og:price:amount", "price"):
            raw_price = meta_values.get(key, "")
            parsed_price = _price_from_text(raw_price) or _number(raw_price)
            if parsed_price is not None and not 0 < parsed_price <= 100_000_000:
                parsed_price = None
            if parsed_price is not None:
                data.price = parsed_price
                break
    if data.price is not None and not data.currency:
        data.currency = meta_values.get("product:price:currency") or meta_values.get(
            "og:price:currency"
        ) or ("INR" if "India" in platform or "Flipkart" in platform or "Meesho" in platform else None)
    if data.rating is None:
        rating = _number(meta_values.get("ratingvalue", ""))
        data.rating = rating if rating is not None and 0 <= rating <= 5 else None
    if data.review_count is None:
        count = _number(meta_values.get("reviewcount") or meta_values.get("ratingcount", ""))
        data.review_count = int(count) if count is not None and count >= 0 else None

    if platform == "Amazon India":
        image_tag = soup.select_one("#landingImage, #imgBlkFront")
        if image_tag:
            for attribute in ("data-old-hires", "src", "data-src"):
                image_url = _secure_image_url(image_tag.get(attribute))
                if image_url:
                    data.image_url = image_url
                    break
            if not data.image_url:
                try:
                    dynamic_images = json.loads(image_tag.get("data-a-dynamic-image", "{}"))
                    if isinstance(dynamic_images, dict) and dynamic_images:
                        data.image_url = _secure_image_url(next(iter(dynamic_images)))
                except (json.JSONDecodeError, TypeError):
                    pass

        if data.price is None:
            price_regions = [
                soup.find(id="corePriceDisplay_desktop_feature_div"),
                soup.find(id="apex_desktop"),
                soup.find(id="price_inside_buybox"),
                soup.find(id="priceblock_dealprice"),
                soup.find(id="priceblock_ourprice"),
                soup.find(id="priceblock_saleprice"),
            ]
            for region in price_regions:
                if not region:
                    continue
                candidates = region.select(".a-offscreen") or [region]
                for candidate in candidates:
                    price = _price_from_text(candidate.get_text(" ", strip=True))
                    if price is not None:
                        data.price = price
                        data.currency = "INR"
                        break
                if data.price is not None:
                    break
        if not data.reviews:
            for review in soup.select('[data-hook="review-body"]'):
                body = review.get_text(" ", strip=True)
                if len(body) >= 25:
                    data.reviews.append(body)
                if len(data.reviews) >= 20:
                    break
    elif platform == "Flipkart" and data.price is None:
        for price_node in soup.select(".Nx9bqj, ._30jeq3"):
            price = _price_from_text(price_node.get_text(" ", strip=True))
            if price is not None:
                data.price = price
                data.currency = "INR"
                break

    data.reviews = list(dict.fromkeys(data.reviews))[:20]
    data.text = soup.get_text(" ", strip=True)[:20_000]
    data.page_fetched = True
    return data


def detect_dark_patterns(text: str) -> list[dict[str, str]]:
    detections = []
    for name, explanation, severity, pattern in DARK_PATTERN_RULES:
        match = pattern.search(text)
        if match:
            detections.append(
                {
                    "name": name,
                    "category": name,
                    "severity": severity,
                    "evidence": match.group(0)[:300],
                    "explanation": explanation,
                }
            )
    return detections


def analyze_reviews(reviews: list[str]) -> tuple[list[dict[str, object]], list[dict[str, str]], float | None]:
    cleaned = [text.strip()[:1200] for text in reviews if text.strip()]
    if not cleaned:
        return [], [], None
    assessments = review_assessments(cleaned)
    suspicious = [
        item
        for item in assessments
        if item["classification"] == "suspicious"
    ]
    fake_review_percent = round(100 * len(suspicious) / len(assessments), 1)
    signals: list[dict[str, str]] = []
    if suspicious:
        signals.append(
            {
                "signal": "Reviews flagged by text model or duplicate/promotion checks",
                "severity": "high" if fake_review_percent >= 50 else "medium",
                "evidence": (
                    f"{len(suspicious)} of {len(assessments)} supplied reviews were flagged "
                    "for follow-up. This is a model estimate, not proof of fraud."
                ),
            }
        )
    duplicates = sum(bool(item["isDuplicate"]) for item in assessments)
    if duplicates:
        signals.append(
            {
                "signal": "Duplicate review wording",
                "severity": "medium",
                "evidence": f"{duplicates} sample(s) exactly repeat text found in this submitted batch.",
            }
        )
    ai_style_reviews = [
        item
        for item in assessments
        if any("AI authorship cannot be verified" in signal for signal in item["signals"])
    ]
    if ai_style_reviews:
        signals.append(
            {
                "signal": "Possible templated wording; AI authorship is unverified",
                "severity": "medium",
                "evidence": (
                    f"{len(ai_style_reviews)} sample(s) contain repeated promotional phrasing. "
                    "Text alone cannot establish that a review was AI-generated."
                ),
            }
        )
    return assessments, signals, fake_review_percent


def analyze_content(
    text: str,
    reviews: list[str],
    product: PageData | None = None,
) -> dict[str, object]:
    text = text[:24_000]
    dark_patterns = detect_dark_patterns(text)
    assessments, fake_review_signals, fake_review_percent = analyze_reviews(reviews[:30])
    dark_pattern_percent: float | None
    if len(text.strip()) < 80 and not dark_patterns:
        dark_pattern_percent = None
    else:
        severity_total = sum(35 if item["severity"] == "medium" else 50 for item in dark_patterns)
        dark_pattern_percent = round(min(95, severity_total))

    available_scores = [
        score for score in (dark_pattern_percent, fake_review_percent) if score is not None
    ]
    risk_percent = round(sum(available_scores) / len(available_scores), 1) if available_scores else None
    verdict = (
        "insufficient_data"
        if risk_percent is None
        else "buy"
        if risk_percent < 35
        else "caution"
        if risk_percent < 65
        else "avoid"
    )
    confidence = (
        0
        if not available_scores
        else min(75, 25 + min(len(text), 10_000) // 500 + min(len(reviews), 10) * 3)
    )
    if risk_percent is None:
        summary = "Not enough readable listing or review evidence was available; risk scores are withheld."
    else:
        summary = (
            f"Analyzed {len(text)} characters and {len(reviews)} review sample(s). "
            "Signals are estimates from available content, not proof of deceptive behavior."
        )
    suggestions = [
        "Check recent low-star reviews and confirm seller details independently.",
        "Compare the displayed discount with a reliable price history where available.",
        "Review shipping, renewal, return, and cancellation terms before checkout.",
    ]
    product_fields = product or PageData(url="", platform="Review text")
    result: dict[str, object] = {
        "riskPercent": risk_percent,
        "fakeReviewPercent": fake_review_percent,
        "darkPatternPercent": dark_pattern_percent,
        "verdict": verdict,
        "verdictLine": summary,
        "summary": summary,
        "darkPatterns": dark_patterns,
        "fakeReviewSignals": fake_review_signals,
        "suggestions": suggestions,
        "productTitle": product_fields.title,
        "platform": product_fields.platform,
        "productPrice": product_fields.price,
        "currency": product_fields.currency,
        "imageUrl": product_fields.image_url,
        "rating": product_fields.rating,
        "reviewCount": product_fields.review_count,
        "reviewSampleCount": len(reviews),
        "confidencePercent": confidence,
        "analysisSource": (
            "sklearn_tfidf_logistic_regression" if reviews else "text_pattern_rules"
        ),
        "reviewAssessments": assessments,
        "trustScore": round(100 - risk_percent, 1) if risk_percent is not None else None,
        "dataCoverage": {
            "pageTextCharacters": len(product.text) if product else 0,
            "suppliedTextCharacters": len(text) if product is None else 0,
            "reviewSamples": len(reviews),
            "pageFetched": product.page_fetched if product else False,
            "pageTruncated": product.page_truncated if product else False,
            "completeWebsiteScan": False,
            "note": (
                product.access_note
                if product and product.access_note
                else "Only the first two megabytes of the page were scanned; results may be incomplete."
                if product and product.page_truncated
                else "Only publicly accessible page text and provided review samples were analyzed."
            ),
        },
        "limitations": [
            "Reviewer identity, purchase verification, review timelines, and seller history were not available.",
            "The bundled illustrative training data is not representative of the marketplace and is not externally validated.",
            "Dynamic page content and checkout-only behavior may not be visible to this scanner.",
        ],
    }
    if (text.strip() or reviews) and (len(text.strip()) >= 80 or reviews):
        ai_result, warning = _openrouter_analysis(text, reviews, product)
        if ai_result is not None:
            result.update(ai_result)
        elif warning:
            result["summary"] = f"{summary} {warning}"
            result["verdictLine"] = result["summary"]
    elif not settings.openrouter_api_key:
        result["summary"] = f"{summary} OpenRouter key is not configured; local analysis was used."
        result["verdictLine"] = result["summary"]
    return result


def _openrouter_analysis(
    text: str, reviews: list[str], product: PageData | None = None
) -> tuple[dict[str, object] | None, str | None]:
    if not settings.openrouter_api_key:
        return None, "OpenRouter key is not configured; local scikit-learn/rule analysis was used."

    product_facts = {
        "title": product.title if product else None,
        "store": product.platform if product else None,
        "price": product.price if product else None,
        "currency": product.currency if product else None,
        "rating": product.rating if product else None,
        "reviewCount": product.review_count if product else None,
    }
    evidence = (
        f"Extracted page facts (null means unavailable; do not guess):\n"
        f"{json.dumps(product_facts, ensure_ascii=False)}\n\n"
        f"Listing text:\n{text[:18_000]}\n\n"
        f"Actual review samples ({len(reviews)}):\n"
        + "\n\n".join(f"- {review[:1200]}" for review in reviews[:20])
    )
    system_prompt = (
        "Analyze only the supplied e-commerce listing and review evidence. Return one JSON object "
        "with keys riskPercent, fakeReviewPercent, darkPatternPercent, summary, darkPatterns, "
        "fakeReviewSignals, suggestions. Scores must be numbers from 0 to 100 or null. Use null "
        "for fakeReviewPercent when no actual review samples are supplied. Do not invent evidence; "
        "each finding's evidence must be an exact short quote from the supplied text. Each "
        "darkPatterns item has name, severity (low/medium/high), evidence. Each fakeReviewSignals "
        "item has signal, severity (low/medium/high), evidence. A review-pattern score is an "
        "estimate, not proof; do not claim to verify AI authorship. Summary is under 60 words. "
        "Provide up to three practical suggestions."
    )
    try:
        response = httpx.post(
            "https://openrouter.ai/api/v1/chat/completions",
            headers={
                "Authorization": f"Bearer {settings.openrouter_api_key}",
                "HTTP-Referer": "https://trust-scanner.app",
                "X-Title": "Trust Scanner",
            },
            json={
                "model": settings.openrouter_model,
                "temperature": 0,
                "max_tokens": 900,
                "response_format": {"type": "json_object"},
                "messages": [
                    {"role": "system", "content": system_prompt},
                    {"role": "user", "content": evidence},
                ],
            },
            timeout=httpx.Timeout(25.0, connect=5.0),
        )
        response.raise_for_status()
        payload = response.json()
        content = payload["choices"][0]["message"]["content"]
        if not isinstance(content, str):
            raise ValueError("OpenRouter returned an invalid response format.")
        candidate = json.loads(content)
        if not isinstance(candidate, dict):
            raise ValueError("OpenRouter returned an invalid analysis object.")

        scores: dict[str, float | None] = {}
        for field_name in ("fakeReviewPercent", "darkPatternPercent"):
            value = candidate.get(field_name)
            if value is None:
                scores[field_name] = None
            elif isinstance(value, (int, float)) and 0 <= value <= 100:
                scores[field_name] = float(value)
            else:
                raise ValueError("OpenRouter returned an invalid risk score.")
        if not reviews:
            scores["fakeReviewPercent"] = None

        allowed_severities = {"low", "medium", "high"}
        evidence_text = evidence.casefold()

        def accepted_findings(field_name: str, label_field: str) -> list[dict[str, str]]:
            findings = candidate.get(field_name, [])
            if not isinstance(findings, list):
                raise ValueError("OpenRouter returned invalid findings.")
            accepted = []
            for finding in findings[:12]:
                if not isinstance(finding, dict):
                    continue
                label = finding.get(label_field)
                severity = finding.get("severity")
                quote = finding.get("evidence")
                if (
                    isinstance(label, str)
                    and isinstance(severity, str)
                    and severity in allowed_severities
                    and isinstance(quote, str)
                    and quote.strip()
                    and quote.casefold() in evidence_text
                ):
                    item = {
                        label_field: label[:160],
                        "severity": severity,
                        "evidence": quote[:300],
                    }
                    if label_field == "name":
                        item["category"] = label[:80]
                        item["explanation"] = (
                            "AI identified this signal from the quoted listing text. "
                            "Verify the offer details independently."
                        )
                    accepted.append(item)
            return accepted

        dark_patterns = accepted_findings("darkPatterns", "name")
        fake_review_signals = accepted_findings("fakeReviewSignals", "signal")
        if not reviews:
            fake_review_signals = []

        available_scores = [
            score for score in scores.values() if score is not None
        ]
        risk = round(sum(available_scores) / len(available_scores), 1) if available_scores else None
        summary_text = candidate.get("summary")
        if not isinstance(summary_text, str) or not summary_text.strip():
            raise ValueError("OpenRouter returned an empty summary.")
        suggestions = candidate.get("suggestions", [])
        if not isinstance(suggestions, list):
            raise ValueError("OpenRouter returned invalid suggestions.")
        return (
            {
                "riskPercent": risk,
                "trustScore": round(100 - risk, 1) if risk is not None else None,
                "fakeReviewPercent": scores["fakeReviewPercent"],
                "darkPatternPercent": scores["darkPatternPercent"],
                "verdict": (
                    "insufficient_data"
                    if risk is None
                    else "buy"
                    if risk < 35
                    else "caution"
                    if risk < 65
                    else "avoid"
                ),
                "summary": summary_text.strip()[:500],
                "verdictLine": summary_text.strip()[:500],
                "darkPatterns": dark_patterns,
                "fakeReviewSignals": fake_review_signals,
                "suggestions": [
                    item.strip()[:300]
                    for item in suggestions[:3]
                    if isinstance(item, str) and item.strip()
                ],
                "analysisSource": "openrouter",
            },
            None,
        )
    except (httpx.HTTPError, ValueError, KeyError, TypeError, IndexError) as error:
        status = (
            f"HTTP {error.response.status_code}"
            if isinstance(error, httpx.HTTPStatusError)
            else type(error).__name__
        )
        logger.warning("OpenRouter analysis failed (%s); using local analysis.", status)
        return None, f"OpenRouter unavailable ({status}); local scikit-learn/rule analysis was used."


def scan_url(url: str, supplied_reviews: list[str]) -> tuple[dict[str, object], PageData]:
    safe_url = _validated_store_url(url.strip())
    try:
        html, final_url, truncated = _fetch_page(safe_url)
        product = _extract_page(html, final_url)
        product.page_truncated = truncated
    except PermissionError as error:
        product = PageData(url=safe_url, platform=_store_for_host(urlsplit(safe_url).hostname or "") or "Unknown retailer")
        product.access_note = str(error)
        result = analyze_content("", supplied_reviews, product)
        result["summary"] = f"{result['summary']} {product.access_note}"
        result["verdictLine"] = result["summary"]
        return result, product
    except (httpx.HTTPError, ValueError, OSError) as error:
        product = PageData(url=safe_url, platform=_store_for_host(urlsplit(safe_url).hostname or "") or "Unknown retailer")
        product.access_note = (
            f"The retailer returned HTTP {error.response.status_code}."
            if isinstance(error, httpx.HTTPStatusError)
            else f"Page could not be read ({type(error).__name__})."
        )
        result = analyze_content("", supplied_reviews, product)
        result["summary"] = f"{result['summary']} {product.access_note}"
        result["verdictLine"] = result["summary"]
        return result, product

    reviews = list(dict.fromkeys(product.reviews + supplied_reviews))[:30]
    result = analyze_content(product.text, reviews, product)
    if not product.text and not product.reviews:
        result["summary"] = product.access_note or "The page did not expose readable product or review text."
    if product.page_truncated:
        note = "Only the first two megabytes of the page were scanned; results may be incomplete."
        result["summary"] = f"{result['summary']} {note}"
    result["verdictLine"] = result["summary"]
    return result, product


def scan_text(text: str, supplied_reviews: list[str] | None = None) -> dict[str, object]:
    reviews = supplied_reviews or [
        item.strip()
        for item in re.split(r"\n\s*\n", text)
        if len(item.strip()) >= 25
    ]
    return analyze_content(text, reviews[:30])


