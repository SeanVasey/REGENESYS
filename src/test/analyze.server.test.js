// @vitest-environment node
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  handleAnalyze,
  validateAnalyzeRequest,
  buildOpenAIPayload,
  createRateLimiter,
  MODEL,
  MAX_IMAGES,
  MAX_BODY_BYTES,
  MAX_SUBJECT_CHARS,
} from "../../server/analyze.js";

const PNG = "data:image/png;base64,iVBORw0KGgo=";
const HOST = "regenesys.example.com";
const KEY = "test-key-not-real";

function makeRequest(body, { method = "POST", origin = `https://${HOST}`, headers = {} } = {}) {
  const h = { host: HOST, "content-type": "application/json", ...headers };
  if (origin) h.origin = origin;
  return new Request(`https://${HOST}/api/analyze`, {
    method,
    headers: h,
    body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined,
  });
}

const validBody = { mode: "single", platform: "universal", detail: "standard", images: [PNG] };
const allow = () => true;

function okUpstream(text = "===PROMPT===\nA cat") {
  return vi.fn().mockResolvedValue(
    new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }),
  );
}

describe("validateAnalyzeRequest", () => {
  it("accepts a minimal valid request", () => {
    expect(validateAnalyzeRequest(validBody).ok).toBe(true);
  });

  it("rejects unknown mode, platform and detail", () => {
    expect(validateAnalyzeRequest({ ...validBody, mode: "x" }).ok).toBe(false);
    expect(validateAnalyzeRequest({ ...validBody, platform: "x" }).ok).toBe(false);
    expect(validateAnalyzeRequest({ ...validBody, detail: "x" }).ok).toBe(false);
  });

  it("rejects missing, non-image and too many images", () => {
    expect(validateAnalyzeRequest({ ...validBody, images: [] }).ok).toBe(false);
    expect(validateAnalyzeRequest({ ...validBody, images: ["https://evil.example/x.png"] }).ok).toBe(false);
    expect(validateAnalyzeRequest({ ...validBody, images: ["data:text/html;base64,PGI+"] }).ok).toBe(false);
    expect(
      validateAnalyzeRequest({ ...validBody, images: Array(MAX_IMAGES + 1).fill(PNG) }).ok,
    ).toBe(false);
  });

  it("requires a bounded subject for style transfer", () => {
    const base = { ...validBody, mode: "style-transfer" };
    expect(validateAnalyzeRequest(base).ok).toBe(false);
    expect(validateAnalyzeRequest({ ...base, styleSubject: "x".repeat(MAX_SUBJECT_CHARS + 1) }).ok).toBe(false);
    const ok = validateAnalyzeRequest({ ...base, styleSubject: "  a fox  " });
    expect(ok.ok).toBe(true);
    expect(ok.value.styleSubject).toBe("a fox");
  });

  it("validates variation settings", () => {
    const base = { ...validBody, mode: "variation" };
    const good = { color: 50, mood: 50, style: 50, composition: 30, count: 3 };
    expect(validateAnalyzeRequest({ ...base, variationConfig: good }).ok).toBe(true);
    expect(validateAnalyzeRequest({ ...base, variationConfig: { ...good, count: 50 } }).ok).toBe(false);
    expect(validateAnalyzeRequest({ ...base, variationConfig: { ...good, color: 101 } }).ok).toBe(false);
  });
});

describe("buildOpenAIPayload", () => {
  it("fixes the model and token budget server-side", () => {
    const { value } = validateAnalyzeRequest({ ...validBody, detail: "production" });
    const payload = buildOpenAIPayload(value);
    expect(payload.model).toBe(MODEL);
    expect(payload.max_completion_tokens).toBe(8192);
    expect(payload.messages[0].role).toBe("system");
    expect(payload.messages[1].content[1]).toEqual({
      type: "image_url",
      image_url: { url: PNG, detail: "high" },
    });
  });
});

describe("handleAnalyze", () => {
  it("rejects non-POST methods", async () => {
    const res = await handleAnalyze(makeRequest(null, { method: "GET" }), { apiKey: KEY, limiter: allow });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("rejects cross-origin browser requests", async () => {
    const fetchImpl = okUpstream();
    const res = await handleAnalyze(makeRequest(validBody, { origin: "https://evil.example" }), {
      apiKey: KEY,
      fetchImpl,
      limiter: allow,
    });
    expect(res.status).toBe(403);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects invalid JSON and invalid input with 400", async () => {
    let res = await handleAnalyze(makeRequest("{nope"), { apiKey: KEY, limiter: allow });
    expect(res.status).toBe(400);
    res = await handleAnalyze(makeRequest({ ...validBody, mode: "x" }), { apiKey: KEY, limiter: allow });
    expect(res.status).toBe(400);
  });

  it("rejects oversized bodies with 413", async () => {
    const big = { ...validBody, images: ["data:image/png;base64," + "A".repeat(MAX_BODY_BYTES)] };
    const res = await handleAnalyze(makeRequest(big), { apiKey: KEY, limiter: allow });
    expect(res.status).toBe(413);
  });

  it("returns 500 when the server key is missing", async () => {
    const res = await handleAnalyze(makeRequest(validBody), { apiKey: "", limiter: allow });
    expect(res.status).toBe(500);
    expect((await res.json()).error.message).toMatch(/OPENAI_API_KEY/);
  });

  it("calls OpenAI with the server key and returns only the text", async () => {
    const fetchImpl = okUpstream("===PROMPT===\nA cat");
    const res = await handleAnalyze(makeRequest(validBody), { apiKey: KEY, fetchImpl, limiter: allow });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "===PROMPT===\nA cat" });

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/chat/completions");
    expect(init.headers.Authorization).toBe(`Bearer ${KEY}`);
    expect(JSON.parse(init.body).model).toBe(MODEL);
  });

  it("does not leak upstream error text (which can echo the key)", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}` } }), {
        status: 401,
      }),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await handleAnalyze(makeRequest(validBody), { apiKey: KEY, fetchImpl, limiter: allow });
    expect(res.status).toBe(502);
    expect(await res.text()).not.toContain(KEY);
  });

  it("maps upstream rate limiting to 429", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("{}", { status: 429 }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await handleAnalyze(makeRequest(validBody), { apiKey: KEY, fetchImpl, limiter: allow });
    expect(res.status).toBe(429);
  });

  it("returns 429 when the per-client limit is hit", async () => {
    const res = await handleAnalyze(makeRequest(validBody), { apiKey: KEY, limiter: () => false });
    expect(res.status).toBe(429);
  });
});

describe("createRateLimiter", () => {
  it("allows max requests per window, then resets", () => {
    let t = 0;
    const allowReq = createRateLimiter({ max: 2, windowMs: 1000, now: () => t });
    expect(allowReq("a")).toBe(true);
    expect(allowReq("a")).toBe(true);
    expect(allowReq("a")).toBe(false);
    expect(allowReq("b")).toBe(true);
    t = 1000;
    expect(allowReq("a")).toBe(true);
  });
});

describe("client bundle (regression)", () => {
  it("never references a browser-exposed OpenAI key or calls OpenAI directly", () => {
    for (const file of ["../App.jsx", "../lib/api.js", "../lib/images.js"]) {
      const src = readFileSync(new URL(file, import.meta.url), "utf8");
      expect(src).not.toMatch(/VITE_OPENAI/);
      expect(src).not.toMatch(/api\.openai\.com/);
    }
  });
});
