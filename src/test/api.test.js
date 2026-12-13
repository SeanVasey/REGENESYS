import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  fetchWithRetry,
  getTokenLimitParam,
  resolveOpenAIModel,
  inspectCompletion,
  nextRetryCap,
  isRetryableHttpStatus,
  completeChatWithRetry,
  DEFAULT_OPENAI_MODEL,
  USER_ERROR_EMPTY,
  USER_ERROR_LENGTH,
  USER_ERROR_NO_CHOICE,
} from "../lib/api.js";

describe("resolveOpenAIModel", () => {
  it("defaults to gpt-6.1-terra when unset or empty", () => {
    expect(resolveOpenAIModel(undefined)).toBe("gpt-6.1-terra");
    expect(resolveOpenAIModel("")).toBe("gpt-6.1-terra");
    expect(resolveOpenAIModel("   ")).toBe("gpt-6.1-terra");
  });

  it("accepts allowlisted ids", () => {
    expect(resolveOpenAIModel("gpt-6.1-terra")).toBe("gpt-6.1-terra");
    expect(resolveOpenAIModel("gpt-6-luna")).toBe("gpt-6-luna");
  });

  it("falls back to the default for unknown or unsafe values", () => {
    expect(resolveOpenAIModel("gpt-5-mini-2025-08-07")).toBe(DEFAULT_OPENAI_MODEL);
    expect(resolveOpenAIModel("gpt-5.5")).toBe(DEFAULT_OPENAI_MODEL);
    expect(resolveOpenAIModel("openai/gpt-6.1-terra")).toBe(DEFAULT_OPENAI_MODEL);
  });
});

describe("getTokenLimitParam", () => {
  it("uses max_completion_tokens for GPT-5 models", () => {
    const result = getTokenLimitParam("gpt-5-mini-2025-08-07", 2048);
    expect(result).toEqual({ max_completion_tokens: 2048 });
  });

  it("uses max_completion_tokens for GPT-6 models", () => {
    expect(getTokenLimitParam("gpt-6.1-terra", 2048)).toEqual({
      max_completion_tokens: 2048,
    });
    expect(getTokenLimitParam("gpt-6-luna", 4096)).toEqual({
      max_completion_tokens: 4096,
    });
  });

  it("uses max_completion_tokens for gateway-prefixed GPT-6 ids", () => {
    expect(getTokenLimitParam("openai/gpt-6.1-terra", 2048)).toEqual({
      max_completion_tokens: 2048,
    });
  });

  it("uses max_tokens only for known legacy GPT-3/4 family ids", () => {
    expect(getTokenLimitParam("gpt-4o-mini", 2048)).toEqual({ max_tokens: 2048 });
    expect(getTokenLimitParam("gpt-4.1", 1024)).toEqual({ max_tokens: 1024 });
    expect(getTokenLimitParam("gpt-3.5-turbo", 512)).toEqual({ max_tokens: 512 });
  });
});

