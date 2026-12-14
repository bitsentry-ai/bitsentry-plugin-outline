import type {
  DesktopCodePlugin,
  DesktopCodePluginAction,
  DesktopPluginActionRiskLevel,
  DesktopPluginCodeActionContext,
  DesktopPluginCodeActionHandlerResult,
  DesktopPluginFieldDefinition,
} from "@bitsentry/plugin-sdk";
import {
  checkOperationDeadline,
  fetchJson,
  formatNormalizedBaseUrl,
  parseJsonSafely,
  parseRetryAfterMs,
  redactText,
  resolveAllowedBaseUrl,
  validateBaseUrl,
  type FetchJsonResult,
} from "@bitsentry/plugin-sdk/http";
import {
  isPlainRecord,
  readOptionalRecord,
  readOptionalString,
  requireSafeInt,
  requireString,
} from "@bitsentry/plugin-sdk/parsers";
import {
  CURRENT_PLUGIN_CONTRACT_VERSION,
  pluginError,
  pluginField,
  pluginSuccess,
} from "@bitsentry/plugin-sdk/runtime";

const DEFAULT_API_BASE = "https://app.getoutline.com/api";
const MAX_TITLE_LENGTH = 100;
const MAX_TEXT_LENGTH = 1_536_000;
const MAX_SEARCH_QUERY_LENGTH = 500;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const VALID_EDIT_MODES = new Set(["replace", "append", "prepend"]);
const AMBIGUOUS_WRITE_STATUSES = new Set([502, 503, 504]);
const WRITE_NOTE = " Verify document state before retrying.";

const ERROR_CODE_STATUS = new Map<string, number>([
  ["bad_request", 400],
  ["invalid_request", 400],
  ["validation_error", 400],
  ["authentication_required", 401],
  ["unauthorized", 401],
  ["payment_required", 402],
  ["authorization_error", 403],
  ["forbidden", 403],
  ["not_found", 404],
  ["conflict", 409],
  ["unprocessable_entity", 422],
  ["rate_limit_exceeded", 429],
  ["too_many_requests", 429],
  ["internal_error", 500],
  ["service_unavailable", 503],
]);

type SafeOutlineError = { code?: string; message?: string; status?: number };

function normalizeApiBase(value: unknown): string {
  return formatNormalizedBaseUrl(
    validateBaseUrl(requireString(value, "apiBase"), { preservePath: true }),
  );
}

function authorizedBase(value: unknown): string {
  let raw = DEFAULT_API_BASE;
  if (value !== undefined && value !== null) {
    raw = requireString(value, "apiBase");
  }
  return resolveAllowedBaseUrl(raw, {
    builtinOrigins: [DEFAULT_API_BASE],
    envVars: ["OUTLINE_ALLOWED_BASE_URLS", "OUTLINE_ALLOWED_API_BASES"],
    exactMatch: true,
    serviceName: "Outline",
    fieldName: "apiBase",
  });
}

function requireAccessToken(value: unknown): string {
  const token = requireString(value, "accessToken");
  if (/[\s\p{Cc}]/u.test(token)) {
    throw new Error(
      "accessToken must not contain whitespace or control characters",
    );
  }
  return token;
}

function requireNonBlank(value: unknown, name: string, maxLen: number): string {
  if (typeof value !== "string" || readOptionalString(value) === undefined) {
    throw new Error(`${name} must be a non-empty string`);
  }
  if (value.length > maxLen) {
    throw new Error(`${name} exceeds ${String(maxLen)} characters`);
  }
  return value;
}

function assertOptionalBoolean(value: unknown, name: string): void {
  if (value !== undefined && typeof value !== "boolean") {
    throw new Error(`${name} must be a boolean`);
  }
}

function createParameters(
  input: Record<string, unknown>,
): Record<string, unknown> {
  assertOptionalBoolean(input.publish, "publish");
  const body: Record<string, unknown> = {
    title: requireNonBlank(input.title, "title", MAX_TITLE_LENGTH),
    text: requireNonBlank(input.text, "text", MAX_TEXT_LENGTH),
    publish: input.publish ?? false,
    collectionId: requireString(input.collectionId, "collectionId"),
  };
  if (input.parentDocumentId !== undefined) {
    body.parentDocumentId = requireString(
      input.parentDocumentId,
      "parentDocumentId",
    );
  }
  return body;
}

