import {
  assertPluginManifestSafety,
  desktopCodePluginSchema,
  toPluginDescriptor,
  type DesktopCodePluginAction,
  type DesktopPluginCodeActionHandlerResult,
} from "@bitsentry/plugin-sdk";
import { isPlainRecord } from "@bitsentry/plugin-sdk/parsers";
import {
  createJsonResponse,
  createStubFetch,
  createTestActionContext,
  createTextResponse,
  type StubFetch,
  type StubFetchStep,
} from "@bitsentry/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { plugin } from "./plugin.js";

const TOKEN = "ol_api_secret_token_value_123456";
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const OUTLINE_OK_BODY = { ok: true, data: { id: "doc-1", title: "Runbook" } };

let originalFetch: typeof fetch;
let originalAllowedBaseUrls: string | undefined;
let originalAllowedApiBases: string | undefined;

function installFetch(steps: readonly StubFetchStep[]): StubFetch {
  const stub = createStubFetch(steps);
  globalThis.fetch = stub;
  return stub;
}

function getAction(actionId: string): DesktopCodePluginAction {
  const found = plugin.actions.find((candidate) => candidate.id === actionId);
  if (found === undefined) {
    throw new Error(`Missing action ${actionId}`);
  }
  return found;
}

function executeAction(
  actionId: string,
  input: Record<string, unknown>,
  options?: {
    accessToken?: string;
    apiBase?: string;
    config?: Record<string, unknown>;
    operation?: {
      signal?: AbortSignal;
      deadlineAt?: number;
      executionId?: string;
    };
  },
): Promise<DesktopPluginCodeActionHandlerResult> {
  const auth: Record<string, unknown> = {
    accessToken: options?.accessToken ?? TOKEN,
  };
  if (options?.apiBase !== undefined) {
    auth.apiBase = options.apiBase;
  }
  const action = getAction(actionId);
  return Promise.resolve(
    action.execute(
      createTestActionContext({
        pluginId: plugin.id,
        actionId,
        auth,
        input,
        config: options?.config,
        operation: options?.operation,
      }),
    ),
  );
}

function parseRequestBody(stub: StubFetch, index = 0): Record<string, unknown> {
  const raw = stub.calls[index]?.body;
  if (typeof raw !== "string") {
    throw new Error("Expected JSON string request body");
  }
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainRecord(parsed)) {
    throw new Error("Expected JSON object request body");
  }
  return parsed;
}

function restoreEnvVar(name: string, value: string | undefined): void {
  if (value === undefined) {
    Reflect.deleteProperty(process.env, name);
    return;
  }
  process.env[name] = value;
}

beforeEach(() => {
  originalFetch = globalThis.fetch;
  originalAllowedBaseUrls = process.env.OUTLINE_ALLOWED_BASE_URLS;
  originalAllowedApiBases = process.env.OUTLINE_ALLOWED_API_BASES;
  Reflect.deleteProperty(process.env, "OUTLINE_ALLOWED_BASE_URLS");
  Reflect.deleteProperty(process.env, "OUTLINE_ALLOWED_API_BASES");
});

afterEach(() => {
  vi.useRealTimers();
  globalThis.fetch = originalFetch;
  restoreEnvVar("OUTLINE_ALLOWED_BASE_URLS", originalAllowedBaseUrls);
  restoreEnvVar("OUTLINE_ALLOWED_API_BASES", originalAllowedApiBases);
});

describe("Outline plugin contract and persistence", () => {
  it("satisfies SDK schema and manifest safety checks", () => {
    const parsed = desktopCodePluginSchema.parse(plugin);
    const descriptor = toPluginDescriptor(parsed);
    expect(() => {
      assertPluginManifestSafety(descriptor);
    }).not.toThrow();
    expect(descriptor.metadata?.contractVersion).toBe(2);
  });

  it("validates and normalizes persisted config and resource state", () => {
    const persistence = plugin.persistence;
    expect(persistence).toBeDefined();
    expect(
      persistence?.validateConfig({
        endpoint: "https://wiki.example.com/api/",
      }),
    ).toEqual({ endpoint: "https://wiki.example.com/api" });
    expect(() =>
      persistence?.validateConfig({ endpoint: "http://wiki.example.com/api" }),
    ).toThrow(/https:/);
    expect(
      persistence?.validateResourceState({
        resourceType: "document",
        version: 1,
        state: { id: "doc-1" },
      }),
    ).toEqual({ id: "doc-1" });
    expect(() =>
      persistence?.validateResourceState({
        resourceType: "document",
        version: 1,
        state: ["not-an-object"],
      }),
    ).toThrow(/plain object/);
  });
});

