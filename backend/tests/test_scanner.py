import json as json_module

import httpx
import pytest

from app.core.config import settings
from app.services.review_model import model_metrics, review_assessments
from app.services.scanner import (
    MAX_PAGE_BYTES,
    _extract_page,
    _validated_store_url,
    _bounded_page_bytes,
    analyze_content,
    detect_dark_patterns,
    scan_url,
    _openrouter_analysis,
)


def test_amazon_visible_metadata_extracts_price_image_and_rendered_review():
    html = """
    <html><head><meta property="og:title" content="Sample earbuds"></head>
    <body>
      <img id="landingImage" data-old-hires="https://images.example.test/product.jpg">
      <div id="corePriceDisplay_desktop_feature_div">
        <span class="a-price"><span class="a-offscreen">₹12,499.00</span></span>
      </div>
      <div data-hook="review-body">The earbuds fit comfortably and battery lasted all day.</div>
    </body></html>
    """
    product = _extract_page(html, "https://www.amazon.in/dp/example")
    assert product.title == "Sample earbuds"
    assert product.price == 12499
    assert product.currency == "INR"
    assert product.image_url == "https://images.example.test/product.jpg"
    assert product.reviews == ["The earbuds fit comfortably and battery lasted all day."]


def test_openrouter_key_is_used_for_ai_analysis_and_valid_evidence_is_kept(monkeypatch):
    monkeypatch.setattr(settings, "openrouter_api_key", "test-only-secret")
    seen = {}
    ai_response = {
        "riskPercent": 60,
        "fakeReviewPercent": 40,
        "darkPatternPercent": 80,
        "summary": "The listing uses urgency wording.",
        "darkPatterns": [
            {"name": "Urgency", "severity": "medium", "evidence": "Hurry"},
            {"name": "Unsupported", "severity": "high", "evidence": "invented quote"},
        ],
        "fakeReviewSignals": [],
        "suggestions": ["Check the deadline."],
    }

    def fake_post(url, *, headers, json, timeout):
        seen["url"] = url
        seen["authorization"] = headers["Authorization"]
        seen["model"] = json["model"]
        return httpx.Response(
            200,
            json={"choices": [{"message": {"content": json_module.dumps(ai_response)}}]},
            request=httpx.Request("POST", url),
        )

    monkeypatch.setattr("app.services.scanner.httpx.post", fake_post)
    result, warning = _openrouter_analysis("Hurry, limited-time offer.", ["Review sample"])

    assert warning is None
    assert seen["url"] == "https://openrouter.ai/api/v1/chat/completions"
    assert seen["authorization"] == "Bearer test-only-secret"
    assert result is not None
    assert result["analysisSource"] == "openrouter"
    assert result["riskPercent"] == 60
    assert len(result["darkPatterns"]) == 1


def test_openrouter_failure_falls_back_without_exposing_the_key(monkeypatch):
    secret = "test-only-secret"
    monkeypatch.setattr(settings, "openrouter_api_key", secret)

    def fail_request(*args, **kwargs):
        raise httpx.ConnectError("offline")

    monkeypatch.setattr("app.services.scanner.httpx.post", fail_request)
    result, warning = _openrouter_analysis("Readable product listing text.", [])

    assert result is None
    assert warning is not None
    assert "local scikit-learn/rule analysis was used" in warning
    assert secret not in warning


def test_large_page_is_truncated_to_the_configured_limit_not_discarded():
    content, truncated = _bounded_page_bytes([b"a" * MAX_PAGE_BYTES, b"extra"])
    assert len(content) == MAX_PAGE_BYTES
    assert content[-1:] == b"a"
    assert truncated is True


def test_price_after_previous_page_limit_is_extracted():
    prefix = b"<html><body>" + b"x" * 1_100_000
    price_markup = '<div class="Nx9bqj">₹1,234</div>'.encode()
    content, truncated = _bounded_page_bytes([prefix, price_markup, b"</body></html>"])

    product = _extract_page(content.decode(), "https://www.flipkart.com/product")

    assert truncated is False
    assert product.price == 1234
    assert product.currency == "INR"


def test_url_scan_keeps_readable_prefix_and_discloses_partial_coverage(monkeypatch):
    html = f"<html><body>{'Product listing content. ' * 10}</body></html>"
    monkeypatch.setattr(
        "app.services.scanner._fetch_page",
        lambda _: (html, "https://amazon.in/product", True),
    )
    result, product = scan_url("https://amazon.in/product", [])
    assert product.page_fetched is True
    assert product.page_truncated is True
    assert result["dataCoverage"]["pageTruncated"] is True
    assert "first two megabytes" in result["summary"]


def test_blocked_retailer_access_is_explained_in_the_scan_summary(monkeypatch):
    def deny_access(_):
        raise PermissionError("The retailer denied automated access (HTTP 403).")

    monkeypatch.setattr("app.services.scanner._fetch_page", deny_access)
    result, _ = scan_url("https://amazon.in/product", [])
    assert result["riskPercent"] is None
    assert "HTTP 403" in result["summary"]


def test_url_allowlist_rejects_non_retailer_and_private_target():
    assert _validated_store_url("https://www.amazon.in/dp/example").startswith("https://")
    with pytest.raises(ValueError):
        _validated_store_url("https://example.com/product")
    with pytest.raises(ValueError):
        _validated_store_url("http://amazon.in/product")
    with pytest.raises(ValueError):
        _validated_store_url("https://amazon.in@127.0.0.1/")


def test_dark_pattern_rules_report_extracted_evidence_for_supported_categories():
    text = (
        "Hurry, limited-time offer; only 2 left; countdown timer. "
        "Handling fee at checkout. Was ₹5000, now 100% off. "
        "Must sign in to continue. No thanks, I don't want to save. "
        "Auto-renewal; cancel only by phone."
    )
    findings = detect_dark_patterns(text)
    names = {finding["name"] for finding in findings}
    assert names == {
        "Fake urgency",
        "Hidden charges",
        "Misleading discount claim",
        "Forced action",
        "Confirm shaming",
        "Hidden subscription or cancellation",
        "Scarcity manipulation",
        "Misleading countdown timer",
    }
    assert all(finding["evidence"] in text for finding in findings)


def test_no_review_samples_are_not_scored_as_fake_and_missing_content_is_withheld():
    result = analyze_content("", [])
    assert result["riskPercent"] is None
    assert result["fakeReviewPercent"] is None
    assert result["verdict"] == "insufficient_data"
    assert result["dataCoverage"]["completeWebsiteScan"] is False


def test_review_model_produces_individual_estimates_and_evaluation_metrics():
    samples = [
        "Amazing perfect excellent product, best product ever, buy now!",
        "The jacket is warm, although the zipper catches on the lining.",
    ]
    assessments = review_assessments(samples)
    metrics = model_metrics()
    assert len(assessments) == 2
    assert all(item["classification"] in {"suspicious", "likely_authentic", "uncertain"} for item in assessments)
    assert 0 <= assessments[0]["confidencePercent"] <= 100
    assert metrics["samples"] >= 12
    assert 0 <= metrics["accuracy"] <= 1
    assert "not representative" in metrics["limitation"]