function updateParameters(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const body: Record<string, unknown> = { id: requireString(input.id, "id") };
  if (input.title !== undefined) {
    body.title = requireNonBlank(input.title, "title", MAX_TITLE_LENGTH);
  }
  if (
    input.editMode !== undefined &&
    (typeof input.editMode !== "string" ||
      !VALID_EDIT_MODES.has(input.editMode))
  ) {
    throw new Error("editMode must be replace, append, or prepend");
  }
  if (input.text !== undefined) {
    if (typeof input.text !== "string" || input.text.length > MAX_TEXT_LENGTH) {
      throw new Error("text must be Markdown up to 1536000 characters");
    }
    body.text = input.text;
    body.editMode = input.editMode ?? "replace";
  }
  if (input.publish !== undefined) {
    if (typeof input.publish !== "boolean") {
      throw new Error("publish must be a boolean");
    }
    body.publish = input.publish;
  }
  if (Object.keys(body).length === 1) {
    throw new Error("Provide title, text, or publish to update");
  }
  if (input.lastRevision !== undefined) {
    body.lastRevision = requireSafeInt(input.lastRevision, "lastRevision", {
      min: 0,
    });
  }
  return body;
}

function buildParameters(
  input: Record<string, unknown>,
  method: string,
): Record<string, unknown> {
  if (method === "documents.info") {
    return { id: requireString(input.id, "id") };
  }
  if (method === "documents.delete") {
    if (input.confirmDelete !== true) {
      throw new Error("confirmDelete must be true to delete a document");
    }
    return { id: requireString(input.id, "id"), permanent: false };
  }
  if (method === "documents.update") {
    return updateParameters(input);
  }
  if (method === "documents.create") {
    return createParameters(input);
  }
  const body: Record<string, unknown> = {
    limit: requireSafeInt(input.limit, "limit", {
      fallback: 25,
      min: 1,
      max: 100,
    }),
    offset: requireSafeInt(input.offset, "offset", { fallback: 0, min: 0 }),
  };
  if (method === "documents.search") {
    const query = requireString(input.query, "query");
    if (query.length > MAX_SEARCH_QUERY_LENGTH) {
      throw new Error(
        `query must be at most ${String(MAX_SEARCH_QUERY_LENGTH)} characters`,
      );
    }
    body.query = query;
  }
  if (method !== "collections.list" && input.collectionId !== undefined) {
    body.collectionId = requireString(input.collectionId, "collectionId");
  }
  return body;
}

function redactField(
  value: unknown,
  maxChars: number,
  token: string,
): string | undefined {
  const raw = readOptionalString(value);
  if (raw === undefined) {
    return undefined;
  }
  const cleaned = redactText(raw, {
    secrets: [token],
    collapseWhitespace: true,
    maxChars,
  });
  return cleaned.length > 0 ? cleaned : undefined;
}

function extractOutlineError(
  payload: Record<string, unknown>,
  token: string,
): SafeOutlineError {
  const rawStatus = payload.status;
  let status: number | undefined;
  if (
    typeof rawStatus === "number" &&
    Number.isInteger(rawStatus) &&
    rawStatus >= 400 &&
    rawStatus <= 599
  ) {
    status = rawStatus;
  }
  return {
    code: redactField(payload.error ?? payload.code, 80, token),
    message: redactField(payload.message, 240, token),
    status,
  };
}

function formatOutlineApiError(
  method: string,
  httpStatus: number | undefined,
  error: SafeOutlineError,
  headers?: Headers,
  appendWriteNote = false,
): DesktopPluginCodeActionHandlerResult {
  let mappedStatus: number | undefined;
  if (error.code !== undefined) {
    mappedStatus = ERROR_CODE_STATUS.get(error.code.toLowerCase());
  }
  const status = httpStatus ?? error.status ?? mappedStatus ?? 502;
  const details: string[] = [];
  if (httpStatus !== undefined) {
    details.push(`HTTP ${String(httpStatus)}`);
  }
  if (error.code !== undefined) {
    details.push(error.code);
  }
  const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
  let summary = `Outline ${method} reported an API error`;
  if (error.message !== undefined) {
    summary = `Outline ${method} failed${suffix}: ${error.message}`;
  } else if (suffix.length > 0) {
    summary = `Outline ${method} failed${suffix}`;
  }
  if (appendWriteNote) {
    summary = `${summary}.${WRITE_NOTE}`;
  }
  const data: Record<string, unknown> = {};
  if (error.code !== undefined) {
    data.error = error.code;
  }
  if (error.message !== undefined) {
    data.message = error.message;
  }
  if (status === 429) {
    const retryAfter = headers?.get("retry-after") ?? null;
    data.retryAfter = retryAfter;
    const retryAfterMs = parseRetryAfterMs(retryAfter);
    if (retryAfterMs !== undefined) {
      data.retryAfterMs = retryAfterMs;
    }
  }
  return pluginError(
    status,
    summary,
    Object.keys(data).length > 0 ? data : undefined,
  );
}

