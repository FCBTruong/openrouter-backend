import portfolioDataDefault from "./data/portfolio.json";

const jsonResponse = (data, status = 200, extraHeaders = {}) => {
  const headers = {
    "Content-Type": "application/json",
    ...extraHeaders,
  };

  return new Response(JSON.stringify(data), { status, headers });
};

const getAllowedOrigin = (requestOrigin, allowedOrigins) => {
  if (allowedOrigins.includes("*")) {
    return "*";
  }

  if (requestOrigin && allowedOrigins.includes(requestOrigin)) {
    return requestOrigin;
  }

  return null;
};

const getClientApiKey = (request) => {
  const xApiKey = request.headers.get("x-api-key");
  if (xApiKey) {
    return xApiKey;
  }

  const auth = request.headers.get("authorization") || "";
  if (/^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, "");
  }

  return null;
};

const buildUpstreamHeaders = (env) => {
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
  };

  if (env.OPENROUTER_HTTP_REFERER) {
    headers["HTTP-Referer"] = env.OPENROUTER_HTTP_REFERER;
  }

  if (env.OPENROUTER_X_TITLE) {
    headers["X-Title"] = env.OPENROUTER_X_TITLE;
  }

  return headers;
};

const parsePortfolioData = (env) => {
  const raw = (env.PORTFOLIO_DATA_JSON || "").trim();
  if (!raw || raw === "{}") {
    return portfolioDataDefault;
  }

  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && Object.keys(parsed).length === 0) {
      return portfolioDataDefault;
    }

    return parsed;
  } catch {
    return portfolioDataDefault;
  }
};

const parseUpstreamBody = (responseText) => {
  try {
    return JSON.parse(responseText);
  } catch {
    return { raw: responseText };
  }
};

const extractErrorMessage = (responseBody) => {
  if (!responseBody || typeof responseBody !== "object") {
    return "";
  }

  const nestedMessage = responseBody.error && typeof responseBody.error === "object"
    ? responseBody.error.message
    : undefined;

  return String(nestedMessage || responseBody.message || responseBody.error || "");
};

const shouldRetryWithFallback = (status, responseBody) => {
  if (status < 400) {
    return false;
  }

  const message = extractErrorMessage(responseBody).toLowerCase();
  return message.includes("not available in your region") || message.includes("provider returned error") && message.includes("region");
};

const buildModelCandidates = (primaryModel, fallbackModels) => {
  return [primaryModel, ...fallbackModels.filter((model) => model !== primaryModel)];
};

const parseFallbackModels = (env) => {
  return (env.PORTFOLIO_FALLBACK_MODELS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
};

const callOpenRouterWithFallback = async (env, basePayload, fallbackModels = []) => {
  const targetUrl = `${(env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/$/, "")}/chat/completions`;
  const modelCandidates = buildModelCandidates(basePayload.model, fallbackModels);
  let lastResult;

  for (const model of modelCandidates) {
    const upstreamResponse = await fetch(targetUrl, {
      method: "POST",
      headers: buildUpstreamHeaders(env),
      body: JSON.stringify({ ...basePayload, model }),
    });

    const upstreamText = await upstreamResponse.text();
    const responseBody = parseUpstreamBody(upstreamText);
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
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const requestOrigin = request.headers.get("Origin");
    const allowedOrigins = (env.ALLOWED_ORIGINS || "*")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);

    const corsOrigin = getAllowedOrigin(requestOrigin, allowedOrigins);
    if (requestOrigin && !corsOrigin) {
      return jsonResponse(
        { error: "Forbidden", message: "CORS origin is not allowed" },
        403
      );
    }

    const corsHeaders = {
      "Access-Control-Allow-Origin": corsOrigin || "*",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type,Authorization,x-api-key",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (url.pathname === "/health" && request.method === "GET") {
      return jsonResponse({ ok: true, service: "openrouter-backend-worker" }, 200, corsHeaders);
    }

    if (
      url.pathname !== "/v1/chat/completions" &&
      url.pathname !== "/v1/portfolio/chat"
    ) {
      return jsonResponse({ error: "Not Found", message: "Endpoint not found" }, 404, corsHeaders);
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: "Method Not Allowed", message: "Use POST" }, 405, corsHeaders);
    }

    if (!env.CLIENT_API_KEY || !env.OPENROUTER_API_KEY) {
      return jsonResponse(
        { error: "Internal Server Error", message: "Missing required worker secrets" },
        500,
        corsHeaders
      );
    }

    const incomingApiKey = getClientApiKey(request);
    if (!incomingApiKey || incomingApiKey !== env.CLIENT_API_KEY) {
      return jsonResponse(
        { error: "Unauthorized", message: "Missing or invalid API key" },
        401,
        corsHeaders
      );
    }

    try {
      let requestBodyText = await request.text();

      if (url.pathname === "/v1/portfolio/chat") {
        let requestJson;
        try {
          requestJson = JSON.parse(requestBodyText || "{}");
        } catch {
          return jsonResponse(
            { error: "Bad Request", message: "Invalid JSON body" },
            400,
            corsHeaders
          );
        }

        const question = requestJson.question;
        if (!question || typeof question !== "string") {
          return jsonResponse(
            { error: "Bad Request", message: "question must be a non-empty string" },
            400,
            corsHeaders
          );
        }

        const portfolioData = parsePortfolioData(env);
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
          model: requestJson.model || env.PORTFOLIO_MODEL || "openai/gpt-4o-mini",
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: question.trim() },
          ],
          temperature: 0.2,
        };

        const result = await callOpenRouterWithFallback(env, payload, parseFallbackModels(env));
        return jsonResponse(result.responseBody, result.upstreamResponse.status, {
          ...corsHeaders,
          "x-proxy-model-used": result.modelUsed,
          "x-proxy-fallback-used": String(result.fallbackUsed),
        });
      }

      const upstreamResponse = await fetch(`${(env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1").replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: buildUpstreamHeaders(env),
        body: requestBodyText,
      });

      const upstreamText = await upstreamResponse.text();
      const body = parseUpstreamBody(upstreamText);

      return jsonResponse(body, upstreamResponse.status, corsHeaders);
    } catch {
      return jsonResponse(
        { error: "Bad Gateway", message: "Failed to reach OpenRouter upstream" },
        502,
        corsHeaders
      );
    }
  },
};
