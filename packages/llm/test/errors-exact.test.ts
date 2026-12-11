// Exact classification of the errors of a provider: which status, which words, which header. A wrong class changes what the program does (retry, compact, stop, ask for a key).
import { describe, expect, it } from "vitest";
import { classifyHttpError, classifyStreamError, isRetryable, StalledStreamError, transportError } from "../src/chat/errors.ts";

const kind = (status: number, body = "", headers: Record<string, string> = {}) => classifyHttpError(status, body, new Headers(headers)).kind;

describe("an answer that says the context is too long", () => {
  it("is an overflow on 400, 413 and 422, and only there (another status is what its status says)", () => {
    for (const status of [400, 413, 422]) expect(kind(status, "This model's maximum context length is 8192 tokens"), String(status)).toBe("context_overflow");
    expect(kind(401, "maximum context length")).toBe("auth");
    expect(kind(429, "maximum context length")).toBe("rate_limit");
    expect(kind(500, "maximum context length")).toBe("overloaded");
    expect(kind(404, "maximum context length")).toBe("invalid_request");
  });
  it("a 413 is an overflow also without the words", () => {
    expect(kind(413, "payload too large")).toBe("context_overflow");
  });
  it("the words that mean it", () => {
    for (const body of [
      "context window exceeded",
      "prompt is too long: 300000",
      "too many tokens",
      "input is too long for this model",
      "please reduce the length of the messages",
      "exceeds the model limit",
    ])
      expect(kind(400, body), body).toBe("context_overflow");
    expect(kind(400, "the argument is wrong")).toBe("invalid_request");
  });
});

describe("the other statuses", () => {
  it("401 and 403 are auth, 402 is quota, 429 is quota when the words say so and a rate limit otherwise", () => {
    expect([kind(401), kind(403), kind(402)]).toEqual(["auth", "auth", "quota"]);
    expect(kind(429, "You exceeded your current quota")).toBe("quota");
    expect(kind(429, "slow down")).toBe("rate_limit");
  });
  it("408, 409, 529 and every 5xx are overloaded (retried); 4xx otherwise is an invalid request", () => {
    for (const status of [408, 409, 529, 500, 502, 503, 599]) expect(kind(status), String(status)).toBe("overloaded");
    expect(kind(400)).toBe("invalid_request");
    expect(kind(404)).toBe("invalid_request");
  });
  it("a quota word on another error status is a quota error; below 400 nothing is said of a quota", () => {
    expect(kind(400, "insufficient balance")).toBe("quota");
    expect(kind(404, "your balance is too low")).toBe("quota");
    expect(kind(399, "insufficient balance")).toBe("invalid_request");
  });
});

describe("how long to wait", () => {
  const wait = (headers: Record<string, string>) => classifyHttpError(429, "slow down", new Headers(headers)).retryAfterMs;
  it("retry-after-ms in milliseconds wins over retry-after", () => {
    expect(wait({ "retry-after-ms": "1500", "retry-after": "9" })).toBe(1500);
  });
  it("a retry-after-ms that is not a number is ignored, and retry-after in seconds is used", () => {
    expect(wait({ "retry-after-ms": "soon", "retry-after": "3" })).toBe(3000);
  });
  it("a date in retry-after is the time until then; a date in the past is zero; a word is nothing", () => {
    const later = new Date(Date.now() + 60_000).toUTCString();
    const ms = wait({ "retry-after": later });
    expect(ms).toBeGreaterThan(50_000);
    expect(ms).toBeLessThanOrEqual(60_000);
    expect(wait({ "retry-after": new Date(Date.now() - 60_000).toUTCString() })).toBe(0);
    expect(wait({ "retry-after": "whenever" })).toBeUndefined();
    expect(wait({})).toBeUndefined();
  });
});

describe("an error in a stream that already started", () => {
  const streamKind = (error: Parameters<typeof classifyStreamError>[0]) => classifyStreamError(error).kind;
  it("takes the status from the code, the status or the number in brackets, when it is 400 to 599", () => {
    expect(streamKind({ message: "x", code: 401 })).toBe("auth");
    expect(streamKind({ message: "x", status: 429 })).toBe("rate_limit");
    expect(streamKind({ message: "[503] engine busy" })).toBe("overloaded");
    expect(streamKind({ message: "x", code: 400 })).toBe("invalid_request");
    expect(streamKind({ message: "x", code: 599 })).toBe("overloaded");
  });
  it("a code outside 400 to 599 is not a status (200, 399, 600, 12, a word)", () => {
    for (const code of [200, 399, 600, 12, "oops"]) expect(streamKind({ message: "plain", code }), String(code)).toBe("other");
  });
  it("a bracketed number outside 400 to 599 is not a status either", () => {
    expect(streamKind({ message: "[399] odd" })).toBe("other");
    expect(streamKind({ message: "[600] odd" })).toBe("other");
  });
  it("without a status, a type that names a server failure is overloaded, anything else is other", () => {
    expect(streamKind({ message: "x", type: "server_error" })).toBe("overloaded");
    expect(streamKind({ message: "x", type: "invalid_request_error" })).toBe("other");
  });
});

describe("a failed connection", () => {
  const withCode = (code: unknown, where: "error" | "cause") => {
    const inner = Object.assign(new Error("inner"), { code });
    return where === "cause" ? new Error("fetch failed", { cause: inner }) : inner;
  };
  it("shows the code of the error, or of its cause (where fetch puts it), when it is a known transport code", () => {
    expect(transportError(withCode("ECONNRESET", "error"), "response_headers", "x").transport).toEqual({ phase: "response_headers", code: "ECONNRESET" });
    expect(transportError(withCode("ETIMEDOUT", "cause"), "response_stream", "x").transport).toEqual({ phase: "response_stream", code: "ETIMEDOUT" });
  });
  it("shows no code when it is not a known one, not a text, or not there, and never anything else of the cause (no address)", () => {
    expect(transportError(withCode("ENOENT", "cause"), "response_headers", "x").transport).toEqual({ phase: "response_headers" });
    expect(transportError(withCode(7, "error"), "response_headers", "x").transport).toEqual({ phase: "response_headers" });
    expect(transportError(new Error("plain"), "response_headers", "x").transport).toEqual({ phase: "response_headers" });
    expect(transportError("not an error", "response_headers", "the fallback").message).toBe("the fallback");
  });
  it("is retried, except for a certificate that is wrong (it would be wrong again)", () => {
    expect(isRetryable(transportError(withCode("ECONNRESET", "error"), "response_headers", "x"))).toBe(true);
    expect(isRetryable(transportError(new Error("plain"), "response_headers", "x"))).toBe(true);
    for (const code of ["CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT", "ERR_TLS_CERT_ALTNAME_INVALID"]) {
      expect(isRetryable(transportError(withCode(code, "cause"), "response_headers", "x")), code).toBe(false);
    }
  });
  it("what is retried by its kind: a rate limit and an overload, not an auth error, a quota or an invalid request", () => {
    expect([429, 503, 401, 402, 400].map((status) => isRetryable(classifyHttpError(status, "", new Headers())))).toEqual([true, true, false, false, false]);
  });
  it("a stalled stream says how long and counts as a timeout of the connection that is retried", () => {
    const stalled = new StalledStreamError(45);
    expect(stalled.message).toBe("the stream stalled: no data for 45 seconds");
    expect(stalled.transport).toEqual({ phase: "response_stream", code: "ETIMEDOUT" });
    expect(isRetryable(stalled)).toBe(true);
  });
});