describe("inspectCompletion", () => {
  it("accepts non-empty content with finish_reason stop", () => {
    const result = inspectCompletion({
      choices: [{ message: { content: "===PROMPT===\nHello" }, finish_reason: "stop" }],
    });
    expect(result).toEqual({
      ok: true,
      reason: null,
      text: "===PROMPT===\nHello",
      finishReason: "stop",
    });
  });

  it("flags null content as empty", () => {
    const result = inspectCompletion({
      choices: [{ message: { content: null }, finish_reason: "stop" }],
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("empty");
  });

  it("flags blank content as empty", () => {
    const result = inspectCompletion({
      choices: [{ message: { content: "   " }, finish_reason: "stop" }],
    });
    expect(result.reason).toBe("empty");
  });

  it("flags finish_reason length even if some text is present", () => {
    const result = inspectCompletion({
      choices: [
        { message: { content: "===PROMPT===\nPartial" }, finish_reason: "length" },
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("length");
    expect(result.text).toBe("===PROMPT===\nPartial");
  });

  it("flags a missing choices array as no_choice", () => {
    expect(inspectCompletion({}).reason).toBe("no_choice");
  });
});

describe("nextRetryCap", () => {
  it("doubles, honoring a floor of 8192 and a ceiling of 32768", () => {
    expect(nextRetryCap(2048)).toBe(8192);
    expect(nextRetryCap(4096)).toBe(8192);
    expect(nextRetryCap(8192)).toBe(16384);
    expect(nextRetryCap(16384)).toBe(32768);
    expect(nextRetryCap(32768)).toBe(32768);
  });
});

describe("completeChatWithRetry", () => {
  it("returns text on the first successful completion", async () => {
    const request = vi.fn().mockResolvedValue({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
    });
    const result = await completeChatWithRetry({
      apiKey: "sk-test",
      model: "gpt-6.1-terra",
      maxTokens: 2048,
      messages: [],
      request,
    });
    expect(result.text).toBe("ok");
    expect(result.attempts).toBe(1);
    expect(result.cap).toBe(2048);
    const body = JSON.parse(request.mock.calls[0][1].body);
    expect(body.model).toBe("gpt-6.1-terra");
    expect(body.max_completion_tokens).toBe(2048);
    expect(body.reasoning_effort).toBe("low");
    expect(body.max_tokens).toBeUndefined();
  });

  it("retries once with a raised cap on finish_reason length, then succeeds", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce({
        choices: [{ message: { content: "partial" }, finish_reason: "length" }],
      })
      .mockResolvedValueOnce({
        choices: [{ message: { content: "complete" }, finish_reason: "stop" }],
      });
    const result = await completeChatWithRetry({
      apiKey: "sk-test",
      model: "gpt-6.1-terra",
      maxTokens: 2048,
      messages: [],
      request,
    });
    expect(result.text).toBe("complete");
    expect(result.attempts).toBe(2);
    expect(result.cap).toBe(8192);
    expect(JSON.parse(request.mock.calls[0][1].body).max_completion_tokens).toBe(2048);
    expect(JSON.parse(request.mock.calls[1][1].body).max_completion_tokens).toBe(8192);
  });

  it("retries once on empty content and then throws a clear error", async () => {
    const request = vi.fn().mockResolvedValue({
      choices: [{ message: { content: null }, finish_reason: "stop" }],
    });
    await expect(
      completeChatWithRetry({
        apiKey: "sk-test",
        model: "gpt-6-luna",
        maxTokens: 4096,
        messages: [],
        request,
      }),
    ).rejects.toThrow(USER_ERROR_EMPTY);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("throws a clear length error when the raised-cap retry is also truncated", async () => {
    const request = vi.fn().mockResolvedValue({
      choices: [{ message: { content: "still short" }, finish_reason: "length" }],
    });
    await expect(
      completeChatWithRetry({
        apiKey: "sk-test",
        model: "gpt-6.1-terra",
        maxTokens: 8192,
        messages: [],
        request,
      }),
    ).rejects.toThrow(USER_ERROR_LENGTH);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("does not retry a missing choices array", async () => {
    const request = vi.fn().mockResolvedValue({});
    await expect(
      completeChatWithRetry({
        apiKey: "sk-test",
        model: "gpt-6.1-terra",
        maxTokens: 2048,
        messages: [],
        request,
      }),
    ).rejects.toThrow(USER_ERROR_NO_CHOICE);
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe("fetchWithRetry", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("returns data on successful response", async () => {
    const mockData = { result: "ok" };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve(mockData),
      }),
    );

    const result = await fetchWithRetry("https://example.com/api", {});
    expect(result).toEqual(mockData);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("retries on failure and eventually succeeds", async () => {
    const mockData = { result: "ok" };
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("Network error"))
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve(mockData),
      });

    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchWithRetry(
      "https://example.com/api",
      {},
      2,
    );
    expect(result).toEqual(mockData);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("throws after exhausting retries", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("Persistent failure")),
    );

    await expect(
      fetchWithRetry("https://example.com/api", {}, 1),
    ).rejects.toThrow("Persistent failure");
  });

  it("throws on HTTP error with error message from body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: () =>
          Promise.resolve({ error: { message: "Rate limited" } }),
      }),
    );

    await expect(
      fetchWithRetry("https://example.com/api", {}, 1),
    ).rejects.toThrow("Rate limited");
  });

  it("handles non-JSON error response gracefully", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        json: () => Promise.reject(new Error("Not JSON")),
      }),
    );

    await expect(
      fetchWithRetry("https://example.com/api", {}, 1),
    ).rejects.toThrow("HTTP Error 500");
  });

  it("does not retry deterministic 400 errors", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: () =>
        Promise.resolve({ error: { message: "Unsupported parameter" } }),
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      fetchWithRetry("https://example.com/api", {}, 5),
    ).rejects.toThrow("Unsupported parameter");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries retryable 429 errors then succeeds", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        json: () => Promise.resolve({ error: { message: "Rate limited" } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ result: "ok" }),
      });
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchWithRetry("https://example.com/api", {}, 2);
    expect(result).toEqual({ result: "ok" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("isRetryableHttpStatus", () => {
  it("retries 408, 429, and 5xx only", () => {
    expect(isRetryableHttpStatus(400)).toBe(false);
    expect(isRetryableHttpStatus(401)).toBe(false);
    expect(isRetryableHttpStatus(404)).toBe(false);
    expect(isRetryableHttpStatus(408)).toBe(true);
    expect(isRetryableHttpStatus(429)).toBe(true);
    expect(isRetryableHttpStatus(500)).toBe(true);
  });
});
