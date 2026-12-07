from functools import lru_cache
from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

BACKEND_DIR = Path(__file__).resolve().parents[2]


class Settings(BaseSettings):
    app_env: str = "development"
    database_url: str = (
        "postgresql+psycopg://trustscan:local-development-only@127.0.0.1:5432/trustscan"
    )
    jwt_secret: str = "development-only-change-before-deploying"
    jwt_expire_minutes: int = Field(default=60, gt=0, le=1440)
    cors_origins: str = "http://localhost:8080,http://127.0.0.1:8080"
    openrouter_api_key: str = ""
    openrouter_model: str = "openai/gpt-4o-mini"
    transformers_sentiment_model: str = ""

    model_config = SettingsConfigDict(
        env_file=(BACKEND_DIR / ".env", BACKEND_DIR.parent / ".env.local"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    @property
    def allowed_origins(self) -> list[str]:
        return [origin.strip() for origin in self.cors_origins.split(",") if origin.strip()]


@lru_cache
def get_settings() -> Settings:
    return Settings()


settings = get_settings()

