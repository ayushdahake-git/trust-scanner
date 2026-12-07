# Trust Scanner

create a project about dark pattern and fake review detctor that can dtect both use api and also use url i can paste and u can scan and find review is genune or not all ecommer app like flipkart amazon messho add history aslo get me risk in percentege and suugestion u can buy or not give fast

This project was built with [Lovable](https://lovable.dev).

## Build with Lovable

Continue developing this project in the [Lovable editor](https://lovable.dev/projects/94f166f6-c5d5-443d-9939-cb855bb61e2d).

- **Ship faster**: describe what you want to build and Lovable handles the code.
- **Stay in sync**: every change made in Lovable is committed straight to this repository.
- **Full ownership**: this code is yours. Push to `main` on GitHub and your changes sync back into Lovable, ready for your next prompt.

## Development

Prefer working locally? You need Node.js and npm — [install with nvm](https://github.com/nvm-sh/nvm#installing-and-updating).

```sh
git clone <this-repository-url>
cd <repository-name>
npm i
npm run dev
```

## Product data, prices, and review estimates

The scanner supports Amazon.in, Flipkart, Meesho, and Myntra links. It reads product details from
page metadata when the store exposes them, including the image, current price, rating, and review
count. Retailers may block automated access or omit metadata, so a field can be unavailable; prices
are best effort and must be confirmed at checkout.

Review risk is an estimate based on review text that was actually available to the scan. Use the
review checker to paste review samples when the product page does not expose them. Similar wording
or an AI score is not proof that any review is fake or genuine.

## OpenRouter API key

The AI scanner and floating Trust Assistant use the key only on the server:

1. Create a `.env.local` file in the project root (next to `package.json`).
2. Add `OPENROUTER_API_KEY=sk-or-your-key` to that file.
3. Restart `npm run dev`.

Do not use a `VITE_` prefix and do not paste the key into the UI or commit it to source control.
For deployment, configure `OPENROUTER_API_KEY` as a server-side secret in the hosting provider.
Without a key, the scanner uses limited local text heuristics and the chatbot is disabled.

## Automatic review scanning (Chrome)

The server-side product scan cannot read reviews that a retailer loads only in the browser. To scan
the reviews currently rendered on an Amazon.in or Flipkart product page:

1. Start the app at `http://localhost:8080/`.
2. In Chrome, open `chrome://extensions`, enable Developer mode, and choose **Load unpacked**.
   Select this project's `browser-extension` folder.
3. Open an Amazon.in or Flipkart product page. Expand the reviews and scroll to load review text.
4. Click the BS Meter extension icon and choose **Analyze loaded reviews**. The app opens and
   analyzes up to 20 review samples with the product listing.

Only review text present in the page DOM is collected; the extension does not bypass login,
CAPTCHA, or retailer access controls. Review classifications are estimates, not proof.

## Optional FastAPI + PostgreSQL backend

The existing TanStack Start server functions remain in place for OpenRouter chat and the original
scan path. A separate Python API adds persistent accounts, scan reports, history, dashboard metrics,
and alerts. Set `VITE_API_BASE_URL` to use the FastAPI scanner from the existing dashboard; leave it
unset to keep using the existing TanStack scanner.

The FastAPI scanner also uses `OPENROUTER_API_KEY` when configured. It reads the key from the
project-root `.env.local` (the same file used by the existing app) or `backend\.env`. The key stays
server-side; after changing it, restart the Python API. Successful scans show `openrouter` as the
analysis source. If the key is missing or the provider is unavailable, the response labels the
local scikit-learn/rule fallback in its summary.

### Local setup (Windows PowerShell)

From the folder containing `package.json`:

```powershell
Copy-Item backend\.env.example backend\.env
docker compose up -d postgres
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
```

In `backend\.env`, set a long random `JWT_SECRET`. The sample database URL and Compose credentials
are for local development only. Then start the API in a terminal:

```powershell
.\.venv\Scripts\python.exe -m uvicorn app.main:app --app-dir backend --reload --host 127.0.0.1 --port 8000
```

In the existing root `.env.local` file, add the non-secret frontend setting:

```text
VITE_API_BASE_URL=http://127.0.0.1:8000/api/v1
```

Restart `npm run dev`. The account button in the dashboard supports registration and sign-in; use
**Analytics**, **My Reports**, and **Notifications** to view API-backed metrics/history/alerts.
The bearer token is kept in browser session storage. The existing TanStack app can still run without
the Python service when `VITE_API_BASE_URL` is unset.

API docs: <http://127.0.0.1:8000/docs>. Change `DATABASE_URL` in `backend\.env` to use a separately
managed PostgreSQL database. The API initializes tables from SQLAlchemy models when it starts.

### API surface

- `POST /api/v1/auth/register`, `POST /api/v1/auth/login`, `GET /api/v1/auth/me`
- `POST /api/v1/scans` for URL or text scans; product URL scanning is restricted to HTTPS
  Amazon.in, Flipkart, Meesho, and Myntra hosts
- `POST /api/v1/reviews/analyze`, `POST /api/v1/dark-patterns/detect`
- `GET /api/v1/history`, `GET /api/v1/history/compare`, `GET /api/v1/reports/{scan_id}`
- `GET /api/v1/dashboard`, `GET /api/v1/alerts`, `POST /api/v1/alerts/{alert_id}/read`
- `GET /api/v1/models/metrics`, `GET /health`

Passwords are Argon2-hashed; account routes use JWT bearer tokens. Rate limits are applied in
process memory, so a multi-worker production deployment should use a shared limiter store. URL
fetching checks the retailer allowlist, HTTPS, DNS public IPs, redirect destinations, timeouts, and
response size. This reduces SSRF risk; it is not permission to bypass retailer access controls.

### What the scores mean

Review text is classified by an actual scikit-learn TF-IDF + logistic-regression model, trained when
the API starts from `backend/data/reviews.csv`. The bundled data is small and illustrative, not a
representative marketplace corpus. `/api/v1/models/metrics` reports a deterministic holdout split;
these metrics are demonstration/evaluation plumbing, not production-quality validation. Reviewer
identity, verified purchase, reviewer activity, and broad review-manipulation networks are not
available from the text-only inputs. Duplicate checks only compare samples in the submitted batch.

Dark-pattern checks are explainable text-pattern rules for urgency, charges, discounts, forced
actions, confirm shaming, subscription/cancellation language, scarcity, and countdowns. They are
signals—not proof—and cannot see hidden checkout steps or dynamic content not returned by the page.
The scanner reads up to the first two megabytes of a product page to find visible prices and other
metadata. Amazon visible price/image metadata and rendered review snippets are read when present;
other fields fall back to structured page metadata. Retailers may block access or load reviews
dynamically. Larger pages are marked partial; use the browser extension or paste review samples
instead of treating missing data as a clean result.
The optional `requirements-ai.txt` installs Transformers and PyTorch. Set
`TRANSFORMERS_SENTIMENT_MODEL` in `backend\.env` to enable a Hugging Face sentiment pipeline; model
weights are downloaded by Transformers on first use. Without that setting, sentiment uses the local
lexicon rule. The API reports partial/unavailable content instead of claiming a complete scan.

Run API tests with:

```powershell
.\.venv\Scripts\python.exe -m pytest backend\tests
```