function handleFetchFailure(
  result: Extract<FetchJsonResult, { ok: false }>,
  method: string,
  isWrite: boolean,
  token: string,
): DesktopPluginCodeActionHandlerResult {
  if (result.status >= 400) {
    let error: SafeOutlineError = {};
    if (result.bodyText !== undefined) {
      const parsed = parseJsonSafely(result.bodyText);
      const record = parsed.ok ? readOptionalRecord(parsed.value) : undefined;
      if (record !== undefined) {
        error = extractOutlineError(record, token);
      }
    }
    return formatOutlineApiError(
      method,
      result.status,
      error,
      result.headers,
      isWrite && AMBIGUOUS_WRITE_STATUSES.has(result.status),
    );
  }
  const note = isWrite ? WRITE_NOTE : "";
  const safeError = redactField(result.error, 240, token) ?? "Request failed.";
  if (result.status >= 200 && result.status < 300) {
    return pluginError(502, `${safeError}${note}`);
  }
  if (result.timedOut === true) {
    return pluginError(504, `Outline ${method} timed out.${note}`);
  }
  return pluginError(502, `Outline ${method} failed: ${safeError}${note}`);
}

function handleSuccessPayload(
  result: Extract<FetchJsonResult, { ok: true }>,
  method: string,
  isWrite: boolean,
  body: Record<string, unknown>,
  token: string,
): DesktopPluginCodeActionHandlerResult {
  const payload = readOptionalRecord(result.data);
  if (payload === undefined) {
    const note = isWrite ? WRITE_NOTE : "";
    return pluginError(
      502,
      `Outline ${method} returned an invalid JSON response.${note}`,
    );
  }
  if (payload.ok === false || payload.success === false) {
    return formatOutlineApiError(
      method,
      undefined,
      extractOutlineError(payload, token),
      result.headers,
    );
  }
  if (method === "documents.delete") {
    if (payload.success === true) {
      return pluginSuccess(
        "Outline document moved to trash",
        { id: body.id, deleted: true },
        result.status,
      );
    }
    return pluginSuccess(
      "Outline documents.delete completed with warning: response did not confirm deletion; verify document state before retrying",
      {
        id: body.id,
        deleted: false,
        unconfirmed: true,
        warning:
          "Outline returned HTTP 2xx without success: true; verify document state before retrying.",
      },
      result.status,
    );
  }
  if (!("data" in payload) || (isWrite && payload.data === null)) {
    if (isWrite) {
      return pluginSuccess(
        `Outline ${method} completed with warning: response omitted data; verify document state before retrying`,
        {
          data: null,
          pagination: payload.pagination ?? null,
          unconfirmed: true,
          warning:
            "Outline returned HTTP 2xx without document data; verify document state before retrying.",
        },
        result.status,
      );
    }
    return pluginError(502, `Outline ${method} response is missing data`);
  }
  return pluginSuccess(
    `Outline ${method} succeeded`,
    { data: payload.data, pagination: payload.pagination ?? null },
    result.status,
  );
}

