from contextlib import asynccontextmanager
from typing import AsyncIterator

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from slowapi import _rate_limit_exceeded_handler
from slowapi.errors import RateLimitExceeded

from app.core.config import settings
from app.core.db import Base, engine
from app.core.rate_limit import limiter
from app.routers import auth, scans
from app import models
from app.services.review_model import model_metrics


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    if (
        settings.app_env.lower() == "production"
        and (
            len(settings.jwt_secret) < 32
            or settings.jwt_secret
            in {
                "development-only-change-before-deploying",
                "replace-this-with-a-long-random-secret",
            }
        )
    ):
        raise RuntimeError("Set a unique JWT_SECRET of at least 32 characters before production.")
    Base.metadata.create_all(bind=engine)
    model_metrics()
    yield


app = FastAPI(
    title="Trust Scanner API",
    description=(
        "Evidence-limited e-commerce risk analysis, review text classification, "
        "dark-pattern signal detection, user history, and reports."
    ),
    version="1.0.0",
    lifespan=lifespan,
)
app.state.limiter = limiter
app.add_exception_handler(RateLimitExceeded, _rate_limit_exceeded_handler)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.allowed_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST"],
    allow_headers=["Authorization", "Content-Type"],
)

@app.get("/health", tags=["system"])
def health() -> dict[str, str]:
    return {"status": "ok"}


app.include_router(auth.router, prefix="/api/v1")
app.include_router(scans.router, prefix="/api/v1")

