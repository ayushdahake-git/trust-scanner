from uuid import uuid4


def _register(client):
    email = f"test-{uuid4().hex}@example.com"
    response = client.post(
        "/api/v1/auth/register",
        json={"email": email, "password": "long-secure-pass-2026"},
    )
    assert response.status_code == 201
    return response.json()["access_token"], email


def test_registration_login_and_private_dashboard(client):
    token, email = _register(client)
    headers = {"Authorization": f"Bearer {token}"}

    dashboard = client.get("/api/v1/dashboard")
    assert dashboard.status_code == 401
    assert client.get("/api/v1/auth/me", headers=headers).json()["email"] == email

    login = client.post(
        "/api/v1/auth/login",
        json={"email": email, "password": "long-secure-pass-2026"},
    )
    assert login.status_code == 200
    assert login.json()["token_type"] == "bearer"


def test_authenticated_scan_persists_history_report_and_dashboard(client):
    token, _ = _register(client)
    headers = {"Authorization": f"Bearer {token}"}
    scan = client.post(
        "/api/v1/scans",
        headers=headers,
        json={
            "mode": "text",
            "value": (
                "Hurry, only 2 left, limited-time offer. "
                "The jacket is warm but the zipper catches after washing."
            ),
        },
    )
    assert scan.status_code == 200, scan.text
    payload = scan.json()
    assert payload["scanId"] > 0
    assert payload["dataCoverage"]["completeWebsiteScan"] is False
    assert payload["analysisSource"] == "sklearn_tfidf_logistic_regression"

    history = client.get("/api/v1/history", headers=headers)
    assert history.status_code == 200
    assert history.json()[0]["id"] == payload["scanId"]
    report = client.get(f"/api/v1/reports/{payload['scanId']}", headers=headers)
    assert report.status_code == 200
    assert report.json()["darkPatterns"][0]["name"] == "Fake urgency"

    dashboard = client.get("/api/v1/dashboard", headers=headers)
    assert dashboard.status_code == 200
    assert dashboard.json()["totalScans"] == 1
    assert dashboard.json()["totalWebsitesScanned"] == 0


def test_alert_is_created_for_high_risk_scan(client):
    token, _ = _register(client)
    headers = {"Authorization": f"Bearer {token}"}
    response = client.post(
        "/api/v1/scans",
        headers=headers,
        json={
            "mode": "text",
            "value": (
                "Hurry. Only 1 left. Hidden charges at checkout. Auto-renewal. "
                "Was ₹9000, now 90% off. Must sign in to continue. "
                "No thanks, I don't want to save. Countdown timer."
            ),
            "review_texts": [
                "Amazing perfect excellent product, best product ever, buy now!",
                "Amazing perfect excellent product, best product ever, buy now!",
                "Amazing perfect excellent product, best product ever, buy now!",
            ],
        },
    )
    assert response.status_code == 200
    alerts = client.get("/api/v1/alerts", headers=headers)
    assert alerts.status_code == 200
    assert alerts.json()
    assert alerts.json()[0]["read"] is False

