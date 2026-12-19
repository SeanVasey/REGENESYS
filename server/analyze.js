// Server-side OpenAI proxy for REGENESYS.
//
// The OpenAI key lives only in the server environment (OPENAI_API_KEY) and is
// never shipped to the browser. The client sends the analysis options and the
// images; the server validates them, builds the prompts itself, fixes the
// model and token budget, and calls OpenAI. This keeps the endpoint from being
// usable as a general-purpose OpenAI proxy.
//
// Shared by the Vercel Function (api/analyze.js) and the Vite dev middleware
// (vite.config.js), so local dev and production run the same code.

import { buildSystem, buildUser } from "../src/lib/prompts.js";
import { getTokenLimitParam } from "../src/lib/api.js";
import { MODES, PLATFORMS, DETAILS } from "../src/lib/constants.js";

export const MODEL = "gpt-5-mini-2025-08-07";
export const OPENAI_URL = "https://api.openai.com/v1/chat/completions";
export const MAX_IMAGES = 10;
// Vercel Functions reject request bodies over 4.5 MB before our code runs.
// Stay a little under so we can return a clear error ourselves.
export const MAX_BODY_BYTES = 4_400_000;
export const MAX_SUBJECT_CHARS = 500;
export const VARIANT_COUNTS = [2, 3, 4, 5];
export const TOKENS_BY_DETAIL = {
  concise: 2048,
  standard: 4096,
  production: 8192,
};
export const UPSTREAM_TIMEOUT_MS = 110_000;
export const RATE_LIMIT = { max: 10, windowMs: 60_000 };

const MODE_IDS = new Set(MODES.map((m) => m.id));
const PLATFORM_IDS = new Set(PLATFORMS.map((p) => p.id));
const DETAIL_IDS = new Set(DETAILS.map((d) => d.id));
// Formats OpenAI vision accepts.
const IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;

function json(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function errorResponse(status, message, extraHeaders) {
  return json(status, { error: { message } }, extraHeaders);
}

function isPercent(v) {
  return Number.isFinite(v) && v >= 0 && v <= 100;
}

/**
 * Validate a parsed request body. Returns `{ ok: true, value }` or
 * `{ ok: false, message }`.
 */
export function validateAnalyzeRequest(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, message: "Request body must be a JSON object." };
  }

  const { mode, platform, detail, images, variationConfig, styleSubject } =
    body;

  if (!MODE_IDS.has(mode)) return { ok: false, message: "Unknown mode." };
  if (!PLATFORM_IDS.has(platform))
    return { ok: false, message: "Unknown platform." };
  if (!DETAIL_IDS.has(detail))
    return { ok: false, message: "Unknown detail level." };

  if (!Array.isArray(images) || images.length === 0) {
    return { ok: false, message: "At least one image is required." };
  }
  if (images.length > MAX_IMAGES) {
    return {
      ok: false,
      message: `Too many images. The limit is ${MAX_IMAGES} per analysis.`,
    };
  }
  if (!images.every((src) => typeof src === "string" && IMAGE_DATA_URL.test(src))) {
    return {
      ok: false,
      message: "Images must be PNG, JPEG, WebP or GIF data URLs.",
    };
  }

  let subject = "";
  if (mode === "style-transfer") {
    if (typeof styleSubject !== "string" || !styleSubject.trim()) {
      return { ok: false, message: "Style transfer needs a subject." };
    }
    subject = styleSubject.trim();
    if (subject.length > MAX_SUBJECT_CHARS) {
      return {
        ok: false,
        message: `Subject is too long. The limit is ${MAX_SUBJECT_CHARS} characters.`,
      };
    }
  }

  let variation;
  if (mode === "variation") {
    const v = variationConfig || {};
    if (
      !VARIANT_COUNTS.includes(v.count) ||
      !isPercent(v.color) ||
      !isPercent(v.mood) ||
      !isPercent(v.style) ||
      !isPercent(v.composition)
    ) {
      return { ok: false, message: "Invalid variation settings." };
    }
    variation = {
      count: v.count,
      color: v.color,
      mood: v.mood,
      style: v.style,
      composition: v.composition,
    };
  }

  return {
    ok: true,
    value: { mode, platform, detail, images, variationConfig: variation, styleSubject: subject },
  };
}

