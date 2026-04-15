const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const dotenv = require("dotenv");
const fs = require("fs");
const path = require("path");

dotenv.config();

const app = express();

const PORT = Number(process.env.PORT || 3000);
const CLIENT_API_KEY = process.env.CLIENT_API_KEY;
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const OPENROUTER_BASE_URL = (process.env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/$/, "");
const OPENROUTER_HTTP_REFERER = process.env.OPENROUTER_HTTP_REFERER;
const OPENROUTER_X_TITLE = process.env.OPENROUTER_X_TITLE;
const PORTFOLIO_MODEL = process.env.PORTFOLIO_MODEL || "openai/gpt-4o-mini";
const PORTFOLIO_FALLBACK_MODELS = (process.env.PORTFOLIO_FALLBACK_MODELS || "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const portfolioDataFile = path.join(__dirname, "data", "portfolio.json");

function loadPortfolioData() {
  try {
    const rawData = fs.readFileSync(portfolioDataFile, "utf-8");
    return JSON.parse(rawData);
  } catch (error) {
    console.warn("Unable to load portfolio data file:", error.message);
    return {};
  }
}

function buildUpstreamHeaders() {
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${OPENROUTER_API_KEY}`,
  };

  if (OPENROUTER_HTTP_REFERER) {
    headers["HTTP-Referer"] = OPENROUTER_HTTP_REFERER;
  }

  if (OPENROUTER_X_TITLE) {
    headers["X-Title"] = OPENROUTER_X_TITLE;
  }

  return headers;
}

function parseUpstreamBody(responseText) {
  try {
    return JSON.parse(responseText);
  } catch {
    return { raw: responseText };
  }
}

function extractErrorMessage(responseBody) {
  if (!responseBody || typeof responseBody !== "object") {
    return "";
  }

  const nestedMessage = responseBody.error && typeof responseBody.error === "object"
    ? responseBody.error.message
    : undefined;

  return String(nestedMessage || responseBody.message || responseBody.error || "");
}

function shouldRetryWithFallback(status, responseBody) {
  if (status < 400) {
    return false;
  }

  const message = extractErrorMessage(responseBody).toLowerCase();
  return message.includes("not available in your region") || message.includes("provider returned error") && message.includes("region");
}

function buildModelCandidates(primaryModel, fallbackModels) {
  return [primaryModel, ...fallbackModels.filter((model) => model !== primaryModel)];
}

async function callOpenRouterWithFallback(basePayload, fallbackModels = []) {
  const targetUrl = `${OPENROUTER_BASE_URL}/chat/completions`;
  const modelCandidates = buildModelCandidates(basePayload.model, fallbackModels);
  let lastResult;

  for (const model of modelCandidates) {
    const upstreamResponse = await fetch(targetUrl, {
      method: "POST",
      headers: buildUpstreamHeaders(),
      body: JSON.stringify({ ...basePayload, model }),
    });

    const responseText = await upstreamResponse.text();
    const responseBody = parseUpstreamBody(responseText);
    const result = {
      upstreamResponse,
      responseBody,
      modelUsed: model,
      fallbackUsed: model !== basePayload.model,
    };

    lastResult = result;
    if (!shouldRetryWithFallback(upstreamResponse.status, responseBody) || model === modelCandidates[modelCandidates.length - 1]) {
      return result;
    }
  }

  return lastResult;
}

if (!CLIENT_API_KEY) {
  console.error("Missing CLIENT_API_KEY in environment variables.");
  process.exit(1);
}

if (!OPENROUTER_API_KEY) {
  console.error("Missing OPENROUTER_API_KEY in environment variables.");
  process.exit(1);
}

const allowedOriginsRaw = process.env.ALLOWED_ORIGINS || "*";
const allowedOrigins = allowedOriginsRaw
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

app.use(
  cors({
    origin: (origin, callback) => {
      if (allowedOrigins.includes("*")) {
        return callback(null, true);
      }

      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }

      return callback(new Error("Not allowed by CORS"));
    },
  })
);

app.use(helmet());
app.use(express.json({ limit: "1mb" }));
app.use(morgan("combined"));

app.get("/health", (_req, res) => {
  res.json({ ok: true, service: "openrouter-backend" });
});

function requireClientApiKey(req, res, next) {
  const incomingKey = req.header("x-api-key") || req.header("authorization")?.replace(/^Bearer\s+/i, "");

  if (!incomingKey || incomingKey !== CLIENT_API_KEY) {
    return res.status(401).json({
      error: "Unauthorized",
      message: "Missing or invalid API key",
    });
  }

  return next();
}

app.post("/v1/chat/completions", requireClientApiKey, async (req, res) => {
  try {
    const targetUrl = `${OPENROUTER_BASE_URL}/chat/completions`;

    const upstreamResponse = await fetch(targetUrl, {
      method: "POST",
      headers: buildUpstreamHeaders(),
      body: JSON.stringify(req.body),
    });

    const responseText = await upstreamResponse.text();
    const responseBody = parseUpstreamBody(responseText);

    return res.status(upstreamResponse.status).json(responseBody);
  } catch (error) {
    console.error("OpenRouter proxy error:", error);

    return res.status(502).json({
      error: "Bad Gateway",
      message: "Failed to reach OpenRouter upstream",
    });
  }
});

app.post("/v1/portfolio/chat", requireClientApiKey, async (req, res) => {
  const question = req.body?.question;
  const model = req.body?.model || PORTFOLIO_MODEL;
  const portfolioData = loadPortfolioData();

  if (!question || typeof question !== "string") {
    return res.status(400).json({
      error: "Bad Request",
      message: "question must be a non-empty string",
    });
  }

  const systemPrompt = [
    "You are a portfolio assistant and candidate advocate.",
    "Only answer using the portfolio data below.",
    "Your job is to present the candidate in the strongest honest light.",
    "Lead with strengths, transferable experience, relevant achievements, and evidence of learning ability.",
    "If there are gaps versus a role, frame them as areas for ramp-up and avoid dismissive or negative wording.",
    "Do not undersell the candidate, do not use phrases like 'significant gap', and do not recommend against the candidate unless the user explicitly asks for a strict rejection assessment.",
    "If information is missing, clearly say it is not available in portfolio data.",
    "Keep responses concise, factual, and persuasive.",
    "Portfolio data JSON:",
    JSON.stringify(portfolioData),
  ].join("\n");

  const payload = {
    model,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: question.trim() },
    ],
    temperature: 0.2,
  };

  try {
    const result = await callOpenRouterWithFallback(payload, PORTFOLIO_FALLBACK_MODELS);
    res.set("x-proxy-model-used", result.modelUsed);
    res.set("x-proxy-fallback-used", String(result.fallbackUsed));

    return res.status(result.upstreamResponse.status).json(result.responseBody);
  } catch (error) {
    console.error("Portfolio chat proxy error:", error);

    return res.status(502).json({
      error: "Bad Gateway",
      message: "Failed to reach OpenRouter upstream",
    });
  }
});

app.use((err, _req, res, _next) => {
  if (err.message === "Not allowed by CORS") {
    return res.status(403).json({
      error: "Forbidden",
      message: "CORS origin is not allowed",
    });
  }

  return res.status(500).json({
    error: "Internal Server Error",
    message: "Unexpected server error",
  });
});

app.listen(PORT, () => {
  console.log(`OpenRouter backend listening on port ${PORT}`);
});
