from datetime import datetime, timezone
from typing import Any

from sqlalchemy import DateTime, Float, ForeignKey, Integer, JSON, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.core.db import Base


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


class User(Base):
    __tablename__ = "users"

    id: Mapped[int] = mapped_column(primary_key=True)
    email: Mapped[str] = mapped_column(String(320), unique=True, index=True)
    password_hash: Mapped[str] = mapped_column(String(255))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    scans: Mapped[list["ScanHistory"]] = relationship(back_populates="user")
    alerts: Mapped[list["Alert"]] = relationship(back_populates="user")


class Product(Base):
    __tablename__ = "products"
    __table_args__ = (UniqueConstraint("canonical_url", name="uq_products_canonical_url"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    canonical_url: Mapped[str] = mapped_column(String(2048), index=True)
    title: Mapped[str] = mapped_column(String(500), default="Product details unavailable")
    platform: Mapped[str] = mapped_column(String(80), default="Unknown retailer")
    price: Mapped[float | None] = mapped_column(Float, nullable=True)
    currency: Mapped[str | None] = mapped_column(String(8), nullable=True)
    image_url: Mapped[str | None] = mapped_column(String(2048), nullable=True)
    rating: Mapped[float | None] = mapped_column(Float, nullable=True)
    review_count: Mapped[int | None] = mapped_column(Integer, nullable=True)
    scans: Mapped[list["ScanHistory"]] = relationship(back_populates="product")


class ScanHistory(Base):
    __tablename__ = "scan_history"

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"), nullable=True, index=True)
    product_id: Mapped[int | None] = mapped_column(
        ForeignKey("products.id"), nullable=True, index=True
    )
    input_mode: Mapped[str] = mapped_column(String(16))
    input_value: Mapped[str] = mapped_column(Text)
    scanned_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    user: Mapped[User | None] = relationship(back_populates="scans")
    product: Mapped[Product | None] = relationship(back_populates="scans")
    detection: Mapped["DetectionResult | None"] = relationship(
        back_populates="scan", cascade="all, delete-orphan", uselist=False
    )
    reviews: Mapped[list["Review"]] = relationship(
        back_populates="scan", cascade="all, delete-orphan"
    )
    dark_patterns: Mapped[list["DarkPatternRecord"]] = relationship(
        back_populates="scan", cascade="all, delete-orphan"
    )


class DetectionResult(Base):
    __tablename__ = "detection_results"

    id: Mapped[int] = mapped_column(primary_key=True)
    scan_id: Mapped[int] = mapped_column(
        ForeignKey("scan_history.id", ondelete="CASCADE"), unique=True, index=True
    )
    trust_score: Mapped[float | None] = mapped_column(Float, nullable=True)
    risk_percent: Mapped[float | None] = mapped_column(Float, nullable=True)
    fake_review_percent: Mapped[float | None] = mapped_column(Float, nullable=True)
    dark_pattern_percent: Mapped[float | None] = mapped_column(Float, nullable=True)
    confidence_percent: Mapped[float] = mapped_column(Float, default=0)
    analysis_source: Mapped[str] = mapped_column(String(80), default="scikit-learn")
    result_json: Mapped[dict[str, Any]] = mapped_column(JSON, default=dict)
    scan: Mapped[ScanHistory] = relationship(back_populates="detection")


class Review(Base):
    __tablename__ = "reviews"

    id: Mapped[int] = mapped_column(primary_key=True)
    scan_id: Mapped[int] = mapped_column(ForeignKey("scan_history.id", ondelete="CASCADE"), index=True)
    text: Mapped[str] = mapped_column(Text)
    classification: Mapped[str] = mapped_column(String(32))
    model_probability: Mapped[float] = mapped_column(Float)
    sentiment: Mapped[str] = mapped_column(String(24))
    is_duplicate: Mapped[bool] = mapped_column(default=False)
    signals: Mapped[list[str]] = mapped_column(JSON, default=list)
    scan: Mapped[ScanHistory] = relationship(back_populates="reviews")


class DarkPatternRecord(Base):
    __tablename__ = "dark_pattern_records"

    id: Mapped[int] = mapped_column(primary_key=True)
    scan_id: Mapped[int] = mapped_column(ForeignKey("scan_history.id", ondelete="CASCADE"), index=True)
    category: Mapped[str] = mapped_column(String(80))
    severity: Mapped[str] = mapped_column(String(16))
    evidence: Mapped[str] = mapped_column(Text)
    explanation: Mapped[str] = mapped_column(Text)
    scan: Mapped[ScanHistory] = relationship(back_populates="dark_patterns")


class Alert(Base):
    __tablename__ = "alerts"

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    scan_id: Mapped[int] = mapped_column(ForeignKey("scan_history.id", ondelete="CASCADE"), index=True)
    title: Mapped[str] = mapped_column(String(200))
    message: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    read_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    user: Mapped[User] = relationship(back_populates="alerts")