/** Build the OpenAI chat completions payload from validated input. */
export function buildOpenAIPayload({
  mode,
  platform,
  detail,
  images,
  variationConfig,
  styleSubject,
}) {
  const system = buildSystem(mode, platform, detail, variationConfig, styleSubject);
  const user = buildUser(
    mode,
    platform,
    detail,
    images.length,
    variationConfig,
    styleSubject,
  );

  return {
    model: MODEL,
    ...getTokenLimitParam(MODEL, TOKENS_BY_DETAIL[detail]),
    messages: [
      { role: "system", content: system },
      {
        role: "user",
        content: [
          { type: "text", text: user },
          ...images.map((url) => ({
            type: "image_url",
            image_url: { url, detail: "high" },
          })),
        ],
      },
    ],
  };
}

/**
 * Fixed-window, per-client request limiter. In-memory, so it is per function
 * instance: a speed bump, not a hard quota. A Vercel Firewall rate-limit rule
 * on /api/analyze is the durable limit.
 */
export function createRateLimiter({ max, windowMs, now = () => Date.now() }) {
  const hits = new Map();
  return function allow(key) {
    const t = now();
    const entry = hits.get(key);
    if (!entry || t - entry.start >= windowMs) {
      hits.set(key, { start: t, count: 1 });
      if (hits.size > 5000) {
        for (const [k, e] of hits) {
          if (t - e.start >= windowMs) hits.delete(k);
        }
      }
      return true;
    }
    entry.count += 1;
    return entry.count <= max;
  };
}

const defaultLimiter = createRateLimiter(RATE_LIMIT);

function isSameHost(origin, request) {
  let originHost;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }
  const host =
    request.headers.get("x-forwarded-host") ||
    request.headers.get("host") ||
    new URL(request.url).host;
  return originHost === host;
}

function clientKey(request) {
  const fwd = request.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return request.headers.get("x-real-ip") || "unknown";
}

/**
 * Handle POST /api/analyze. Returns a web-standard Response.
 *
 * @param {Request} request
 * @param {{ apiKey?: string, fetchImpl?: typeof fetch, limiter?: (key: string) => boolean }} options
 */
export async function handleAnalyze(
  request,
  { apiKey, fetchImpl = fetch, limiter = defaultLimiter } = {},
) {
  if (request.method !== "POST") {
    return errorResponse(405, "Method not allowed.", { Allow: "POST" });
  }

  // Browsers always send Origin on cross-site POSTs. Only same-origin pages
  // (this deployment's own host) may call the endpoint from a browser.
  const origin = request.headers.get("origin");
  if (origin && !isSameHost(origin, request)) {
    return errorResponse(403, "Cross-origin requests are not allowed.");
  }

  if (!limiter(clientKey(request))) {
    return errorResponse(429, "Too many requests. Wait a minute and try again.", {
      "Retry-After": "60",
    });
  }

  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return errorResponse(413, "Images are too large. Try fewer or smaller images.");
  }

  let raw;
  try {
    raw = await request.text();
  } catch {
    return errorResponse(400, "Could not read the request body.");
  }
  if (raw.length > MAX_BODY_BYTES) {
    return errorResponse(413, "Images are too large. Try fewer or smaller images.");
  }

  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return errorResponse(400, "Request body must be valid JSON.");
  }

  const checked = validateAnalyzeRequest(body);
  if (!checked.ok) return errorResponse(400, checked.message);

  if (!apiKey) {
    return errorResponse(500, "The server is missing OPENAI_API_KEY.");
  }

  let upstream;
  try {
    upstream = await fetchImpl(OPENAI_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(buildOpenAIPayload(checked.value)),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err?.name === "TimeoutError";
    return errorResponse(
      timedOut ? 504 : 502,
      timedOut ? "The model took too long to respond." : "Could not reach OpenAI.",
    );
  }

  if (!upstream.ok) {
    // Never pass upstream error text through: OpenAI auth errors echo part of
    // the key. Log the status server-side and return a generic message.
    console.error(`OpenAI request failed with status ${upstream.status}`);
    if (upstream.status === 429) {
      return errorResponse(429, "OpenAI is rate limiting requests. Try again shortly.", {
        "Retry-After": "30",
      });
    }
    return errorResponse(502, `OpenAI request failed (status ${upstream.status}).`);
  }

  let data;
  try {
    data = await upstream.json();
  } catch {
    return errorResponse(502, "OpenAI returned an unreadable response.");
  }

  const text = data?.choices?.[0]?.message?.content;
  if (typeof text !== "string" || !text) {
    return errorResponse(502, "No response generated by the model.");
  }

  return json(200, { text });
}
