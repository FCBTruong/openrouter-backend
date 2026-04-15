# OpenRouter Backend Proxy

This service exposes one public endpoint for clients, protected by a fixed API key, then forwards requests to OpenRouter.

## 1) Setup

```bash
npm install
cp .env.example .env
```

Fill in these variables in `.env`:

- `CLIENT_API_KEY`: fixed key used by clients to call this backend.
- `OPENROUTER_API_KEY`: your real OpenRouter API key.
- `OPENROUTER_BASE_URL`: default is `https://openrouter.ai/api/v1`.
- `ALLOWED_ORIGINS`: `*` or a comma-separated list of origins.
- `OPENROUTER_HTTP_REFERER` and `OPENROUTER_X_TITLE`: optional headers recommended by OpenRouter.

## 2) Run

```bash
npm run dev
```

or:

```bash
npm start
```

Health check endpoint:

```bash
GET /health
```

## 3) Client API

### Endpoint

```bash
POST /v1/chat/completions
```

### Auth

Send one of these headers:

- Header `x-api-key: <CLIENT_API_KEY>`
- Header `Authorization: Bearer <CLIENT_API_KEY>`

### Body

The request body should follow the OpenRouter Chat Completions format. Example:

```json
{
  "model": "openai/gpt-4o-mini",
  "messages": [
    { "role": "user", "content": "Hello" }
  ]
}
```

### Example request

```bash
curl -X POST http://localhost:3000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "x-api-key: your-permanent-client-key" \
  -d '{
    "model": "openai/gpt-4o-mini",
    "messages": [{"role":"user","content":"Say hi"}]
  }'
```

## 4) Dedicated Portfolio Chat API

This API is specialized for portfolio Q&A. The model is instructed to answer only from your portfolio data source.

### 4.1 Portfolio data source

Edit this file:

```text
src/data/portfolio.json
```

Both the local server and Cloudflare Worker load this file by default and inject it into the model context.
You can still override Worker data via `PORTFOLIO_DATA_JSON` in `wrangler.toml` if needed.

### 4.2 Endpoint

```bash
POST /v1/portfolio/chat
```

### 4.3 Request body

```json
{
  "question": "What projects have you built?",
  "model": "openai/gpt-4o-mini"
}
```

- `question` is required.
- `model` is optional. If omitted, it uses `PORTFOLIO_MODEL` from env.
- If the selected model is region-blocked, the server can retry with `PORTFOLIO_FALLBACK_MODELS`.

### 4.4 Example request

```bash
curl -X POST http://localhost:3000/v1/portfolio/chat \
  -H "Content-Type: application/json" \
  -H "x-api-key: your-permanent-client-key" \
  -d '{
    "question": "Give me a short summary of your experience"
  }'
```

## 5) Deployment notes

- Keep `OPENROUTER_API_KEY` on the server only, never expose it to clients.
- In production, set `ALLOWED_ORIGINS` to specific domains instead of `*`.
- Rotate `CLIENT_API_KEY` periodically, even if you treat it as permanent.
- Portfolio chat automatically retries fallback models when OpenRouter returns a region availability error.

## 6) Deploy to Cloudflare Free (Workers)

This project already includes a Worker entry at `src/worker.mjs` for Cloudflare free-tier deployment.

### 6.1 Install and log in

```bash
npm install
npx wrangler login
```

### 6.2 Set secrets on Cloudflare

```bash
npx wrangler secret put CLIENT_API_KEY
npx wrangler secret put OPENROUTER_API_KEY
```

### 6.3 Deploy

```bash
npm run cf:deploy
```

After deployment, you will get a URL like:

```text
https://openrouter-backend.<subdomain>.workers.dev
```

### 6.4 Set regular variables (non-secret)

Edit the `[vars]` section in `wrangler.toml`:

- `OPENROUTER_BASE_URL`
- `PORTFOLIO_MODEL`
- `PORTFOLIO_FALLBACK_MODELS`
- `PORTFOLIO_DATA_JSON`
- `ALLOWED_ORIGINS`
- `OPENROUTER_HTTP_REFERER`
- `OPENROUTER_X_TITLE`

Then deploy again:

```bash
npm run cf:deploy
```

### 6.5 Call API after deployment

```bash
curl -X POST "https://openrouter-backend.<subdomain>.workers.dev/v1/chat/completions" \
  -H "Content-Type: application/json" \
  -H "x-api-key: <CLIENT_API_KEY>" \
  -d '{
    "model": "openai/gpt-4o-mini",
    "messages": [{"role":"user","content":"Hello"}]
  }'
```

Portfolio endpoint on Worker:

```bash
curl -X POST "https://openrouter-backend.<subdomain>.workers.dev/v1/portfolio/chat" \
  -H "Content-Type: application/json" \
  -H "x-api-key: <CLIENT_API_KEY>" \
  -d '{
    "question": "What are your core skills?"
  }'
```

If a fallback model is used, the response includes these headers:

- `x-proxy-model-used`
- `x-proxy-fallback-used`
