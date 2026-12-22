import { toolFingerprint } from "./toolBinding";
import type { ToolApproval, ToolLedger } from "@absolutejs/reliability";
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
  authorizeTool?: (request: {
    url: string;
    name: string;
    args: unknown;
    task?: { ttl?: number };
    signal?: AbortSignal;
  }) => Promise<
    | { execution: "read-only" }
    | {
        execution: "side-effect";
        approval: ToolApproval;
        ledger: ToolLedger<McpToolResult | McpRemoteTask>;
      }
  >;

  /** Advertise only when this host implements a sandboxed MCP Apps renderer. */
  apps?: boolean;
  /** Dynamic OAuth/DPoP provider. It may answer a 401 by completing discovery,
   *  incremental authorization, or refresh. Only discovery and polling may retry. */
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
  callTool: (
    name: string,
    args?: unknown,
    signal?: AbortSignal,
  ) => Promise<McpToolResult>;
  callToolAsTask: (
    name: string,
    args?: unknown,
    options?: { ttl?: number; signal?: AbortSignal },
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

async function readReply(
  response: Response,
  max: number,
  signal: AbortSignal,
  onRequest?: (message: Record<string, unknown>) => Promise<void>,
) {
  const reader = response.body?.getReader();
  if (!reader) throw new McpClientError("Missing response body");
  const stop = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", stop, { once: true });
  let buffer = "",
    seen = 0,
    records = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        buffer += decoder.decode();
        if (onRequest) throw new McpClientError("Incomplete MCP stream");
        return JSON.parse(buffer) as unknown;
      }
      seen += value.byteLength;
      if (seen > max)
        throw new McpClientError("Response exceeded the size cap");
      buffer += decoder.decode(value, { stream: true });
      if (!onRequest) continue;
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        if (++records > 65536) throw new McpClientError("Too many MCP records");
        const lines = frame
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart());
        if (!lines.length) continue;
        const msg = JSON.parse(lines.join("\n"));
        if (!isRecord(msg) || msg.jsonrpc !== "2.0")
          throw new McpClientError("Malformed MCP frame");
        if (typeof msg.method === "string") {
          signal.throwIfAborted();
          await onRequest(msg);
          continue;
        }
        return msg;
      }
    }
  } catch (error) {
    if (error instanceof McpClientError || signal.aborted) throw error;
    throw new McpClientError("Invalid MCP response");
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
    reader.releaseLock();
  }
}
function toolResult(value: unknown) {
  if (
    !isRecord(value) ||
    !Array.isArray(value.content) ||
    (value.isError !== undefined && typeof value.isError !== "boolean") ||
    value.content.some(
      (x) =>
        !isRecord(x) ||
        typeof x.type !== "string" ||
        (x.type === "text" && typeof x.text !== "string"),
    )
  )
    throw new McpClientError("Malformed MCP tool result");
  return value as McpToolResult;
}
export const createMcpClient = (options: McpClientOptions): McpClient => {
  const url = options.url;
  const transport = options.request ?? fetch;
  const doFetch = (url: string, init: RequestInit) =>
    transport(url, { ...init, redirect: "error" });
  const host = URL.canParse(url) ? new URL(url).host : "invalid";
  /** The request itself failing is the remote server's (or the network's). */
  const send = async (init: RequestInit) => {
    try {
      return await doFetch(url, init);
    } catch (error) {
      recordMcpFailure("remote", host, "network");
      if (error instanceof McpClientError) throw error;
      throw new McpClientError("MCP request failed");
    }
  };
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxResponseBytes ?? 8388608;
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > 67108864 ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 2147483647
  )
    throw new McpClientError("Invalid MCP client limits");
  let protocolVersion = options.protocolVersion ?? DEFAULT_PROTOCOL;
  let sessionId: string | null = null;
  let nextId = 1;

  const authorizationHeaders = (method: string) =>
    options.authorization?.headers({ method, url: url }) ?? {};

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
    await doFetch(url, {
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

  const readPayload = async (
    response: Response,
    isStream: boolean,
    signal: AbortSignal,
  ) => {
    try {
      return await readReply(
        response,
        maxBytes,
        signal,
        isStream ? answerServer : undefined,
      );
    } catch (error) {
      // The host's own `onElicit` also runs in here; its errors aren't theirs.
      const kind = mcpErrorKind(error);
      if (kind === "network") recordMcpFailure("remote", host, kind);
      else if (error instanceof McpClientError || error instanceof SyntaxError)
        recordMcpFailure("remote", host, "malformed");
      if (error instanceof McpClientError) throw error;
      throw new McpClientError("MCP request failed");
    }
  };

  const rpc = async (
    method: string,
    params?: unknown,
    external?: AbortSignal,
  ) => {
    const controller = new AbortController();
    const signal = external
      ? AbortSignal.any([external, controller.signal])
      : controller.signal;
    signal.throwIfAborted();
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
      signal.throwIfAborted();
      const id = nextId++;
      const requestBody = JSON.stringify({
        id,
        jsonrpc: "2.0",
        method,
        ...(params === undefined ? {} : { params }),
      });
      let response = await send({
        body: requestBody,
        headers,
        method: "POST",
        signal,
      });
      if (
        response.status === 401 &&
        [
          "initialize",
          "ping",
          "tools/list",
          "resources/list",
          "prompts/list",
          "tasks/get",
          "tasks/list",
        ].includes(method) &&
        options.authorization?.onUnauthorized
      ) {
        const retry = await options.authorization.onUnauthorized({
          method: "POST",
          response,
          url: url,
        });
        void response.body?.cancel().catch(() => {});
        if (retry) {
          response = await send({
            body: requestBody,
            headers: { ...headers, ...(await authorizationHeaders("POST")) },
            method: "POST",
            signal,
          });
        }
      }
      if (response.status === 401) {
        void response.body?.cancel().catch(() => {});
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
        const failure = await readReply(
          response,
          Math.min(65536, maxBytes),
          signal,
        ).catch(() => undefined);
        const code =
          isRecord(failure) &&
          isRecord(failure.error) &&
          typeof failure.error.code === "number"
            ? failure.error.code
            : undefined;
        throw new McpClientError(
          "MCP HTTP request failed (" + response.status + ")",
          { status: response.status, code },
        );
      }
      const captured = response.headers.get("mcp-session-id");

      const isStream = (response.headers.get("content-type") ?? "").includes(
        "text/event-stream",
      );
      const payload = await readPayload(response, isStream, signal);
      if (
        !isRecord(payload) ||
        payload.id !== id ||
        payload.jsonrpc !== "2.0" ||
        "error" in payload === "result" in payload ||
        ("error" in payload && !isRecord(payload.error))
      ) {
        recordMcpFailure("remote", host, "malformed");
        throw new McpClientError("Malformed JSON-RPC response");
      }
      if (captured) sessionId = captured;
      recordMcpSuccess("remote", host);
      if (isRecord(payload.error)) {
        const message = "Remote MCP request failed";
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
    await doFetch(url, {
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

  const executeTool = async (
    name: string,
    args: unknown,
    signal?: AbortSignal,
    task?: { ttl?: number },
  ) => {
    signal?.throwIfAborted();
    const input = structuredClone(args === undefined ? {} : args);
    if (!isRecord(input) || !options.authorizeTool)
      throw new McpClientError("Host tool policy required");
    const fingerprint = toolFingerprint(name, [url, input, task ?? null]);
    if (!name.trim() || new TextEncoder().encode(fingerprint).length > 1048576)
      throw new McpClientError("Invalid MCP tool request");
    try {
      const policy = await options.authorizeTool({
        name,
        args: structuredClone(input),
        url,
        task: structuredClone(task),
        signal,
      });
      const run = async () => {
        signal?.throwIfAborted();
        const result = await rpc(
          "tools/call",
          { arguments: input, name, task },
          signal,
        );
        return task
          ? taskFrom(isRecord(result) ? result.task : undefined)
          : toolResult(result);
      };
      signal?.throwIfAborted();
      if (policy.execution === "read-only") return await run();
      if (
        policy.execution !== "side-effect" ||
        policy.ledger.durable !== true ||
        !Number.isSafeInteger(policy.approval.expiresAt) ||
        policy.approval.expiresAt <= Date.now()
      )
        throw Error();
      return await policy.ledger.execute(
        { name, signal, approval: policy.approval, fingerprint },
        run,
      );
    } catch (error) {
      if (error instanceof McpClientError) throw error;
      throw new McpClientError("MCP tool outcome unconfirmed");
    }
  };
  const callTool = async (name: string, args?: unknown, signal?: AbortSignal) =>
    toolResult(await executeTool(name, args, signal));
  const taskFrom = (value: unknown): McpRemoteTask => {
    if (!isRecord(value) || typeof value.taskId !== "string") {
      throw new McpClientError("Malformed MCP task response");
    }
    return value as McpRemoteTask;
  };

  const callToolAsTask = async (
    name: string,
    args?: unknown,
    options: { ttl?: number; signal?: AbortSignal } = {},
  ) => {
    return taskFrom(
      await executeTool(
        name,
        args,
        options.signal,
        options.ttl === undefined ? {} : { ttl: options.ttl },
      ),
    );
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
    return toolResult(result);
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
