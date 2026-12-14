import {
  CURRENT_PLUGIN_CONTRACT_VERSION,
  pluginError,
  pluginSuccess,
  type DesktopCodePlugin,
  type DesktopCodePluginAction,
  type DesktopPluginActionRiskLevel,
  type DesktopPluginCodeActionContext,
  type DesktopPluginCodeActionHandlerResult,
  type DesktopPluginFieldDefinition,
} from "@bitsentry/plugin-sdk";
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  fetchJson,
  formatRedactedHttpError,
  parseAllowedBaseUrls,
  parseJsonSafely,
  parseRetryAfterMs,
  validateBaseUrl,
  type FetchJsonResult,
} from "@bitsentry/plugin-sdk/http";
import {
  isPlainRecord,
  readOptionalRecord,
  readOptionalString,
  requireString,
} from "@bitsentry/plugin-sdk/parsers";

const DEFAULT_API_BASE = "https://app.getoutline.com/api";
const MAX_TITLE_LENGTH = 100;
const MAX_TEXT_LENGTH = 1_536_000;
const MAX_SEARCH_QUERY_LENGTH = 500;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_CODE_CHARS = 80;
const MAX_ERROR_MESSAGE_CHARS = 240;
const MAX_READ_RETRIES = 2;
const BASE_BACKOFF_MS = 250;
const MAX_BACKOFF_MS = 5_000;

const VALID_EDIT_MODES = new Set(["replace", "append", "prepend"]);
const AMBIGUOUS_WRITE_HTTP_STATUSES = new Set([502, 503, 504]);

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

type SafeOutlineError = {
  code?: string;
  message?: string;
  status?: number;
};

function formatNormalizedUrl(url: URL): string {
  if (url.pathname === "/") {
    return url.origin;
  }
  return `${url.origin}${url.pathname}`;
}

function normalizeApiBase(value: unknown): string {
  const raw = requireString(value, "apiBase");
  const parsed = validateBaseUrl(raw, { preservePath: true });
  return formatNormalizedUrl(parsed);
}

function readAllowedApiBases(): string[] {
  const rawItems = [
    process.env.OUTLINE_ALLOWED_BASE_URLS ?? "",
    process.env.OUTLINE_ALLOWED_API_BASES ?? "",
  ]
    .join(",")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (rawItems.length === 0) {
    return [];
  }
  const validated = rawItems.map((entry) =>
    formatNormalizedUrl(validateBaseUrl(entry, { preservePath: true })),
  );
  return parseAllowedBaseUrls(validated.join(","));
}

function authorizedBase(value: unknown): string {
  const base = normalizeApiBase(value ?? DEFAULT_API_BASE);
  if (base === DEFAULT_API_BASE) {
    return base;
  }
  const allowed = readAllowedApiBases();
  if (!allowed.includes(base)) {
    throw new Error(
      "Self-hosted Outline requires its exact HTTPS API URL in OUTLINE_ALLOWED_BASE_URLS (or OUTLINE_ALLOWED_API_BASES) on the host",
    );
  }
  return formatNormalizedUrl(
    validateBaseUrl(base, { allowedOrigins: allowed, preservePath: true }),
  );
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

function requireNonBlankString(value: unknown, name: string): string {
  if (typeof value !== "string" || readOptionalString(value) === undefined) {
    throw new Error(`${name} must be a non-empty string`);
  }
  return value;
}

function safeInteger(
  value: unknown,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined) {
    return fallback;
  }
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new Error(
      `${name} must be an integer between ${String(min)} and ${String(max)}`,
    );
  }
  return value;
}

