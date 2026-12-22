// Transport-agnostic core shared by the Elysia plugin (server.ts) and the raw
// request handler (handler.ts). Everything here works with the web-standard
// Request/Response, so it runs on Bun.serve, Hono, Next.js route handlers,
// Cloudflare Workers, or Elysia unchanged.

import { dispatchMcp, MCP_LATEST_PROTOCOL_VERSION } from "./dispatch";
import {
  recordMcpFailure,
  recordMcpSuccess,
  watchMcpOperation,
} from "./healthLog";
import { createSessionRegistry, type SessionRegistry } from "./sessions";
import {
  HTTP_METHOD_NOT_ALLOWED,
  HTTP_NO_CONTENT,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_PARSE_ERROR,
  rpcError,
  unauthorized,
} from "./jsonrpc";
import { metadataPathFor, protectedResourceMetadata } from "./metadata";
import type { McpServerConfig } from "./types";

export const ROOT_METADATA_PATH = "/.well-known/oauth-protected-resource";
const JSON_HEADERS: Record<string, string> = {
  "content-type": "application/json",
};
const HTTP_NOT_FOUND = 404;

// Elicitation needs the pending call and the client's answer — which arrive on
// two different HTTP requests — to meet in one process. The registry is keyed
// off the config OBJECT so the public API stays `(config, request)`: a server
// built once gets one registry for its lifetime, and a config that never turns
// elicitation on never creates one.
const registries = new WeakMap<object, SessionRegistry>();

/** Build the session registry NOW rather than on the first request. The bus
 *  subscription has to exist before any answer can arrive, and an instance that
 *  has served no traffic yet is exactly the one a load balancer is about to
 *  hand an answer to. */
export const primeMcpSessions = <Caller>(config: McpServerConfig<Caller>) => {
  registryFor(config);
};

const registryFor = <Caller>(config: McpServerConfig<Caller>) => {
  if (!config.elicitation?.enabled && !config.apps) return undefined;
  const existing = registries.get(config);
  if (existing) return existing;
  const created = createSessionRegistry({
    ...(config.elicitation?.bus === undefined
      ? {}
      : { bus: config.elicitation?.bus }),
    ...(config.elicitation?.timeoutMs === undefined
      ? {}
      : { elicitTimeoutMs: config.elicitation?.timeoutMs }),
    ...((config.elicitation?.store ?? config.apps?.store) === undefined
      ? {}
      : { store: config.elicitation?.store ?? config.apps?.store }),
  });
  registries.set(config, created);

  return created;
};

export const metadataResponse = <Caller>(config: McpServerConfig<Caller>) =>
  new Response(
    JSON.stringify(
      protectedResourceMetadata({
        issuer: config.issuer,
        resource: `${config.issuer}${config.path}`,
        scopes: config.scopesSupported,
      }),
    ),
    { headers: JSON_HEADERS },
  );

/** Run the host's `authorize`, recording whether it ran at all and, when a
 *  token was presented, whether it was accepted. A request without one is how
 *  every client discovers it must sign in, so it says nothing. */
const authorizeRequest = async <Caller>(
  config: McpServerConfig<Caller>,
  request: Request,
) => {
  const auth = await watchMcpOperation("authorization", "authorize", () =>
    config.authorize(request),
  );
  if (auth.ok) recordMcpSuccess("authorization", "tokens");
  else if (request.headers.has("authorization"))
    recordMcpFailure("authorization", "tokens", "refused");

  return auth;
};

/** Run one POST: authorize → validate the (already-decoded) body → dispatch.
 *  The body is passed in because Elysia pre-parses it while a raw handler must
 *  parse it itself; both funnel through here so the logic lives in one place. */
