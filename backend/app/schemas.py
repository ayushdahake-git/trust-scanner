from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator


class RegisterRequest(BaseModel):
    email: str = Field(min_length=5, max_length=320)
    password: str = Field(min_length=12, max_length=128)

    @field_validator("email")
    @classmethod
    def normalize_email(cls, value: str) -> str:
        normalized = value.strip().lower()
        if "@" not in normalized or "." not in normalized.rsplit("@", 1)[-1]:
            raise ValueError("Enter a valid email address.")
        return normalized


class LoginRequest(BaseModel):
    email: str = Field(min_length=5, max_length=320)
    password: str = Field(min_length=1, max_length=128)

    @field_validator("email")
    @classmethod
    def normalize_email(cls, value: str) -> str:
        return value.strip().lower()


class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    expires_in: int


class UserResponse(BaseModel):
    id: int
    email: str

    model_config = ConfigDict(from_attributes=True)


class ScanRequest(BaseModel):
    mode: Literal["url", "text"] = "url"
    value: str = Field(min_length=3, max_length=20_000)
    review_texts: list[str] = Field(default_factory=list, max_length=30)

    @field_validator("review_texts")
    @classmethod
    def limit_review_texts(cls, values: list[str]) -> list[str]:
        if any(len(value) > 1200 for value in values):
            raise ValueError("Each review sample must be 1200 characters or fewer.")
        return [value.strip() for value in values if value.strip()]


class ReviewRequest(BaseModel):
    reviews: list[str] = Field(min_length=1, max_length=30)

    @field_validator("reviews")
    @classmethod
    def validate_reviews(cls, values: list[str]) -> list[str]:
        cleaned = [value.strip() for value in values if value.strip()]
        if not cleaned:
            raise ValueError("Provide at least one non-empty review.")
        if any(len(value) > 1200 for value in cleaned):
            raise ValueError("Each review sample must be 1200 characters or fewer.")
        return cleaned


class DarkPatternRequest(BaseModel):
    text: str = Field(min_length=20, max_length=20_000)


class AlertResponse(BaseModel):
    id: int
    scan_id: int
    title: str
    message: str
    created_at: str
    read: bool


class ScanHistoryResponse(BaseModel):
    id: int
    scanned_at: str
    product_title: str
    platform: str
    risk_percent: float | None
    trust_score: float | None
    verdict: str

