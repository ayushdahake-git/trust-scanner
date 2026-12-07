import os
import sys
from pathlib import Path

from fastapi.testclient import TestClient
import pytest

os.environ["DATABASE_URL"] = "sqlite+pysqlite:///:memory:"
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.main import app
from app.core.config import settings


@pytest.fixture(autouse=True)
def disable_openrouter_for_tests(monkeypatch):
    monkeypatch.setattr(settings, "openrouter_api_key", "")


@pytest.fixture
def client():
    with TestClient(app) as test_client:
        yield test_client