export const runMcpPost = async <Caller>(
  config: McpServerConfig<Caller>,
  request: Request,
  body: unknown,
): Promise<Response> => {
  const auth = await authorizeRequest(config, request);
  if (!auth.ok) {
    return unauthorized(
      `${config.issuer}${metadataPathFor(config.path)}`,
      auth.reason,
    );
  }
  if (body === undefined || body === null) {
    return rpcError(null, JSONRPC_PARSE_ERROR, "Invalid JSON");
  }
  // 2025-06-18 dropped JSON-RPC batching — reject rather than half-support.
  if (Array.isArray(body)) {
    return rpcError(null, JSONRPC_INVALID_REQUEST, "Batching is not supported");
  }

  const isInitialize =
    typeof body === "object" &&
    body !== null &&
    "method" in body &&
    (body as { method?: unknown }).method === "initialize";
  // Streamable HTTP specifies this fallback for clients omitting the header.
  const protocolVersion =
    request.headers.get("mcp-protocol-version") ?? "2025-03-26";
  const supportedProtocols = config.supportedProtocols ?? [
    MCP_LATEST_PROTOCOL_VERSION,
    "2025-06-18",
    "2025-03-26",
    "2024-11-05",
  ];
  if (!isInitialize && !supportedProtocols.includes(protocolVersion)) {
    return new Response("Unsupported MCP-Protocol-Version", {
      status: 400,
    });
  }

  const sessions = registryFor(config);
  const sessionId = request.headers.get("mcp-session-id");
  // A session we don't know is one we restarted out from under (or, with a
  // shared store, one that expired). 404 tells the client to re-initialize,
  // which the spec requires it to handle.
  if (sessions && sessionId && !(await sessions.get(sessionId))) {
    recordMcpFailure("routing", "sessions", "unknown");
    return new Response(null, { status: HTTP_NOT_FOUND });
  }

  if (sessions && sessionId) recordMcpSuccess("routing", "sessions");

  return dispatchMcp(config, auth.caller, auth.scopes ?? [], body, {
    protocolVersion,
    requestSignal: request.signal,
    sessionId,
    sessions,
  }).catch(() => rpcError(null, JSONRPC_INVALID_REQUEST, "Internal error"));
};

/** The client is done with its session and says so (spec: Session Management).
 *  Only meaningful when elicitation put us in a session at all — otherwise 405,
 *  which the spec explicitly allows for servers that don't do sessions. */
export const runMcpDelete = async <Caller>(
  config: McpServerConfig<Caller>,
  request: Request,
) => {
  // A session ID is protocol state, never a credential.
  const auth = await authorizeRequest(config, request);
  if (!auth.ok) {
    return unauthorized(
      `${config.issuer}${metadataPathFor(config.path)}`,
      auth.reason,
    );
  }
  const sessions = registryFor(config);
  const sessionId = request.headers.get("mcp-session-id");
  if (!sessions || !sessionId) {
    return new Response(null, { status: HTTP_METHOD_NOT_ALLOWED });
  }
  await sessions.drop(sessionId);

  return new Response(null, { status: HTTP_NO_CONTENT });
};

/** The full path-aware handler over web-standard Request/Response. Returns a
 *  Response for any MCP route (POST endpoint, GET 405, discovery metadata) and
 *  `null` for anything else, so a host can compose it with its own routes. */
export const handleMcpRequest = async <Caller>(
  config: McpServerConfig<Caller>,
  request: Request,
): Promise<Response | null> => {
  const { pathname } = new URL(request.url);
  const metadataPath = metadataPathFor(config.path);

  if (request.method === "GET") {
    if (pathname === metadataPath) return metadataResponse(config);
    if (config.serveRootMetadata && pathname === ROOT_METADATA_PATH) {
      return metadataResponse(config);
    }
    if (pathname === config.path) {
      return new Response(null, { status: HTTP_METHOD_NOT_ALLOWED });
    }

    return null;
  }

  if (request.method === "POST" && pathname === config.path) {
    const reader = request.body?.getReader();
    if (!reader) return new Response(null, { status: 400 });
    let body: unknown;
    try {
      const decoder = new TextDecoder("utf8", { fatal: true });
      let bytes = 0,
        text = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 2097152) {
          void reader.cancel().catch(() => {});
          return new Response(null, { status: 413 });
        }
        text += decoder.decode(value, { stream: true });
      }
      body = JSON.parse(text + decoder.decode());
    } catch {
      body = undefined;
    } finally {
      reader.releaseLock();
    }

    return runMcpPost(config, request, body);
  }

  if (request.method === "DELETE" && pathname === config.path) {
    return runMcpDelete(config, request);
  }

  return null;
};