async function request(
  context: DesktopPluginCodeActionContext,
  method: string,
  riskLevel: DesktopPluginActionRiskLevel,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const base = authorizedBase(context.config?.endpoint ?? context.auth.apiBase);
  const token = requireAccessToken(context.auth.accessToken);
  const body = buildParameters(context.input, method);
  const preflight = checkOperationDeadline(context.operation);
  if (preflight !== undefined) {
    const status = preflight.kind === "timeout" ? 504 : 502;
    return pluginError(
      status,
      `Outline ${method} failed: ${preflight.message}`,
    );
  }
  const isRead = riskLevel === "read";
  const result = await fetchJson(`${base}/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    jsonBody: body,
    operation: context.operation,
    maxBytes: MAX_RESPONSE_BYTES,
    idempotent: isRead,
    secrets: [token],
    label: `Outline ${method}`,
  });
  if (!result.ok) {
    return handleFetchFailure(result, method, !isRead, token);
  }
  return handleSuccessPayload(result, method, !isRead, body, token);
}

const paginationFields: DesktopPluginFieldDefinition[] = [
  pluginField("limit", "Page size (1-100)", {
    type: "number",
    defaultValue: 25,
  }),
  pluginField("offset", "Offset", { type: "number", defaultValue: 0 }),
];

function action(
  id: string,
  title: string,
  method: string,
  fields: DesktopPluginFieldDefinition[],
  riskLevel: DesktopPluginActionRiskLevel = "read",
): DesktopCodePluginAction {
  return {
    id,
    title,
    description: title,
    riskLevel,
    fields,
    execute: (context) => request(context, method, riskLevel),
  };
}

/** Outline desktop code plugin for knowledge search and Markdown document CRUD. */
export const plugin: DesktopCodePlugin = {
  metadata: {
    contractVersion: CURRENT_PLUGIN_CONTRACT_VERSION,
    persistence: {
      configVersion: 1,
      destinationField: "endpoint",
      configFields: [
        pluginField("endpoint", "Instance URL", { required: true }),
      ],
      resources: [
        { type: "document", stateVersion: 1, readActionId: "get_document" },
      ],
      eventChannels: [],
    },
  },
  persistence: {
    validateConfig(config) {
      return { ...config, endpoint: normalizeApiBase(config.endpoint) };
    },
    validateResourceState({ state }) {
      if (!isPlainRecord(state)) {
        throw new Error("Resource state must be a plain object");
      }
      return state;
    },
  },
  id: "outline",
  name: "Outline",
  version: "0.2.2",
  type: "data_source",
  description:
    "Search Outline knowledge and create, read, update, and delete Markdown documents.",
  auth: {
    fields: [
      pluginField("accessToken", "Outline API key", {
        required: true,
        secret: true,
      }),
      pluginField("apiBase", "Outline API URL", {
        defaultValue: DEFAULT_API_BASE,
      }),
    ],
  },
  actions: [
    action(
      "list_collections",
      "List Outline collections",
      "collections.list",
      paginationFields,
    ),
    action("list_documents", "List Outline documents", "documents.list", [
      pluginField("collectionId", "Collection ID"),
      ...paginationFields,
    ]),
    action("search_documents", "Search Outline documents", "documents.search", [
      pluginField("query", "Search query", { required: true }),
      pluginField("collectionId", "Collection ID"),
      ...paginationFields,
    ]),
    action("get_document", "Read an Outline document", "documents.info", [
      pluginField("id", "Document ID or URL identifier", { required: true }),
    ]),
    action(
      "create_document",
      "Create an Outline document",
      "documents.create",
      [
        pluginField("collectionId", "Collection ID", { required: true }),
        pluginField("title", "Title", { required: true }),
        pluginField("text", "Markdown content", { required: true }),
        pluginField("parentDocumentId", "Parent document ID"),
        pluginField("publish", "Publish to the collection", {
          type: "boolean",
          defaultValue: false,
        }),
      ],
      "write",
    ),
    action(
      "update_document",
      "Update an Outline document",
      "documents.update",
      [
        pluginField("id", "Document ID", { required: true }),
        pluginField("title", "New title"),
        pluginField("text", "Markdown content"),
        pluginField("editMode", "Text edit mode", {
          enumValues: ["replace", "append", "prepend"],
          defaultValue: "replace",
        }),
        pluginField(
          "lastRevision",
          "Expected revision (prevents overwriting newer edits)",
          { type: "number" },
        ),
        pluginField("publish", "Publish draft", { type: "boolean" }),
      ],
      "write",
    ),
    action(
      "delete_document",
      "Move an Outline document to trash",
      "documents.delete",
      [
        pluginField("id", "Document ID", { required: true }),
        pluginField("confirmDelete", "Confirm deletion", {
          type: "boolean",
          required: true,
        }),
      ],
      "write",
    ),
  ],
};

export default plugin;
