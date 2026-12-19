import { MCP_APP_MIME } from "./apps";
// A minimal MCP CLIENT for talking to a remote server over streamable HTTP.
// Stateless-friendly but also carries a session id + protocol-version header if
// the server is stateful. Auth is the caller's job — pass a bearer (or any)
// header. This is the half you need to CONSUME other MCP servers (e.g. exposing
// a member's own connected tools to your agent). Safety wrapping — namespacing,
// injection defense, approval gating — is the host's responsibility around it.

import { isRecord } from "./guards";
import {
  mcpErrorKind,
  mcpStatusKind,
  recordMcpFailure,
  recordMcpSuccess,
} from "./healthLog";
import type {
  McpElicitationRequest,
  McpElicitResult,
  McpToolAnnotations,
  McpToolResult,
} from "./types";
import type { McpAuthorizationProvider } from "./oauth";

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_PROTOCOL = "2025-11-25";

export class McpClientError extends Error {
  public readonly code: number | undefined;
  public readonly status: number | undefined;

  public constructor(
    message: string,
    options: { code?: number; status?: number } = {},
  ) {
    super(message);
    this.name = "McpClientError";
    this.code = options.code;
    this.status = options.status;
  }
}

export type McpClientOptions = {
  /** Advertise only when this host implements a sandboxed MCP Apps renderer. */
  apps?: boolean;
  /** Dynamic OAuth/DPoP provider. It may answer a 401 by completing discovery,
   *  incremental authorization, or refresh; the request is retried once. */
  authorization?: McpAuthorizationProvider;
  clientInfo?: { name: string; version: string };
  /** Answer a server's `elicitation/create` — a question for the USER, asked
   *  mid-tool-call. Supplying it declares the `elicitation` capability, so a
   *  server may then ask; omit it and servers are told you can't. Return
   *  `{action:"decline"}` (the user said no) or `{action:"cancel"}` (they
   *  dismissed it) — NEVER fabricate content on the user's behalf. */
  onElicit?: (
    request: McpElicitationRequest,
  ) => Promise<McpElicitResult> | McpElicitResult;
  /** Sent on every request (e.g. `{ authorization: "Bearer …" }`). */
  headers?: Record<string, string>;
  /** Reject responses whose body exceeds this many bytes (0 = no cap). */
  maxResponseBytes?: number;
  protocolVersion?: string;
  /** Inject a custom fetch (tests, proxies). Defaults to global fetch. */
  request?: typeof fetch;
  timeoutMs?: number;
  url: string;
};

export type McpRemoteTool = {
  _meta?: Record<string, unknown>;
  annotations?: McpToolAnnotations;
  coaz?: boolean;
  description?: string;
  inputSchema?: Record<string, unknown>;
  name: string;
  outputSchema?: Record<string, unknown>;
  taskSupport?: "forbidden" | "optional" | "required";
};

export type McpRemoteTask = {
  createdAt: string;
  lastUpdatedAt: string;
  pollInterval?: number;
  status: "working" | "input_required" | "completed" | "failed" | "cancelled";
  statusMessage?: string;
  taskId: string;
  ttl: number | null;
};

export type McpInitializeResult = {
  capabilities?: Record<string, unknown>;
  instructions?: string;
  protocolVersion: string;
  serverInfo?: { name?: string; title?: string; version?: string };
};

export type McpClient = {
  callTool: (name: string, args?: unknown) => Promise<McpToolResult>;
  callToolAsTask: (
    name: string,
    args?: unknown,
    options?: { ttl?: number },
  ) => Promise<McpRemoteTask>;
  cancelTask: (taskId: string) => Promise<McpRemoteTask>;
  getTask: (taskId: string) => Promise<McpRemoteTask>;
  getTaskResult: (taskId: string) => Promise<McpToolResult>;
  initialize: () => Promise<McpInitializeResult>;
  listTasks: () => Promise<McpRemoteTask[]>;
  listResources: () => Promise<unknown[]>;
  listTools: () => Promise<McpRemoteTool[]>;
  ping: () => Promise<void>;
  readResource: (uri: string) => Promise<unknown>;
};

/** Streamable-HTTP servers may answer a POST with a single JSON object OR an SSE
 *  stream carrying `data:` lines. Pull the JSON-RPC response out of either. */
