from datetime import datetime, timezone
from typing import Annotated, Any

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.rate_limit import limiter
from app.dependencies import DbSession, get_optional_user, require_user
from app.models import Alert, DarkPatternRecord, DetectionResult, Product, Review, ScanHistory, User
from app.schemas import DarkPatternRequest, ReviewRequest, ScanRequest
from app.services.review_model import model_metrics
from app.services.scanner import PageData, analyze_content, analyze_reviews, scan_text, scan_url

router = APIRouter(tags=["scans", "analysis"])


def _persist_scan(
    db: Session,
    result: dict[str, Any],
    user: User | None,
    mode: str,
    input_value: str,
    product: PageData | None = None,
) -> int:
    product_record = None
    if product is not None and product.url:
        canonical_url = product.url[:2048]
        product_record = db.scalar(select(Product).where(Product.canonical_url == canonical_url))
        if product_record is None:
            product_record = Product(canonical_url=canonical_url)
            db.add(product_record)
        product_record.title = product.title[:500]
        product_record.platform = product.platform[:80]
        product_record.price = product.price
        product_record.currency = product.currency
        product_record.image_url = product.image_url
        product_record.rating = product.rating
        product_record.review_count = product.review_count

    record = ScanHistory(
        user_id=user.id if user else None,
        product=product_record,
        input_mode=mode,
        input_value=input_value[:20_000],
    )
    db.add(record)
    db.flush()
    db.add(
        DetectionResult(
            scan_id=record.id,
            trust_score=result["trustScore"],
            risk_percent=result["riskPercent"],
            fake_review_percent=result["fakeReviewPercent"],
            dark_pattern_percent=result["darkPatternPercent"],
            confidence_percent=result["confidencePercent"],
            analysis_source=result["analysisSource"],
            result_json=result,
        )
    )
    for review in result["reviewAssessments"]:
        db.add(
            Review(
                scan_id=record.id,
                text=review["text"],
                classification=review["classification"],
                model_probability=review["suspiciousProbability"],
                sentiment=review["sentiment"],
                is_duplicate=review["isDuplicate"],
                signals=review["signals"],
            )
        )
    for pattern in result["darkPatterns"]:
        db.add(
            DarkPatternRecord(
                scan_id=record.id,
                category=pattern["category"],
                severity=pattern["severity"],
                evidence=pattern["evidence"],
                explanation=pattern["explanation"],
            )
        )
    if user and result["riskPercent"] is not None and result["riskPercent"] >= 65:
        db.add(
            Alert(
                user_id=user.id,
                scan_id=record.id,
                title="High-risk product scan",
                message=(
                    f"{result['productTitle']}: estimated risk is "
                    f"{result['riskPercent']}%. Review detected evidence before purchase."
                ),
            )
        )
    db.commit()
    return record.id


@router.post("/scans")
@router.post("/products/analyze", include_in_schema=False)
@limiter.limit("10/minute")
def create_scan(
    payload: ScanRequest,
    request: Request,
    db: DbSession,
    user: Annotated[User | None, Depends(get_optional_user)],
) -> dict[str, Any]:
    product = None
    if payload.mode == "url":
        try:
            result, product = scan_url(payload.value, payload.review_texts)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
    else:
        result = scan_text(payload.value, payload.review_texts or None)
    scan_id = _persist_scan(db, result, user, payload.mode, payload.value, product)
    result["scanId"] = scan_id
    result["createdAt"] = datetime.now(timezone.utc).isoformat()
    return result


@router.post("/reviews/analyze")
@limiter.limit("20/minute")
def review_analysis(
    payload: ReviewRequest,
    request: Request,
) -> dict[str, Any]:
    cleaned = [text.strip() for text in payload.reviews if text.strip()]
    assessments, signals, fake_percent = analyze_reviews(cleaned)
    return {
        "reviewSampleCount": len(cleaned),
        "fakeReviewPercent": fake_percent,
        "reviewAssessments": assessments,
        "fakeReviewSignals": signals,
        "reviewerActivity": {
            "available": False,
            "note": "Reviewer identity, purchase verification, and review timing were not supplied.",
        },
        "limitations": [
            "Scores are estimates from text and exact duplicates within this submitted batch.",
            "The bundled illustrative training data is not representative of the marketplace.",
        ],
    }


@router.post("/dark-patterns/detect")
@limiter.limit("20/minute")
def dark_pattern_analysis(
    payload: DarkPatternRequest,
    request: Request,
) -> dict[str, Any]:
    result = analyze_content(payload.text, [])
    return {
        "darkPatternPercent": result["darkPatternPercent"],
        "darkPatterns": result["darkPatterns"],
        "riskPercent": result["darkPatternPercent"],
        "evidenceCharacters": len(payload.text),
        "completeWebsiteScan": False,
        "note": "Only the submitted text was analyzed; hidden or dynamic page flows may not be present.",
    }


@router.get("/models/metrics")
def get_model_metrics() -> dict[str, Any]:
    return model_metrics()


@router.get("/history")
def scan_history(
    db: DbSession,
    user: Annotated[User, Depends(require_user)],
    limit: int = 50,
) -> list[dict[str, Any]]:
    if not 1 <= limit <= 100:
        raise HTTPException(status_code=422, detail="Limit must be between 1 and 100.")
    records = db.scalars(
        select(ScanHistory)
        .where(ScanHistory.user_id == user.id)
        .order_by(ScanHistory.scanned_at.desc())
        .limit(limit)
    ).all()
    return [_history_item(record) for record in records]