function createParameters(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const title = requireNonBlankString(input.title, "title");
  const text = requireNonBlankString(input.text, "text");
  if (title.length > MAX_TITLE_LENGTH || text.length > MAX_TEXT_LENGTH) {
    throw new Error(
      "Outline limits titles to 100 characters and document text to 1536000 characters",
    );
  }
  if (input.publish !== undefined && typeof input.publish !== "boolean") {
    throw new Error("publish must be a boolean");
  }
  const body: Record<string, unknown> = {
    title,
    text,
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

function deleteParameters(
  input: Record<string, unknown>,
): Record<string, unknown> {
  if (input.confirmDelete !== true) {
    throw new Error("confirmDelete must be true to delete a document");
  }
  return { id: requireString(input.id, "id"), permanent: false };
}

function parseEditMode(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || !VALID_EDIT_MODES.has(value)) {
    throw new Error("editMode must be replace, append, or prepend");
  }
  return value;
}

function updateParameters(
  input: Record<string, unknown>,
): Record<string, unknown> {
  const body: Record<string, unknown> = { id: requireString(input.id, "id") };
  if (input.title !== undefined) {
    const title = requireNonBlankString(input.title, "title");
    if (title.length > MAX_TITLE_LENGTH) {
      throw new Error("title exceeds 100 characters");
    }
    body.title = title;
  }
  const editMode = parseEditMode(input.editMode);
  if (input.text !== undefined) {
    if (typeof input.text !== "string" || input.text.length > MAX_TEXT_LENGTH) {
      throw new Error("text must be Markdown up to 1536000 characters");
    }
    body.text = input.text;
    body.editMode = editMode ?? "replace";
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
    body.lastRevision = safeInteger(
      input.lastRevision,
      "lastRevision",
      0,
      0,
      Number.MAX_SAFE_INTEGER,
    );
  }
  return body;
}

function listOrSearchParameters(
  input: Record<string, unknown>,
  method: string,
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    limit: safeInteger(input.limit, "limit", 25, 1, 100),
    offset: safeInteger(input.offset, "offset", 0, 0, Number.MAX_SAFE_INTEGER),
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

function buildParameters(
  context: DesktopPluginCodeActionContext,
  method: string,
): Record<string, unknown> {
  const { input } = context;
  switch (method) {
    case "documents.info":
      return { id: requireString(input.id, "id") };
    case "documents.delete":
      return deleteParameters(input);
    case "documents.update":
      return updateParameters(input);
    case "documents.create":
      return createParameters(input);
    default:
      return listOrSearchParameters(input, method);
  }
}

function redactErrorField(
  value: unknown,
  maxChars: number,
  token: string,
): string | undefined {
  const raw = readOptionalString(value);
  if (raw === undefined) {
    return undefined;
  }
  const formatted = formatRedactedHttpError(0, raw, {
    maxBodyChars: maxChars,
    secrets: [token],
  });
  const prefix = "HTTP 0: ";
  if (!formatted.startsWith(prefix)) {
    return undefined;
  }
  return formatted.slice(prefix.length);
}

function readValidErrorStatus(value: unknown): number | undefined {
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 400 &&
    value <= 599
  ) {
    return value;
  }
  return undefined;
}

function extractSafeOutlineError(
  payload: Record<string, unknown>,
  token: string,
): SafeOutlineError {
  const code = redactErrorField(
    payload.error ?? payload.code,
    MAX_ERROR_CODE_CHARS,
    token,
  );
  const message = redactErrorField(
    payload.message,
    MAX_ERROR_MESSAGE_CHARS,
    token,
  );
  const status = readValidErrorStatus(payload.status);
  return { code, message, status };
}

function resolveApiErrorStatus(error: SafeOutlineError): number {
  if (error.status !== undefined) {
    return error.status;
  }
  if (error.code !== undefined) {
    const mapped = ERROR_CODE_STATUS.get(error.code.toLowerCase());
    if (mapped !== undefined) {
      return mapped;
    }
  }
  return 502;
}

function buildErrorSummary(
  method: string,
  httpStatus: number | undefined,
  error: SafeOutlineError,
): string {
  const details: string[] = [];
  if (httpStatus !== undefined) {
    details.push(`HTTP ${String(httpStatus)}`);
  }
  if (error.code !== undefined) {
    details.push(error.code);
  }
  const detailSuffix = details.length > 0 ? ` (${details.join(", ")})` : "";
  if (error.message !== undefined) {
    return `Outline ${method} failed${detailSuffix}: ${error.message}`;
  }
  if (detailSuffix.length > 0) {
    return `Outline ${method} failed${detailSuffix}`;
  }
  return `Outline ${method} reported an API error`;
}

function buildErrorData(
  error: SafeOutlineError,
  status: number,
  headers?: Headers,
): Record<string, unknown> | undefined {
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
  if (Object.keys(data).length === 0) {
    return undefined;
  }
  return data;
}

function writeReconciliationNote(
  riskLevel: DesktopPluginActionRiskLevel,
): string {
  if (riskLevel === "write") {
    return " Verify document state before retrying.";
  }
  return "";
}

function parseErrorBody(
  bodyText: string | undefined,
  method: string,
  token: string,
): SafeOutlineError {
  if (bodyText === undefined) {
    return {};
  }
  const parsed = parseJsonSafely(bodyText, `Outline ${method}`);
  if (!parsed.ok) {
    return {};
  }
  const record = readOptionalRecord(parsed.value);
  if (record === undefined) {
    return {};
  }
  return extractSafeOutlineError(record, token);
}

function handleFetchFailure(
  result: Extract<FetchJsonResult, { ok: false }>,
  method: string,
  riskLevel: DesktopPluginActionRiskLevel,
  token: string,
): DesktopPluginCodeActionHandlerResult {
  if (result.status >= 400) {
    const error = parseErrorBody(result.bodyText, method, token);
    const baseSummary = buildErrorSummary(method, result.status, error);
    let summary = baseSummary;
    if (
      riskLevel === "write" &&
      AMBIGUOUS_WRITE_HTTP_STATUSES.has(result.status)
    ) {
      summary = `${baseSummary}.${writeReconciliationNote(riskLevel)}`;
    }
    const data = buildErrorData(error, result.status, result.headers);
    return pluginError(result.status, summary, data);
  }
  const safeError =
    redactErrorField(result.error, MAX_ERROR_MESSAGE_CHARS, token) ??
    "Request failed.";
  if (result.status >= 200 && result.status < 300) {
    return pluginError(
      502,
      `${safeError}${writeReconciliationNote(riskLevel)}`,
    );
  }
  if (result.timedOut === true) {
    return pluginError(
      504,
      `Outline ${method} timed out.${writeReconciliationNote(riskLevel)}`,
    );
  }
  return pluginError(
    502,
    `Outline ${method} failed: ${safeError}${writeReconciliationNote(riskLevel)}`,
  );
}

function handleDeletePayload(
  payload: Record<string, unknown>,
  documentId: unknown,
  status: number,
): DesktopPluginCodeActionHandlerResult {
  if (payload.success === true) {
    return pluginSuccess(
      "Outline document moved to trash",
      { id: documentId, deleted: true },
      status,
    );
  }
  return pluginSuccess(
    "Outline documents.delete completed with warning: response did not confirm deletion; verify document state before retrying",
    {
      id: documentId,
      deleted: false,
      unconfirmed: true,
      warning:
        "Outline returned HTTP 2xx without success: true; verify document state before retrying.",
    },
    status,
  );
}

function handleSuccessPayload(
  result: Extract<FetchJsonResult, { ok: true }>,
  method: string,
  riskLevel: DesktopPluginActionRiskLevel,
  body: Record<string, unknown>,
  token: string,
): DesktopPluginCodeActionHandlerResult {
  const payload = readOptionalRecord(result.data);
  if (payload === undefined) {
    return pluginError(
      502,
      `Outline ${method} returned an invalid JSON response.${writeReconciliationNote(riskLevel)}`,
    );
  }
  if (payload.ok === false || payload.success === false) {
    const error = extractSafeOutlineError(payload, token);
    const status = resolveApiErrorStatus(error);
    const summary = buildErrorSummary(method, undefined, error);
    const data = buildErrorData(error, status, result.headers);
    return pluginError(status, summary, data);
  }
  if (method === "documents.delete") {
    return handleDeletePayload(payload, body.id, result.status);
  }
  const missingData =
    !("data" in payload) || (riskLevel === "write" && payload.data === null);
  if (missingData) {
    if (riskLevel === "write") {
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

function checkOperationPreflight(
  context: DesktopPluginCodeActionContext,
  method: string,
): DesktopPluginCodeActionHandlerResult | undefined {
  if (context.operation?.signal?.aborted === true) {
    return pluginError(
      502,
      `Outline ${method} failed: HTTP request was cancelled.`,
    );
  }
  const deadlineAt = context.operation?.deadlineAt;
  if (
    deadlineAt !== undefined &&
    (!Number.isFinite(deadlineAt) || deadlineAt <= Date.now())
  ) {
    return pluginError(504, `Outline ${method} operation deadline exceeded`);
  }
  return undefined;
}

async function request(
  context: DesktopPluginCodeActionContext,
  method: string,
  riskLevel: DesktopPluginActionRiskLevel,
): Promise<DesktopPluginCodeActionHandlerResult> {
  const base = authorizedBase(context.config?.endpoint ?? context.auth.apiBase);
  const token = requireAccessToken(context.auth.accessToken);
  const body = buildParameters(context, method);
  const preflightError = checkOperationPreflight(context, method);
  if (preflightError !== undefined) {
    return preflightError;
  }
  const isRead = riskLevel === "read";
  const result = await fetchJson(`${base}/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
    },
    jsonBody: body,
    operation: context.operation,
    timeoutMs: DEFAULT_HTTP_TIMEOUT_MS,
    maxBytes: MAX_RESPONSE_BYTES,
    idempotent: isRead,
    maxRetries: isRead ? MAX_READ_RETRIES : 0,
    baseBackoffMs: BASE_BACKOFF_MS,
    maxBackoffMs: MAX_BACKOFF_MS,
    secrets: [token],
    label: `Outline ${method}`,
  });
  if (!result.ok) {
    return handleFetchFailure(result, method, riskLevel, token);
  }
  return handleSuccessPayload(result, method, riskLevel, body, token);
}

function field(
  key: string,
  label: string,
  required = false,
): DesktopPluginFieldDefinition {
  return { key, label, type: "string", required };
}

const pagination: DesktopPluginFieldDefinition[] = [
  {
    key: "limit",
    label: "Page size (1-100)",
    type: "number",
    required: false,
    defaultValue: 25,
  },
  {
    key: "offset",
    label: "Offset",
    type: "number",
    required: false,
    defaultValue: 0,
  },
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
        {
          key: "endpoint",
          label: "Instance URL",
          type: "string",
          required: true,
        },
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
      { ...field("accessToken", "Outline API key", true), secret: true },
      {
        ...field("apiBase", "Outline API URL"),
        defaultValue: DEFAULT_API_BASE,
      },
    ],
  },
  actions: [
    action(
      "list_collections",
      "List Outline collections",
      "collections.list",
      pagination,
    ),
    action("list_documents", "List Outline documents", "documents.list", [
      field("collectionId", "Collection ID"),
      ...pagination,
    ]),
    action("search_documents", "Search Outline documents", "documents.search", [
      field("query", "Search query", true),
      field("collectionId", "Collection ID"),
      ...pagination,
    ]),
    action("get_document", "Read an Outline document", "documents.info", [
      field("id", "Document ID or URL identifier", true),
    ]),
    action(
      "create_document",
      "Create an Outline document",
      "documents.create",
      [
        field("collectionId", "Collection ID", true),
        field("title", "Title", true),
        field("text", "Markdown content", true),
        field("parentDocumentId", "Parent document ID"),
        {
          key: "publish",
          label: "Publish to the collection",
          type: "boolean",
          required: false,
          defaultValue: false,
        },
      ],
      "write",
    ),
    action(
      "update_document",
      "Update an Outline document",
      "documents.update",
      [
        field("id", "Document ID", true),
        field("title", "New title"),
        field("text", "Markdown content"),
        {
          ...field("editMode", "Text edit mode"),
          enumValues: ["replace", "append", "prepend"],
          defaultValue: "replace",
        },
        {
          key: "lastRevision",
          label: "Expected revision (prevents overwriting newer edits)",
          type: "number",
          required: false,
        },
        {
          key: "publish",
          label: "Publish draft",
          type: "boolean",
          required: false,
        },
      ],
      "write",
    ),
    action(
      "delete_document",
      "Move an Outline document to trash",
      "documents.delete",
      [
        field("id", "Document ID", true),
        {
          key: "confirmDelete",
          label: "Confirm deletion",
          type: "boolean",
          required: true,
        },
      ],
      "write",
    ),
  ],
};

export default plugin;