const parseBody = async (response: Response, maxBytes: number) => {
  const text = await response.text();
  if (maxBytes > 0 && text.length > maxBytes) {
    throw new McpClientError("Response exceeded the size cap", {
      status: response.status,
    });
  }
  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream")) {
    return JSON.parse(text) as unknown;
  }
  // Take the last `data:` payload that parses as a JSON-RPC response.
  const messages = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim())
    .filter((chunk) => chunk.length > 0);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    try {
      const parsed: unknown = JSON.parse(messages[index] ?? "");
      if (isRecord(parsed) && ("result" in parsed || "error" in parsed)) {
        return parsed;
      }
    } catch {
      // keep scanning earlier frames
    }
  }
  throw new McpClientError("No JSON-RPC response in the event stream");
};

/** Read an SSE stream FRAME BY FRAME, answering the server's questions as they
 *  arrive and returning the JSON-RPC response when it lands.
 *
 *  This has to be incremental. Buffering the whole body first (the obvious
 *  implementation) DEADLOCKS the moment a server elicits: it won't send the
 *  tool result until we answer, and we'd never answer until the body ended. */
const consumeSseStream = async (
  response: Response,
  maxBytes: number,
  onRequest: (message: Record<string, unknown>) => Promise<void>,
) => {
  const reader = response.body?.getReader();
  if (!reader) throw new McpClientError("The event stream had no body");
  const decoder = new TextDecoder();
  let buffer = "";
  let seen = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    seen += value?.length ?? 0;
    if (maxBytes > 0 && seen > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new McpClientError("Response exceeded the size cap");
    }
    buffer += decoder.decode(value, { stream: true });
    const frames = buffer.split("\n\n");
    buffer = frames.pop() ?? "";
    for (const frame of frames) {
      const line = frame
        .split(/\r?\n/)
        .find((entry) => entry.startsWith("data:"));
      if (!line) continue;
      const parsed: unknown = JSON.parse(line.slice("data:".length).trim());
      if (!isRecord(parsed)) continue;
      // A message with a method is the SERVER asking US something.
      if (typeof parsed.method === "string") {
        await onRequest(parsed);
        continue;
      }
      if ("result" in parsed || "error" in parsed) {
        await reader.cancel().catch(() => undefined);

        return parsed;
      }
    }
  }

  throw new McpClientError("No JSON-RPC response in the event stream");
};