def _history_item(record: ScanHistory) -> dict[str, Any]:
    detection = record.detection
    return {
        "id": record.id,
        "scannedAt": record.scanned_at.isoformat(),
        "productTitle": record.product.title if record.product else "Review text analysis",
        "platform": record.product.platform if record.product else "Review text",
        "riskPercent": detection.risk_percent if detection else None,
        "trustScore": detection.trust_score if detection else None,
        "verdict": (detection.result_json.get("verdict") if detection else None)
        or "insufficient_data",
    }


@router.get("/history/compare")
def compare_scans(
    db: DbSession,
    user: Annotated[User, Depends(require_user)],
    first_scan_id: int,
    second_scan_id: int,
) -> dict[str, Any]:
    if first_scan_id == second_scan_id:
        raise HTTPException(status_code=422, detail="Choose two different scans to compare.")
    records = db.scalars(
        select(ScanHistory).where(
            ScanHistory.user_id == user.id,
            ScanHistory.id.in_([first_scan_id, second_scan_id]),
        )
    ).all()
    indexed = {record.id: record for record in records}
    if len(indexed) != 2:
        raise HTTPException(status_code=404, detail="One or both scans were not found.")
    first = _history_item(indexed[first_scan_id])
    second = _history_item(indexed[second_scan_id])
    first_risk = first["riskPercent"]
    second_risk = second["riskPercent"]
    return {
        "first": first,
        "second": second,
        "riskDelta": (
            round(second_risk - first_risk, 1)
            if first_risk is not None and second_risk is not None
            else None
        ),
    }


@router.get("/reports/{scan_id}")
def scan_report(
    scan_id: int,
    db: DbSession,
    user: Annotated[User, Depends(require_user)],
) -> dict[str, Any]:
    record = db.scalar(
        select(ScanHistory).where(ScanHistory.id == scan_id, ScanHistory.user_id == user.id)
    )
    if record is None or record.detection is None:
        raise HTTPException(status_code=404, detail="Report not found.")
    return {
        "scanId": record.id,
        "scannedAt": record.scanned_at.isoformat(),
        **record.detection.result_json,
    }


@router.get("/products/{product_id}/trust-score")
def product_trust_score(
    product_id: int,
    db: DbSession,
    user: Annotated[User, Depends(require_user)],
) -> dict[str, Any]:
    record = db.scalar(
        select(ScanHistory)
        .where(ScanHistory.product_id == product_id, ScanHistory.user_id == user.id)
        .order_by(ScanHistory.scanned_at.desc())
    )
    if record is None or record.detection is None:
        raise HTTPException(status_code=404, detail="No scan report is available for this product.")
    return {
        "productId": product_id,
        "trustScore": record.detection.trust_score,
        "riskPercent": record.detection.risk_percent,
        "sourceScanId": record.id,
    }


@router.get("/dashboard")
def dashboard_summary(
    db: DbSession,
    user: Annotated[User, Depends(require_user)],
) -> dict[str, Any]:
    records = db.scalars(
        select(ScanHistory)
        .where(ScanHistory.user_id == user.id)
        .order_by(ScanHistory.scanned_at.desc())
    ).all()
    detections = [record.detection for record in records if record.detection is not None]
    risks = [item.risk_percent for item in detections if item.risk_percent is not None]
    suspicious_reviews = sum(
        1 for record in records for review in record.reviews if review.classification == "suspicious"
    )
    pattern_count = sum(len(record.dark_patterns) for record in records)
    return {
        "totalWebsitesScanned": sum(record.input_mode == "url" for record in records),
        "totalScans": len(records),
        "fakeReviewsDetected": suspicious_reviews,
        "darkPatternsDetected": pattern_count,
        "averageRiskPercent": round(sum(risks) / len(risks), 1) if risks else None,
        "averageTrustScore": round(100 - sum(risks) / len(risks), 1) if risks else None,
        "detectionHistory": [_history_item(record) for record in records[:10]],
    }


@router.get("/alerts")
def list_alerts(
    db: DbSession,
    user: Annotated[User, Depends(require_user)],
) -> list[dict[str, Any]]:
    alerts = db.scalars(
        select(Alert).where(Alert.user_id == user.id).order_by(Alert.created_at.desc()).limit(100)
    ).all()
    return [
        {
            "id": item.id,
            "scanId": item.scan_id,
            "title": item.title,
            "message": item.message,
            "createdAt": item.created_at.isoformat(),
            "read": item.read_at is not None,
        }
        for item in alerts
    ]


@router.post("/alerts/{alert_id}/read")
def mark_alert_read(
    alert_id: int,
    db: DbSession,
    user: Annotated[User, Depends(require_user)],
) -> dict[str, Any]:
    alert = db.scalar(select(Alert).where(Alert.id == alert_id, Alert.user_id == user.id))
    if alert is None:
        raise HTTPException(status_code=404, detail="Alert not found.")
    alert.read_at = alert.read_at or datetime.now(timezone.utc)
    db.commit()
    return {"id": alert.id, "read": True}