describe("Outline destination allowlist and HTTPS enforcement", () => {
  it("supports OUTLINE_ALLOWED_BASE_URLS and normalizes trailing slashes", async () => {
    process.env.OUTLINE_ALLOWED_BASE_URLS =
      "https://first.example.com/api, https://wiki.example.com/api/";
    const stub = installFetch([{ json: OUTLINE_OK_BODY }]);

    const result = await executeAction(
      "get_document",
      { id: "doc-1" },
      { apiBase: "https://wiki.example.com/api/" },
    );

    expect(result.ok).toBe(true);
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]?.url).toBe(
      "https://wiki.example.com/api/documents.info",
    );
    expect(stub.calls[0]?.redirect).toBe("error");
    expect(stub.calls[0]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("remains backwards-compatible with OUTLINE_ALLOWED_API_BASES", async () => {
    process.env.OUTLINE_ALLOWED_API_BASES = "https://legacy.example.com/api";
    const stub = installFetch([{ json: OUTLINE_OK_BODY }]);

    const result = await executeAction(
      "get_document",
      { id: "doc-1" },
      { apiBase: "https://legacy.example.com/api" },
    );

    expect(result.ok).toBe(true);
    expect(stub.calls[0]?.url).toBe(
      "https://legacy.example.com/api/documents.info",
    );
  });

  it("prefers config.endpoint over auth.apiBase", async () => {
    process.env.OUTLINE_ALLOWED_BASE_URLS = "https://config.example.com/api";
    const stub = installFetch([{ json: OUTLINE_OK_BODY }]);

    const result = await executeAction(
      "get_document",
      { id: "doc-1" },
      {
        apiBase: "https://ignored.example.com/api",
        config: { endpoint: "https://config.example.com/api/" },
      },
    );

    expect(result.ok).toBe(true);
    expect(stub.calls[0]?.url).toBe(
      "https://config.example.com/api/documents.info",
    );
  });

  it("reads hosted Outline default without any allowlist even if allowlist is malformed", async () => {
    process.env.OUTLINE_ALLOWED_BASE_URLS = "not-a-url";
    const stub = installFetch([{ json: OUTLINE_OK_BODY }]);

    const result = await executeAction("get_document", { id: "doc-1" });

    expect(result.ok).toBe(true);
    expect(stub.calls).toHaveLength(1);
    expect(stub.calls[0]?.url).toBe(
      "https://app.getoutline.com/api/documents.info",
    );
  });

  it("refuses blank or non-string apiBase instead of falling back to hosted Outline", async () => {
    const stub = installFetch([{ json: OUTLINE_OK_BODY }]);
    const action = getAction("get_document");

    for (const badApiBase of ["", "   ", 5, {}] as const) {
      await expect(
        Promise.resolve(
          action.execute(
            createTestActionContext({
              pluginId: plugin.id,
              actionId: "get_document",
              auth: { accessToken: TOKEN, apiBase: badApiBase },
              input: { id: "doc-1" },
            }),
          ),
        ),
      ).rejects.toThrow("apiBase is required.");
    }
    expect(stub.calls).toHaveLength(0);
  });

  it("refuses unlisted self-hosted URLs and never leaks the token", async () => {
    process.env.OUTLINE_ALLOWED_BASE_URLS = "https://wiki.example.com/api";
    const stub = installFetch([{ json: OUTLINE_OK_BODY }]);

    const error = await executeAction(
      "get_document",
      { id: "doc-1" },
      { apiBase: "https://other.example.com/api" },
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toMatch(/OUTLINE_ALLOWED_BASE_URLS/);
    expect(String(error)).toMatch(/OUTLINE_ALLOWED_API_BASES/);
    expect(String(error)).not.toContain(TOKEN);
    expect(stub.calls).toHaveLength(0);
  });

  it("refuses self-hosted URLs when allowlists are unset or blank", async () => {
    const stub = installFetch([{ json: OUTLINE_OK_BODY }]);

    await expect(
      executeAction(
        "get_document",
        { id: "doc-1" },
        { apiBase: "https://wiki.example.com/api" },
      ),
    ).rejects.toThrow(/OUTLINE_ALLOWED_BASE_URLS/);

    process.env.OUTLINE_ALLOWED_BASE_URLS = " , ";
    process.env.OUTLINE_ALLOWED_API_BASES = " , ";
    await expect(
      executeAction(
        "get_document",
        { id: "doc-1" },
        { apiBase: "https://wiki.example.com/api" },
      ),
    ).rejects.toThrow(/OUTLINE_ALLOWED_BASE_URLS/);
    expect(stub.calls).toHaveLength(0);
  });

  it("refuses another path or subpath on a listed host", async () => {
    process.env.OUTLINE_ALLOWED_BASE_URLS = "https://wiki.example.com/api";
    const stub = installFetch([{ json: OUTLINE_OK_BODY }]);

    await expect(
      executeAction(
        "get_document",
        { id: "doc-1" },
        { apiBase: "https://wiki.example.com/other" },
      ),
    ).rejects.toThrow(/OUTLINE_ALLOWED_BASE_URLS/);
    await expect(
      executeAction(
        "get_document",
        { id: "doc-1" },
        { apiBase: "https://wiki.example.com/api/extra" },
      ),
    ).rejects.toThrow(/OUTLINE_ALLOWED_BASE_URLS/);
    expect(stub.calls).toHaveLength(0);
  });

  it.each([
    ["plain http", "http://wiki.example.com/api"],
    ["embedded credentials", "https://user:pass@wiki.example.com/api"],
    ["query string", "https://wiki.example.com/api?debug=1"],
    ["fragment", "https://wiki.example.com/api#top"],
  ])("refuses %s in apiBase without calling fetch", async (_label, apiBase) => {
    process.env.OUTLINE_ALLOWED_BASE_URLS = "https://wiki.example.com/api";
    const stub = installFetch([{ json: OUTLINE_OK_BODY }]);

    const error = await executeAction(
      "get_document",
      { id: "doc-1" },
      { apiBase },
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(String(error)).not.toContain(TOKEN);
    expect(stub.calls).toHaveLength(0);
  });

  it("refuses non-HTTPS allowlist entries", async () => {
    process.env.OUTLINE_ALLOWED_API_BASES = "http://wiki.example.com/api";
    const stub = installFetch([{ json: OUTLINE_OK_BODY }]);

    await expect(
      executeAction(
        "get_document",
        { id: "doc-1" },
        { apiBase: "https://wiki.example.com/api" },
      ),
    ).rejects.toThrow(/https:/);
    expect(stub.calls).toHaveLength(0);
  });

  it("refuses access tokens containing embedded newlines or control characters without leaking the token", async () => {
    const badToken = "ol_api_secret_part1\npart2_secret";
    const stub = installFetch([{ json: OUTLINE_OK_BODY }]);

    const error = await executeAction(
      "get_document",
      { id: "doc-1" },
      { accessToken: badToken },
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toMatch(/whitespace or control characters/);
    expect(String(error)).not.toContain("secret_part1");
    expect(String(error)).not.toContain("part2_secret");
    expect(stub.calls).toHaveLength(0);
  });

  it("returns an error when the server attempts an HTTP redirect", async () => {
    const stub = installFetch([
      { status: 302, headers: { location: "https://evil.example.com/api" } },
    ]);

    const result = await executeAction("get_document", { id: "doc-1" });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(502);
    expect(result.summary).toMatch(/redirects are not allowed/i);
    expect(stub.calls).toHaveLength(1);
  });
});

describe("Outline read and mutation parameters", () => {
  it("builds list_collections, list_documents, and search_documents payloads", async () => {
    const stub = installFetch([
      { json: { ok: true, data: [], pagination: { offset: 0, limit: 25 } } },
      { json: { ok: true, data: [], pagination: { offset: 10, limit: 50 } } },
      { json: { ok: true, data: [], pagination: { offset: 0, limit: 25 } } },
    ]);

    await executeAction("list_collections", {});
    await executeAction("list_documents", {
      collectionId: " col-1 ",
      limit: 50,
      offset: 10,
    });
    await executeAction("search_documents", {
      query: "  database failover  ",
      collectionId: " col-2 ",
    });

    expect(parseRequestBody(stub, 0)).toEqual({ limit: 25, offset: 0 });
    expect(parseRequestBody(stub, 1)).toEqual({
      limit: 50,
      offset: 10,
      collectionId: "col-1",
    });
    expect(parseRequestBody(stub, 2)).toEqual({
      limit: 25,
      offset: 0,
      query: "database failover",
      collectionId: "col-2",
    });
  });

  it("sends update_document with lastRevision, editMode, empty text clearing, and title-only updates", async () => {
    const stub = installFetch([
      { json: { ok: true, data: { id: "doc-1", revision: 5 } } },
      { json: { ok: true, data: { id: "doc-1", revision: 6 } } },
      { json: { ok: true, data: { id: "doc-1", revision: 7 } } },
    ]);

    const appendResult = await executeAction("update_document", {
      id: " doc-1 ",
      text: "Updated body",
      editMode: "append",
      lastRevision: 4,
    });
    const clearResult = await executeAction("update_document", {
      id: "doc-1",
      text: "",
    });
    const titleResult = await executeAction("update_document", {
      id: "doc-1",
      title: "Renamed",
      editMode: "replace",
    });

    expect(appendResult.ok).toBe(true);
    expect(clearResult.ok).toBe(true);
    expect(titleResult.ok).toBe(true);
    expect(parseRequestBody(stub, 0)).toEqual({
      id: "doc-1",
      text: "Updated body",
      editMode: "append",
      lastRevision: 4,
    });
    expect(parseRequestBody(stub, 1)).toEqual({
      id: "doc-1",
      text: "",
      editMode: "replace",
    });
    expect(parseRequestBody(stub, 2)).toEqual({
      id: "doc-1",
      title: "Renamed",
    });
  });

  it("rejects invalid lastRevision or invalid editMode even when text is omitted", async () => {
    const stub = installFetch([{ json: OUTLINE_OK_BODY }]);

    await expect(
      executeAction("update_document", {
        id: "doc-1",
        title: "New title",
        lastRevision: -1,
      }),
    ).rejects.toThrow(/lastRevision/);
    await expect(
      executeAction("update_document", {
        id: "doc-1",
        title: "New title",
        editMode: "overwrite",
      }),
    ).rejects.toThrow(/editMode/);
    await expect(
      executeAction("update_document", { id: "doc-1", lastRevision: 2 }),
    ).rejects.toThrow(/Provide title, text, or publish/);
    expect(stub.calls).toHaveLength(0);
  });

  it("requires confirmDelete: true and always sends permanent: false on delete_document", async () => {
    const stub = installFetch([{ json: { ok: true, success: true } }]);

    await expect(
      executeAction("delete_document", { id: "doc-1", confirmDelete: false }),
    ).rejects.toThrow(/confirmDelete must be true/);
    expect(stub.calls).toHaveLength(0);

    const result = await executeAction("delete_document", {
      id: " doc-1 ",
      confirmDelete: true,
    });

    expect(result.ok).toBe(true);
    expect(result.summary).toBe("Outline document moved to trash");
    expect(result.data).toEqual({ id: "doc-1", deleted: true });
    expect(parseRequestBody(stub)).toEqual({ id: "doc-1", permanent: false });
  });

  it("defaults create_document to unpublished draft and enforces title and search query limits", async () => {
    const stub = installFetch([{ json: OUTLINE_OK_BODY }]);

    const result = await executeAction("create_document", {
      collectionId: " col-1 ",
      title: "Incident notes",
      text: "  indented markdown",
    });

    expect(result.ok).toBe(true);
    expect(parseRequestBody(stub)).toEqual({
      collectionId: "col-1",
      title: "Incident notes",
      text: "  indented markdown",
      publish: false,
    });

    await expect(
      executeAction("create_document", {
        collectionId: "col-1",
        title: "t".repeat(101),
        text: "Body",
      }),
    ).rejects.toThrow(/100 characters/);
    await expect(
      executeAction("search_documents", { query: "q".repeat(501) }),
    ).rejects.toThrow(/query must be at most 500 characters/);
    expect(stub.calls).toHaveLength(1);
  });
});

describe("Outline 429 Retry-After backoff vs write non-retry", () => {
  it("retries read actions after Retry-After backoff on 429", async () => {
    vi.useFakeTimers();
    const stub = installFetch([
      {
        status: 429,
        headers: { "retry-after": "1" },
        json: {
          ok: false,
          error: "rate_limit_exceeded",
          message: "Too many requests",
        },
      },
      { json: OUTLINE_OK_BODY },
    ]);

    const pending = executeAction("get_document", { id: "doc-1" });
    await vi.advanceTimersByTimeAsync(999);
    expect(stub.calls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;

    expect(result.ok).toBe(true);
    expect(stub.calls).toHaveLength(2);
  });

  it("does not retry reads when Retry-After exceeds max backoff and returns retryAfter metadata", async () => {
    const stub = installFetch([
      {
        status: 429,
        headers: { "retry-after": "30" },
        json: {
          ok: false,
          error: "rate_limit_exceeded",
          message: "Try again later",
        },
      },
      { json: OUTLINE_OK_BODY },
    ]);

    const result = await executeAction("get_document", { id: "doc-1" });

    expect(stub.calls).toHaveLength(1);
    expect(result.ok).toBe(false);
    expect(result.status).toBe(429);
    expect(result.data).toEqual({
      error: "rate_limit_exceeded",
      message: "Try again later",
      retryAfter: "30",
      retryAfterMs: 30_000,
    });
  });

  it("retries transient 503 on read actions", async () => {
    vi.useFakeTimers();
    const stub = installFetch([
      { status: 503, text: "Service Unavailable" },
      { json: OUTLINE_OK_BODY },
    ]);

    const pending = executeAction("get_document", { id: "doc-1" });
    await vi.advanceTimersByTimeAsync(500);
    const result = await pending;

    expect(result.ok).toBe(true);
    expect(stub.calls).toHaveLength(2);
  });

  it("never retries write actions on 429, 503, or network errors", async () => {
    const stub429 = installFetch([
      {
        status: 429,
        headers: { "retry-after": "2" },
        json: {
          ok: false,
          error: "rate_limit_exceeded",
          message: "Rate limit exceeded",
        },
      },
      { json: OUTLINE_OK_BODY },
    ]);

    const result429 = await executeAction("create_document", {
      collectionId: "col-1",
      title: "Postmortem",
      text: "# Summary",
    });

    expect(stub429.calls).toHaveLength(1);
    expect(result429.ok).toBe(false);
    expect(result429.status).toBe(429);
    expect(result429.summary).toContain("rate_limit_exceeded");
    expect(result429.summary).toContain("Rate limit exceeded");
    expect(result429.data).toEqual({
      error: "rate_limit_exceeded",
      message: "Rate limit exceeded",
      retryAfter: "2",
      retryAfterMs: 2000,
    });

    const stub503 = installFetch([
      { status: 503, text: "upstream down" },
      { json: OUTLINE_OK_BODY },
    ]);
    const result503 = await executeAction("create_document", {
      collectionId: "col-1",
      title: "Postmortem",
      text: "# Summary",
    });
    expect(stub503.calls).toHaveLength(1);
    expect(result503.ok).toBe(false);
    expect(result503.status).toBe(503);
    expect(result503.summary).toMatch(/Verify document state before retrying/);

    const stubNetwork = installFetch([
      { error: new TypeError("fetch failed (ECONNRESET)") },
      { json: OUTLINE_OK_BODY },
    ]);
    const resultNetwork = await executeAction("create_document", {
      collectionId: "col-1",
      title: "Postmortem",
      text: "# Summary",
    });
    expect(stubNetwork.calls).toHaveLength(1);
    expect(resultNetwork.ok).toBe(false);
    expect(resultNetwork.status).toBe(502);
    expect(resultNetwork.summary).toMatch(
      /Verify document state before retrying/,
    );
  });
});

describe("Outline error message preservation, redaction, and response guards", () => {
  it("preserves allowlisted Outline error code/message and redacts secrets on HTTP errors", async () => {
    installFetch([
      {
        status: 400,
        json: {
          ok: false,
          error: "validation_error",
          message: `Invalid request using ${TOKEN}`,
          document: { text: "confidential internal runbook" },
          stack: "secret stack trace",
        },
      },
    ]);

    const result = await executeAction("get_document", { id: "doc-1" });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    expect(result.summary).toBe(
      "Outline documents.info failed (HTTP 400, validation_error): Invalid request using [REDACTED]",
    );
    expect(result.summary).not.toContain(TOKEN);
    expect(result.summary).not.toContain("confidential");
    expect(result.data).toEqual({
      error: "validation_error",
      message: "Invalid request using [REDACTED]",
    });
  });

  it("preserves status and allowlisted error details on 200 API error envelopes and guards prototype keys", async () => {
    installFetch([
      {
        status: 200,
        json: {
          ok: false,
          status: 409,
          error: "conflict",
          message: `Revision mismatch for Bearer ${TOKEN}`,
          data: { body: "sensitive text" },
        },
      },
      {
        status: 200,
        json: {
          ok: false,
          error: "not_found",
          message: "Document not found",
        },
      },
      {
        status: 200,
        json: {
          ok: false,
          error: "constructor",
          message: "Unexpected failure",
        },
      },
    ]);

    const conflictResult = await executeAction("update_document", {
      id: "doc-1",
      title: "Updated",
      lastRevision: 3,
    });
    expect(conflictResult.ok).toBe(false);
    expect(conflictResult.status).toBe(409);
    expect(conflictResult.summary).toBe(
      "Outline documents.update failed (conflict): Revision mismatch for Bearer [REDACTED]",
    );
    expect(conflictResult.data).toEqual({
      error: "conflict",
      message: "Revision mismatch for Bearer [REDACTED]",
    });

    const mappedResult = await executeAction("get_document", { id: "doc-1" });
    expect(mappedResult.ok).toBe(false);
    expect(mappedResult.status).toBe(404);
    expect(mappedResult.data).toEqual({
      error: "not_found",
      message: "Document not found",
    });

    const protoResult = await executeAction("get_document", { id: "doc-1" });
    expect(protoResult.ok).toBe(false);
    expect(protoResult.status).toBe(502);
  });

  it("does not echo raw non-JSON error bodies", async () => {
    installFetch([
      createTextResponse(`<html>Upstream error ${TOKEN}</html>`, 400, {
        "content-type": "text/html",
      }),
    ]);

    const result = await executeAction("get_document", { id: "doc-1" });

    expect(result.ok).toBe(false);
    expect(result.status).toBe(400);
    expect(result.summary).toBe("Outline documents.info failed (HTTP 400)");
    expect(result.data).toBeUndefined();
  });

  it("reports post-write missing data or success shape mismatches as completed-with-warning", async () => {
    installFetch([
      createJsonResponse({ ok: true }, 200),
      createJsonResponse({ ok: true }, 200),
    ]);

    const createResult = await executeAction("create_document", {
      collectionId: "col-1",
      title: "Draft",
      text: "Body",
    });
    expect(createResult.ok).toBe(true);
    expect(createResult.status).toBe(200);
    expect(createResult.summary).toMatch(/completed with warning/i);
    expect(createResult.data).toMatchObject({
      data: null,
      unconfirmed: true,
    });

    const deleteResult = await executeAction("delete_document", {
      id: "doc-1",
      confirmDelete: true,
    });
    expect(deleteResult.ok).toBe(true);
    expect(deleteResult.status).toBe(200);
    expect(deleteResult.summary).toMatch(/completed with warning/i);
    expect(deleteResult.data).toMatchObject({
      id: "doc-1",
      deleted: false,
      unconfirmed: true,
    });
  });

  it("guards malformed and non-object JSON on HTTP 200 without throwing", async () => {
    installFetch([
      createTextResponse("{not-valid-json", 200),
      createJsonResponse(["not-a-record"], 200),
    ]);

    const malformedResult = await executeAction("get_document", {
      id: "doc-1",
    });
    expect(malformedResult.ok).toBe(false);
    expect(malformedResult.status).toBe(502);
    expect(malformedResult.summary).toMatch(/invalid JSON/i);

    const arrayResult = await executeAction("get_document", { id: "doc-1" });
    expect(arrayResult.ok).toBe(false);
    expect(arrayResult.status).toBe(502);
    expect(arrayResult.summary).toMatch(/invalid JSON/i);
  });

  it("caps response body size cleanly and warns to reconcile on oversized write responses", async () => {
    const oversizedPayload = JSON.stringify({
      ok: true,
      data: { text: "a".repeat(MAX_RESPONSE_BYTES + 1024) },
    });
    installFetch([
      createTextResponse(oversizedPayload, 200),
      createTextResponse(oversizedPayload, 200),
    ]);

    const readResult = await executeAction("get_document", { id: "doc-1" });
    expect(readResult.ok).toBe(false);
    expect(readResult.status).toBe(502);
    expect(readResult.summary).toMatch(/maximum allowed size/i);

    const writeResult = await executeAction("create_document", {
      collectionId: "col-1",
      title: "Large draft",
      text: "Body",
    });
    expect(writeResult.ok).toBe(false);
    expect(writeResult.status).toBe(502);
    expect(writeResult.summary).toMatch(/maximum allowed size/i);
    expect(writeResult.summary).toMatch(
      /Verify document state before retrying/,
    );
  });

  it("handles pre-expired deadlines, pre-aborted signals, mid-flight cancellation, and write timeouts", async () => {
    const preflightStub = installFetch([{ json: OUTLINE_OK_BODY }]);

    const expiredResult = await executeAction(
      "get_document",
      { id: "doc-1" },
      { operation: { deadlineAt: Date.now() - 100 } },
    );
    expect(expiredResult.ok).toBe(false);
    expect(expiredResult.status).toBe(504);
    expect(expiredResult.summary).toMatch(/deadline exceeded/i);

    const abortedController = new AbortController();
    abortedController.abort();
    const abortedResult = await executeAction(
      "get_document",
      { id: "doc-1" },
      { operation: { signal: abortedController.signal } },
    );
    expect(abortedResult.ok).toBe(false);
    expect(abortedResult.status).toBe(502);
    expect(abortedResult.summary).toMatch(/cancelled/i);
    expect(preflightStub.calls).toHaveLength(0);

    vi.useFakeTimers();
    installFetch([{ json: OUTLINE_OK_BODY, delayMs: 5_000 }]);
    const timeoutPending = executeAction(
      "create_document",
      { collectionId: "col-1", title: "Slow", text: "Body" },
      { operation: { deadlineAt: Date.now() + 100 } },
    );
    await vi.advanceTimersByTimeAsync(150);
    const timeoutResult = await timeoutPending;
    expect(timeoutResult.ok).toBe(false);
    expect(timeoutResult.status).toBe(504);
    expect(timeoutResult.summary).toMatch(/timed out/i);
    expect(timeoutResult.summary).toMatch(
      /Verify document state before retrying/,
    );

    const cancelController = new AbortController();
    installFetch([{ json: OUTLINE_OK_BODY, delayMs: 5_000 }]);
    const cancelPending = executeAction(
      "create_document",
      { collectionId: "col-1", title: "Cancelled", text: "Body" },
      { operation: { signal: cancelController.signal } },
    );
    cancelController.abort();
    const cancelResult = await cancelPending;
    expect(cancelResult.ok).toBe(false);
    expect(cancelResult.status).toBe(502);
    expect(cancelResult.summary).toMatch(/cancelled/i);
    expect(cancelResult.summary).toMatch(
      /Verify document state before retrying/,
    );
  });
});