export const createMcpClient = (options: McpClientOptions): McpClient => {
  const doFetch = options.request ?? fetch;
  const host = URL.canParse(options.url)
    ? new URL(options.url).host
    : "invalid";
  /** The request itself failing is the remote server's (or the network's). */
  const send = async (init: RequestInit) => {
    try {
      return await doFetch(options.url, init);
    } catch (error) {
      recordMcpFailure("remote", host, "network");
      throw error;
    }
  };
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxResponseBytes ?? 0;
  let protocolVersion = options.protocolVersion ?? DEFAULT_PROTOCOL;
  let sessionId: string | null = null;
  let nextId = 1;

  const authorizationHeaders = (method: string) =>
    options.authorization?.headers({ method, url: options.url }) ?? {};

  /** Send a JSON-RPC RESPONSE back to the server (the answer to something it
   *  asked). Its own POST, per the transport — 202, no body. */
  const respond = async (id: unknown, result: unknown) => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "mcp-protocol-version": protocolVersion,
      ...options.headers,
      ...(await authorizationHeaders("POST")),
    };
    if (sessionId !== null) headers["mcp-session-id"] = sessionId;
    await doFetch(options.url, {
      body: JSON.stringify({ id, jsonrpc: "2.0", result }),
      headers,
      method: "POST",
    }).catch(() => undefined);
  };

  /** The server asked the user something mid-call. Hand it to the host and post
   *  the verdict back. A host with no handler declines — we never answer FOR
   *  the user. */
  const answerServer = async (message: Record<string, unknown>) => {
    if (message.method !== "elicitation/create") return;
    const params = isRecord(message.params) ? message.params : {};
    const request: McpElicitationRequest =
      params.mode === "url" &&
      typeof params.elicitationId === "string" &&
      typeof params.url === "string"
        ? {
            elicitationId: params.elicitationId,
            message: typeof params.message === "string" ? params.message : "",
            mode: "url",
            url: params.url,
          }
        : {
            message: typeof params.message === "string" ? params.message : "",
            mode: "form",
            requestedSchema: isRecord(params.requestedSchema)
              ? params.requestedSchema
              : {},
          };
    const result: McpElicitResult = options.onElicit
      ? await options.onElicit(request)
      : { action: "decline" };
    await respond(
      message.id,
      request.mode === "url" && result.action === "accept"
        ? { action: "accept" }
        : result,
    );
  };

  const readPayload = async (response: Response, isStream: boolean) => {
    try {
      return isStream
        ? await consumeSseStream(response, maxBytes, answerServer)
        : await parseBody(response, maxBytes);
    } catch (error) {
      // The host's own `onElicit` also runs in here; its errors aren't theirs.
      const kind = mcpErrorKind(error);
      if (kind === "network") recordMcpFailure("remote", host, kind);
      else if (error instanceof McpClientError || error instanceof SyntaxError)
        recordMcpFailure("remote", host, "malformed");
      throw error;
    }
  };

  const rpc = async (method: string, params?: unknown) => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    try {
      const headers: Record<string, string> = {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": protocolVersion,
        ...options.headers,
        ...(await authorizationHeaders("POST")),
      };
      if (sessionId !== null) headers["mcp-session-id"] = sessionId;
      const requestBody = JSON.stringify({
        id: nextId++,
        jsonrpc: "2.0",
        method,
        ...(params === undefined ? {} : { params }),
      });
      let response = await send({
        body: requestBody,
        headers,
        method: "POST",
        signal: controller.signal,
      });
      if (response.status === 401 && options.authorization?.onUnauthorized) {
        const retry = await options.authorization.onUnauthorized({
          method: "POST",
          response,
          url: options.url,
        });
        if (retry) {
          response = await send({
            body: requestBody,
            headers: { ...headers, ...(await authorizationHeaders("POST")) },
            method: "POST",
            signal: controller.signal,
          });
        }
      }
      if (response.status === 401) {
        recordMcpFailure("remote", host, mcpStatusKind(response.status));
        throw new McpClientError("The MCP server rejected the credentials", {
          status: 401,
        });
      }
      if (!response.ok) {
        // A 404 is an expired session and other 4xx are about this request;
        // neither says the server is unwell.
        const kind = mcpStatusKind(response.status);
        if (kind !== "rejected") recordMcpFailure("remote", host, kind);
        // Do not replay tools: callers must decide whether retrying is safe.
        // Clear only the rejected session, not a newer concurrent session.
        if (
          response.status === 404 &&
          sessionId === headers["mcp-session-id"]
        ) {
          sessionId = null;
        }
        const failure: unknown = await parseBody(response, maxBytes).catch(
          () => null,
        );
        const error =
          isRecord(failure) && isRecord(failure.error) ? failure.error : null;
        throw new McpClientError(
          typeof error?.message === "string"
            ? error.message
            : `MCP HTTP request failed (${response.status})`,
          {
            status: response.status,
            code: typeof error?.code === "number" ? error.code : undefined,
          },
        );
      }
      const captured = response.headers.get("mcp-session-id");
      if (captured) sessionId = captured;
      const isStream = (response.headers.get("content-type") ?? "").includes(
        "text/event-stream",
      );
      const payload = await readPayload(response, isStream);
      if (!isRecord(payload)) {
        recordMcpFailure("remote", host, "malformed");
        throw new McpClientError("Malformed JSON-RPC response");
      }
      recordMcpSuccess("remote", host);
      if (isRecord(payload.error)) {
        const message =
          typeof payload.error.message === "string"
            ? payload.error.message
            : "MCP error";
        const code =
          typeof payload.error.code === "number"
            ? payload.error.code
            : undefined;
        throw new McpClientError(message, { code });
      }

      return payload.result;
    } finally {
      clearTimeout(timer);
    }
  };

  // Notifications get a 202 with no body — fire and forget.
  const notify = async (method: string) => {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "mcp-protocol-version": protocolVersion,
      ...options.headers,
      ...(await authorizationHeaders("POST")),
    };
    if (sessionId !== null) headers["mcp-session-id"] = sessionId;
    await doFetch(options.url, {
      body: JSON.stringify({ jsonrpc: "2.0", method }),
      headers,
      method: "POST",
    }).catch(() => undefined);
  };

  const initialize = async () => {
    // Reinitialization after expiry/restart must not carry the old session ID.
    sessionId = null;
    const result = await rpc("initialize", {
      // Declaring `elicitation` is a promise that we can ASK THE USER. Only
      // make it when the host gave us a way to.
      capabilities: {
        ...(options.onElicit ? { elicitation: { form: {}, url: {} } } : {}),
        ...(options.apps
          ? {
              extensions: {
                "io.modelcontextprotocol/ui": { mimeTypes: [MCP_APP_MIME] },
              },
            }
          : {}),
      },
      clientInfo: options.clientInfo ?? {
        name: "@absolutejs/mcp",
        version: "0",
      },
      protocolVersion,
    });
    if (isRecord(result) && typeof result.protocolVersion === "string") {
      protocolVersion = result.protocolVersion;
    }
    await notify("notifications/initialized");

    return (isRecord(result) ? result : {}) as McpInitializeResult;
  };

  // Paginated servers return nextCursor; follow it so callers always get the
  // complete list. Page cap guards against a server that loops its cursors.
  const MAX_LIST_PAGES = 40;

  const listTools = async () => {
    const collected: McpRemoteTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const result = await rpc(
        "tools/list",
        cursor === undefined ? undefined : { cursor },
      );
      const tools =
        isRecord(result) && Array.isArray(result.tools) ? result.tools : [];
      collected.push(
        ...tools.filter(isRecord).map(
          (tool): McpRemoteTool => ({
            _meta: isRecord(tool._meta) ? tool._meta : undefined,
            annotations: isRecord(tool.annotations)
              ? (tool.annotations as McpToolAnnotations)
              : undefined,
            coaz: typeof tool.coaz === "boolean" ? tool.coaz : undefined,
            description:
              typeof tool.description === "string"
                ? tool.description
                : undefined,
            inputSchema: isRecord(tool.inputSchema)
              ? tool.inputSchema
              : undefined,
            name: typeof tool.name === "string" ? tool.name : "",
            outputSchema: isRecord(tool.outputSchema)
              ? tool.outputSchema
              : undefined,
            taskSupport:
              isRecord(tool.execution) &&
              (tool.execution.taskSupport === "forbidden" ||
                tool.execution.taskSupport === "optional" ||
                tool.execution.taskSupport === "required")
                ? tool.execution.taskSupport
                : undefined,
          }),
        ),
      );
      const next =
        isRecord(result) && typeof result.nextCursor === "string"
          ? result.nextCursor
          : undefined;
      if (next === undefined) break;
      cursor = next;
    }

    return collected;
  };

  const callTool = async (name: string, args?: unknown) => {
    const result = await rpc("tools/call", { arguments: args ?? {}, name });
    if (isRecord(result) && Array.isArray(result.content)) {
      return result as McpToolResult;
    }

    return { content: [], isError: false };
  };

  const taskFrom = (value: unknown): McpRemoteTask => {
    if (!isRecord(value) || typeof value.taskId !== "string") {
      throw new McpClientError("Malformed MCP task response");
    }
    return value as McpRemoteTask;
  };

  const callToolAsTask = async (
    name: string,
    args?: unknown,
    options: { ttl?: number } = {},
  ) => {
    const result = await rpc("tools/call", {
      arguments: args ?? {},
      name,
      task: options.ttl === undefined ? {} : { ttl: options.ttl },
    });
    return taskFrom(isRecord(result) ? result.task : undefined);
  };

  const getTask = async (taskId: string) =>
    taskFrom(await rpc("tasks/get", { taskId }));

  const cancelTask = async (taskId: string) =>
    taskFrom(await rpc("tasks/cancel", { taskId }));

  const getTaskResult = async (taskId: string) => {
    const result = await rpc("tasks/result", { taskId });
    if (!isRecord(result) || !Array.isArray(result.content)) {
      throw new McpClientError("Malformed MCP task result");
    }
    return result as McpToolResult;
  };

  const listTasks = async () => {
    const collected: McpRemoteTask[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const result = await rpc(
        "tasks/list",
        cursor === undefined ? undefined : { cursor },
      );
      if (isRecord(result) && Array.isArray(result.tasks)) {
        collected.push(...result.tasks.map(taskFrom));
      }
      const next =
        isRecord(result) && typeof result.nextCursor === "string"
          ? result.nextCursor
          : undefined;
      if (next === undefined) break;
      cursor = next;
    }
    return collected;
  };

  const listResources = async () => {
    const collected: unknown[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const result = await rpc(
        "resources/list",
        cursor === undefined ? undefined : { cursor },
      );
      if (isRecord(result) && Array.isArray(result.resources)) {
        collected.push(...result.resources);
      }
      const next =
        isRecord(result) && typeof result.nextCursor === "string"
          ? result.nextCursor
          : undefined;
      if (next === undefined) break;
      cursor = next;
    }

    return collected;
  };

  const readResource = async (uri: string) => rpc("resources/read", { uri });

  const ping = async () => {
    await rpc("ping");
  };

  return {
    callTool,
    callToolAsTask,
    cancelTask,
    getTask,
    getTaskResult,
    initialize,
    listResources,
    listTasks,
    listTools,
    ping,
    readResource,
  };
};
