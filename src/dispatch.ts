import Ajv from "ajv";
import { toolFingerprint } from "./toolBinding";
const validator = new Ajv({
  strict: false,
  strictSchema: true,
  validateFormats: false,
  addUsedSchema: false,
  ownProperties: true,
});
validator.addKeyword("x-coaz-mapping");
const activeTasks = new WeakMap<McpTaskStore, Map<string, AbortController>>();
import type { McpTaskStore } from "./types";
function classified<Caller>(tool: McpTool, config: McpServerConfig<Caller>) {
  return tool.execution === "read-only"
    ? !tool.authorization ||
        tool.authorization.effects.every((e) => e === "read")
    : tool.execution === "side-effect" &&
        typeof config.authorizeWrite === "function";
}
import { clientSupportsMcpApps, appResourceContent } from "./apps";
import { evaluateCommerce, type CommerceDecision } from "./commerce";
// The MCP method dispatcher. Pure and framework-free: given the server config,
// a resolved caller, its scopes, and one decoded JSON-RPC message, it produces
// the Response. Capabilities advertised on `initialize` are derived from what
// the config actually provides (prompts/resources are optional).

import { createCoazActionInput } from "@absolutejs/agency/authzen";

import { McpFundingRequiredError } from "./backgroundWork";
import { isRecord } from "./guards";
import {
  beginMcpToolCall,
  mcpErrorKind,
  recordMcpFailure,
  recordMcpSuccess,
  watchMcpOperation,
  watchMcpTaskStore,
} from "./healthLog";
import {
  JSONRPC_INTERNAL_ERROR,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_MISSING_REQUIRED_CLIENT_CAPABILITY,
  notificationAck,
  rpcError,
  rpcResult,
  type JsonRpcId,
} from "./jsonrpc";
import type { SessionRegistry } from "./sessions";
import type {
  McpAppEvent,
  McpAppPresentation,
  McpCallMeta,
  McpElicitResult,
  McpServerConfig,
  McpTool,
  McpToolCallContext,
  McpToolResult,
  McpToolReturn,
} from "./types";
import { publicMcpTask } from "./tasks";

/** Everything a dispatch needs to know about the HTTP request it came in on.
 *  Only elicitation uses it; without it the dispatcher is exactly as stateless
 *  as it was. */
export type McpDispatchContext = {
  protocolVersion?: string;
  requestSignal?: AbortSignal;
  sessionId?: string | null;
  sessions?: SessionRegistry;
};

export const MCP_LATEST_PROTOCOL_VERSION = "2025-11-25" as const;
const DEFAULT_PROTOCOLS = [
  MCP_LATEST_PROTOCOL_VERSION,
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];
const DEFAULT_RESOURCE_MIME = "text/markdown";
const DEFAULT_LIST_PAGE_SIZE = 50;

/** Opaque list cursor (base64 offset). A malformed/foreign cursor reads as
 *  page zero rather than erroring — the spec treats cursors as opaque. */
const decodeCursor = (params: unknown) => {
  if (!isRecord(params) || typeof params.cursor !== "string") return 0;
  try {
    const parsed = Number.parseInt(atob(params.cursor), 10);

    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
};

const encodeCursor = (offset: number) => btoa(String(offset));

/** One page of a list + the nextCursor when more remain. */
const paginate = <Item>(items: Item[], offset: number, pageSize: number) => {
  const page = items.slice(offset, offset + pageSize);
  const nextOffset = offset + pageSize;

  return {
    items: page,
    ...(nextOffset < items.length
      ? { nextCursor: encodeCursor(nextOffset) }
      : {}),
  };
};

const idOf = (message: Record<string, unknown>): JsonRpcId =>
  typeof message.id === "string" || typeof message.id === "number"
    ? message.id
    : null;

const negotiateProtocol = (supported: string[], params: unknown) => {
  const preferred = supported[0] ?? DEFAULT_PROTOCOLS[0] ?? "";
  const requested =
    isRecord(params) && typeof params.protocolVersion === "string"
      ? params.protocolVersion
      : preferred;

  return supported.includes(requested) ? requested : preferred;
};

/** A tool with no `scope` is always available; a scoped tool needs the caller
 *  to hold that scope. Fails closed — unknown scopes hide a scoped tool. */
const scopeAllows = (tool: McpTool, scopes: string[]) =>
  tool.scope === undefined || scopes.includes(tool.scope);

const valueAtPath = (value: unknown, path: string) => {
  let current = value;
  for (const segment of path.split(".")) {
    if (!isRecord(current)) return undefined;
    current = current[segment];
  }

  return current;
};

const agencyAllows = <Caller>(
  config: McpServerConfig<Caller>,
  tool: McpTool,
  scopes: string[],
) =>
  tool.authorization === undefined ||
  (config.agency !== undefined &&
    (tool.authorization.requiredScopes ?? []).every((scope) =>
      scopes.includes(scope),
    ));

/** A handler may return a bare string, a content array, or a full result.
 *  Normalise to the wire shape so every path produces valid `tools/call` output. */
const normalizeResult = (value: McpToolReturn): McpToolResult => {
  if (typeof value === "string") {
    return { content: [{ text: value, type: "text" }], isError: false };
  }
  if (Array.isArray(value)) return { content: value, isError: false };

  return { isError: false, ...value };
};

/** Did the client declare `capabilities.elicitation`? Only then may we ask its
 *  user anything. */
const clientElicitation = (params: unknown) => {
  if (!isRecord(params) || !isRecord(params.capabilities)) {
    return { form: false, url: false };
  }
  const elicitation = params.capabilities.elicitation;
  if (!isRecord(elicitation)) return { form: false, url: false };
  // The empty legacy capability means form mode only.
  return {
    form: Object.keys(elicitation).length === 0 || isRecord(elicitation.form),
    url: isRecord(elicitation.url),
  };
};

const observeApp = async <Caller>(
  config: McpServerConfig<Caller>,
  caller: Caller,
  sessionId: string | null,
  event: McpAppEvent,
) => {
  try {
    await watchMcpOperation("audit", "onAppEvent", () =>
      config.onAppEvent?.({
        caller,
        sessionId,
        appsEnabled: Boolean(config.apps),
        event,
      }),
    );
  } catch {
    // Discovery must still work if the observer is unavailable.
    console.error("[mcp] app observation failed", { method: event.method });
  }
};

const initialize = async <Caller>(
  config: McpServerConfig<Caller>,
  id: JsonRpcId,
  params: unknown,
  context: McpDispatchContext,
  caller: Caller,
) => {
  const instructions =
    typeof config.instructions === "function"
      ? await config.instructions({ caller })
      : config.instructions;
  const supported = config.supportedProtocols ?? DEFAULT_PROTOCOLS;
  const protocolVersion = negotiateProtocol(supported, params);
  const capabilities: Record<string, unknown> = {
    tools: { listChanged: false },
  };
  if (config.tasks !== undefined) {
    if (protocolVersion === MCP_LATEST_PROTOCOL_VERSION) {
      capabilities.tasks = {
        cancel: {},
        list: {},
        requests: { tools: { call: {} } },
      };
    } else {
      capabilities.extensions = { "io.modelcontextprotocol/tasks": {} };
    }
  }
  if (config.prompts) capabilities.prompts = { listChanged: false };
  if (config.resources || config.apps) {
    capabilities.resources = { listChanged: false, subscribe: false };
  }

  if (config.apps)
    capabilities.extensions = {
      ...(isRecord(capabilities.extensions) ? capabilities.extensions : {}),
      "io.modelcontextprotocol/ui": {},
    };
  const response = rpcResult(id, {
    capabilities,
    ...(instructions === undefined ? {} : { instructions }),
    protocolVersion,
    serverInfo: config.serverInfo,
  });

  const allowed = clientSupportsMcpApps(params, config.apps);
  let sessionId: string | null = null;
  if ((config.elicitation?.enabled || config.apps) && context.sessions) {
    const elicitation = clientElicitation(params);
    sessionId = await context.sessions.create(
      elicitation.form || elicitation.url,
      elicitation.url,
      Boolean(config.apps) && allowed,
    );
    response.headers.set("Mcp-Session-Id", sessionId);
  }
  if (config.onAppEvent) {
    const info =
      isRecord(params) && isRecord(params.clientInfo)
        ? params.clientInfo
        : null;
    const advertised = clientSupportsMcpApps(params, {
      allowKnownBrokenHosts: true,
    });
    await observeApp(config, caller, sessionId, {
      method: "initialize",
      protocolVersion,
      clientName:
        typeof info?.name === "string" ? info.name.slice(0, 80) : null,
      clientAdvertisedUi: advertised,
      hostBlocked: advertised && !allowed,
      negotiated: Boolean(sessionId && config.apps && allowed),
    });
  }
  return response;
};

const commerceDecision = async <Caller>(
  config: McpServerConfig<Caller>,
  caller: Caller,
  name: string,
  tool: McpTool,
): Promise<CommerceDecision | undefined> => {
  if (tool.commerce === undefined) return undefined;
  try {
    const { commerce } = config;

    return evaluateCommerce(
      tool.commerce,
      commerce
        ? await watchMcpOperation("commerce", "eligibility", () =>
            commerce({ caller, name }),
          )
        : { profiles: [] },
    );
  } catch {
    return evaluateCommerce(tool.commerce, { profiles: [] });
  }
};

const toolsList = async <Caller>(
  config: McpServerConfig<Caller>,
  caller: Caller,
  scopes: string[],
  id: JsonRpcId,
  params: unknown,
  protocolVersion?: string,
  canRenderUi = false,
  sessionId: string | null = null,
) => {
  const tools = await config.tools({ caller, meta: {} });
  const eligible = await Promise.all(
    Object.entries(tools).map(async ([name, tool]) => ({
      name,
      allowed:
        (await commerceDecision(config, caller, name, tool))?.allowed !== false,
    })),
  );
  const commerceVisible = new Set(
    eligible.filter((entry) => entry.allowed).map((entry) => entry.name),
  );
  const visible = Object.entries(tools)
    .filter(
      ([name, tool]) =>
        classified(tool, config) &&
        commerceVisible.has(name) &&
        scopeAllows(tool, scopes) &&
        agencyAllows(config, tool, scopes),
    )
    .map(([name, tool]) => ({
      ...(canRenderUi && tool.ui && config.apps?.resources[tool.ui.resourceUri]
        ? {
            _meta: {
              ui: {
                resourceUri: tool.ui.resourceUri,
                visibility: ["model", "app"],
              },
            },
          }
        : {}),
      annotations: tool.annotations,
      ...(tool.coaz === undefined ? {} : { coaz: tool.coaz }),
      description: tool.description,
      inputSchema: tool.inputSchema,
      name,
      ...(tool.outputSchema === undefined
        ? {}
        : { outputSchema: tool.outputSchema }),
      ...(protocolVersion === MCP_LATEST_PROTOCOL_VERSION &&
      tool.taskSupport !== undefined
        ? { execution: { taskSupport: tool.taskSupport } }
        : {}),
    }));
  const { items, nextCursor } = paginate(
    visible,
    decodeCursor(params),
    config.listPageSize ?? DEFAULT_LIST_PAGE_SIZE,
  );

  if (config.onAppEvent)
    await observeApp(config, caller, sessionId, {
      method: "tools/list",
      count: items.length,
      more: nextCursor !== undefined,
      negotiated: canRenderUi,
      views: items.flatMap((item) =>
        item._meta
          ? [{ name: item.name, resourceUri: item._meta.ui.resourceUri }]
          : [],
      ),
    });
  return rpcResult(id, {
    tools: items,
    ...(nextCursor === undefined ? {} : { nextCursor }),
  });
};

const errorResult = (id: JsonRpcId, text: string) =>
  rpcResult(id, { content: [{ text, type: "text" }], isError: true });

/** The context every handler gets. When the tool can't (or the client won't)
 *  elicit, `elicit()` answers "unsupported" straight away — a tool never has to
 *  branch on transport. */
const noElicit: McpToolCallContext = {
  canElicit: false,
  canElicitUrl: false,
  elicit: () => Promise.resolve<McpElicitResult>({ action: "unsupported" }),
};

const SSE_HEADERS: Record<string, string> = {
  "cache-control": "no-cache",
  connection: "keep-alive",
  "content-type": "text/event-stream",
  "x-accel-buffering": "no",
};

const sseFrame = (message: unknown) => `data: ${JSON.stringify(message)}\n\n`;

type AuditedCallMeta = McpCallMeta & {
  traceId: string;
  startedAt: number;
  sessionId: string | null;
  presentation?: McpAppPresentation;
  auditRecorded?: boolean;
  auditDeferred?: boolean;
};

/** Audit failures must never replace a tool result or cause a write to retry. */
const emitToolAudit = async <Caller>(
  config: McpServerConfig<Caller>,
  caller: Caller,
  id: JsonRpcId,
  name: string,
  args: unknown,
  meta: AuditedCallMeta,
  payload: unknown,
  outcome: "completed" | "failed" | "rejected",
) => {
  meta.auditRecorded = true;
  if (!config.onCall) return;
  try {
    await watchMcpOperation("audit", "onCall", () =>
      config.onCall?.({
        ...(meta.presentation ? { presentation: meta.presentation } : {}),
        args,
        caller,
        meta,
        name,
        ok: outcome === "completed",
        result: isRecord(payload) ? (payload.result ?? payload.error) : payload,
        outcome,
        requestId: id,
        traceId: meta.traceId,
        sessionId: meta.sessionId,
        durationMs: Math.max(0, Date.now() - meta.startedAt),
      }),
    );
  } catch {
    console.error("[mcp] audit persistence failed", {
      traceId: meta.traceId,
      name,
    });
  }
};

/** Run the handler and produce the tools/call Response. */
const runTool = async <Caller>(
  config: McpServerConfig<Caller>,
  caller: Caller,
  scopes: string[],
  id: JsonRpcId,
  name: string,
  args: unknown,
  meta: AuditedCallMeta,
  tool: McpTool,
  context: McpToolCallContext,
  background = false,
) => {
  let ok = false;
  let payload: unknown;
  // A background task may run for as long as it likes; a plain call may not.
  const finished = background ? undefined : beginMcpToolCall(name);
  try {
    const invoke = async () => {
      const eligibility = await commerceDecision(config, caller, name, tool);
      if (eligibility) meta.commerceDecision = eligibility;
      if (eligibility?.allowed === false)
        return {
          content: [
            {
              type: "text" as const,
              text: "This commerce action is unavailable in this connection.",
            },
          ],
          isError: true,
          structuredContent: {
            type: "absolute.commerce_decision",
            ...eligibility,
          },
        };
      context.signal?.throwIfAborted();
      const invokeHandler = async (idempotencyKey?: string) => {
        context.signal?.throwIfAborted();
        const value = normalizeResult(
          await tool.handler(structuredClone(args), {
            ...context,
            idempotencyKey,
          }),
        );
        if (
          !Array.isArray(value.content) ||
          Buffer.byteLength(JSON.stringify(value)) > 8388608
        )
          throw Error("Invalid tool result");
        return value;
      };
      let returned: McpToolResult;
      if (tool.execution === "side-effect") {
        const { approval, ledger } = await config.authorizeWrite!({
          caller,
          name,
          args: structuredClone(args),
          signal: context.signal,
        });
        context.signal?.throwIfAborted();
        if (
          ledger.durable !== true ||
          !Number.isSafeInteger(approval.expiresAt) ||
          approval.expiresAt <= Date.now()
        )
          throw Error("Invalid grant");
        returned = await ledger.execute(
          {
            approval,
            name,
            fingerprint: toolFingerprint(name, args),
            signal: context.signal,
          },
          invokeHandler,
        );
      } else if (tool.execution === "read-only")
        returned = await invokeHandler();
      else throw Error("Unclassified tool");
      // An `isError` result is a tool that works and said no.
      recordMcpSuccess("tools", name);

      return returned;
    };
    let result: McpToolResult;
    const eligibility = await commerceDecision(config, caller, name, tool);
    if (eligibility) meta.commerceDecision = eligibility;
    if (eligibility?.allowed === false) {
      result = {
        content: [
          {
            type: "text",
            text: "This commerce action is unavailable in this connection.",
          },
        ],
        isError: true,
        structuredContent: {
          type: "absolute.commerce_decision",
          ...eligibility,
        },
      };
    } else if (tool.authorization === undefined) {
      result = await invoke();
    } else {
      const agency = config.agency;
      if (agency === undefined)
        throw new Error("Agent action policy is not configured");
      const actor = await agency.resolveActor({ caller, scopes });
      const actionInput = createCoazActionInput({
        actor,
        call: {
          arguments: args,
          name,
          serverId: agency.serverId ?? config.serverInfo.name,
        },
        effects: tool.authorization.effects,
        requiredScopes: tool.authorization.requiredScopes,
      });
      const amount = tool.authorization.spend
        ? valueAtPath(args, tool.authorization.spend.amountMinorField)
        : undefined;
      const currency = tool.authorization.spend
        ? valueAtPath(args, tool.authorization.spend.currencyField)
        : undefined;
      const idempotencyBinding = tool.authorization.idempotency;
      const idempotencyKey =
        idempotencyBinding?.mode === "field"
          ? valueAtPath(args, idempotencyBinding.field)
          : undefined;
      const key = await agency.businessKey({
        caller,
        actor: structuredClone(actor),
        name,
        args: structuredClone(args),
        clientKey:
          typeof idempotencyKey === "string" ? idempotencyKey : undefined,
      });
      if (typeof key !== "string" || !key.trim())
        throw new Error("Missing host business key");
      const requested = await agency.enforcement.request({
        ...actionInput,
        context: {
          ...actionInput.context,
          manifest_authorization: tool.authorization,
        },
        idempotencyKey: key,
        spend:
          typeof amount === "number" && typeof currency === "string"
            ? { amountMinor: amount, currency }
            : undefined,
      });
      meta.agencyActionId = requested.action.actionId;
      meta.agencyDecisionId = requested.decision.decisionId;
      if (requested.decision.kind === "deny") {
        result = {
          content: [
            {
              text: requested.decision.requestable
                ? `Action requires approval (${requested.action.actionId})`
                : `Action denied: ${requested.decision.reason}`,
              type: "text",
            },
          ],
          isError: true,
          structuredContent: {
            actionId: requested.action.actionId,
            decision: requested.decision,
            type: "absolute.action_decision",
          },
        };
      } else {
        const lease = await agency.enforcement.issueLease(
          requested.action.actionId,
        );
        const executed = await agency.enforcement.execute({
          executor: `mcp:${config.serverInfo.name}/${name}`,
          actionId: requested.action.actionId,
          leaseId: lease.leaseId,
          run: invoke,
        });
        meta.agencyLeaseId = lease.leaseId;
        meta.agencyReceiptId = executed.receipt.receiptId;
        result = executed.result;
      }
    }
    ok = result.isError !== true;
    payload = { id, jsonrpc: "2.0", result };
  } catch (error) {
    // Being out of credits is the caller's situation, not a broken tool.
    if (!(error instanceof McpFundingRequiredError))
      recordMcpFailure("tools", name, mcpErrorKind(error));
    const detail =
      tool.execution === "side-effect"
        ? "Outcome requires review"
        : "Request failed";
    payload = {
      id,
      jsonrpc: "2.0",
      result: {
        content: [{ text: `Tool failed: ${detail}`, type: "text" }],
        isError: true,
      },
    };
  }
  finished?.();
  await emitToolAudit(
    config,
    caller,
    id,
    name,
    args,
    meta,
    payload,
    ok ? "completed" : "failed",
  );

  return payload;
};

/** A tool that may ask the user something has to answer over SSE: the question
 *  travels down this stream while the call is still open, and the client's
 *  answer arrives on a SEPARATE POST that resolves the promise. The stream
 *  closes as soon as the tool result is sent. */
const toolsCallStreaming = <Caller>(
  config: McpServerConfig<Caller>,
  caller: Caller,
  scopes: string[],
  id: JsonRpcId,
  name: string,
  args: unknown,
  meta: AuditedCallMeta,
  tool: McpTool,
  sessions: SessionRegistry,
  canElicit: boolean,
  canElicitUrl: boolean,
  requestSignal?: AbortSignal,
) => {
  const disconnect = new AbortController();
  const signal = requestSignal
    ? AbortSignal.any([disconnect.signal, requestSignal])
    : disconnect.signal;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      disconnect.abort();
    },
    async start(controller) {
      let open = true;
      const send = (message: unknown) => {
        if (!open) return;
        try {
          controller.enqueue(encoder.encode(sseFrame(message)));
        } catch {
          open = false;
        }
      };
      const context: McpToolCallContext = {
        signal,
        canElicit,
        canElicitUrl,
        elicit: async (request) => {
          if (!canElicit) return { action: "unsupported" };
          if (request.mode === "url") {
            if (!canElicitUrl) return { action: "unsupported" };
            let url: URL;
            try {
              url = new URL(request.url);
            } catch {
              throw new Error("URL elicitation requires a valid URL");
            }
            const localDevelopment =
              url.protocol === "http:" &&
              (url.hostname === "localhost" || url.hostname === "127.0.0.1");
            if (
              (url.protocol !== "https:" && !localDevelopment) ||
              url.username !== "" ||
              url.password !== ""
            ) {
              throw new Error(
                "URL elicitation requires HTTPS without embedded credentials",
              );
            }
          }
          const pending = sessions.startElicit(request);
          send({
            id: pending.id,
            jsonrpc: "2.0",
            method: "elicitation/create",
            params: request,
          });

          return await pending.answer;
        },
      };
      const payload = await runTool(
        config,
        caller,
        scopes,
        id,
        name,
        args,
        meta,
        tool,
        context,
      );
      send(payload);
      if (open) {
        try {
          controller.close();
        } catch {
          open = false;
        }
      }
    },
  });

  return new Response(body, { headers: SSE_HEADERS });
};

const toolsCall = async <Caller>(
  config: McpServerConfig<Caller>,
  caller: Caller,
  scopes: string[],
  id: JsonRpcId,
  params: unknown,
  context: McpDispatchContext,
  negotiated: boolean,
) => {
  const meta: AuditedCallMeta = {
    traceId: crypto.randomUUID(),
    startedAt: Date.now(),
    sessionId: context.sessionId ?? null,
  };
  const name =
    isRecord(params) && typeof params.name === "string"
      ? params.name
      : "(invalid)";
  const enter = config.withCallContext ?? ((_identity, run) => run());
  return enter(
    {
      traceId: meta.traceId,
      requestId: id,
      sessionId: meta.sessionId,
      name,
      startedAt: meta.startedAt,
      serverName: config.serverInfo.name,
      serverVersion: config.serverInfo.version,
      meta,
    },
    async () => {
      let response: Response;
      try {
        const { onCallStart } = config;
        if (onCallStart)
          await watchMcpOperation("audit", "onCallStart", () =>
            onCallStart({
              args: isRecord(params) ? (params.arguments ?? {}) : {},
              caller,
              meta,
              name,
              requestId: id,
              traceId: meta.traceId,
              sessionId: meta.sessionId,
              startedAt: meta.startedAt,
            }),
          );
        response = await toolsCallInner(
          config,
          caller,
          scopes,
          id,
          params,
          context,
          meta,
          negotiated,
        );
        recordMcpSuccess("requests", "tools/call");
      } catch (error) {
        recordMcpFailure("requests", "tools/call", mcpErrorKind(error));
        response = rpcError(id, JSONRPC_INTERNAL_ERROR, "Tool dispatch failed");
      }
      if (!meta.auditRecorded && !meta.auditDeferred) {
        const payload: unknown = await response.clone().json();
        await emitToolAudit(
          config,
          caller,
          id,
          isRecord(params) && typeof params.name === "string"
            ? params.name
            : "(invalid)",
          isRecord(params) ? (params.arguments ?? {}) : {},
          meta,
          payload,
          "rejected",
        );
      }
      return response;
    },
  );
};

const toolsCallInner = async <Caller>(
  config: McpServerConfig<Caller>,
  caller: Caller,
  scopes: string[],
  id: JsonRpcId,
  params: unknown,
  context: McpDispatchContext,
  meta: AuditedCallMeta,
  negotiated: boolean,
) => {
  if (!isRecord(params) || typeof params.name !== "string") {
    return rpcError(id, JSONRPC_INVALID_PARAMS, "tools/call needs a name");
  }
  const name = params.name;
  const args = structuredClone(
    params.arguments === undefined ? {} : params.arguments,
  );
  if (config.beforeCall) {
    const gate = await config.beforeCall({
      args: structuredClone(args),
      caller,
      meta,
      name,
    });
    if (gate) return errorResult(id, gate.block);
  }
  const tools = await config.tools({ caller, meta });
  const tool = Object.hasOwn(tools, name) ? { ...tools[name]! } : undefined;
  // Scope-gated tools that the caller can't see are reported as unknown, so a
  // hidden tool is indistinguishable from one that doesn't exist.
  if (
    !tool ||
    !classified(tool, config) ||
    !scopeAllows(tool, scopes) ||
    !agencyAllows(config, tool, scopes)
  ) {
    return rpcError(id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${name}`);
  }

  try {
    context.requestSignal?.throwIfAborted();
    if (!isRecord(args) || !validator.compile(tool.inputSchema)(args))
      throw Error();
    toolFingerprint(name, args);
  } catch {
    return rpcError(
      id,
      JSONRPC_INVALID_PARAMS,
      "Invalid or cancelled tool call",
    );
  }
  meta.presentation = {
    appsEnabled: Boolean(config.apps),
    negotiated,
    resourceUri: tool.ui?.resourceUri ?? null,
    resourceRegistered: Boolean(
      tool.ui && config.apps?.resources[tool.ui.resourceUri],
    ),
  };
  const tasks = config.tasks;
  const nativeTasks = context.protocolVersion === MCP_LATEST_PROTOCOL_VERSION;
  const requestedTaskParams = isRecord(params.task) ? params.task : undefined;
  const requestedTask = requestedTaskParams !== undefined;
  const taskSupport = tool.taskSupport ?? "forbidden";
  if (nativeTasks && requestedTask && tasks === undefined) {
    return rpcError(id, JSONRPC_METHOD_NOT_FOUND, "Tasks are not configured");
  }
  if (nativeTasks && requestedTask && taskSupport === "forbidden") {
    return rpcError(
      id,
      JSONRPC_METHOD_NOT_FOUND,
      "Tool does not support task execution",
    );
  }
  if (nativeTasks && !requestedTask && taskSupport === "required") {
    return rpcError(
      id,
      JSONRPC_METHOD_NOT_FOUND,
      "Tool requires task execution",
    );
  }
  const shouldCreateTask =
    tasks !== undefined &&
    (nativeTasks
      ? requestedTask && taskSupport !== "forbidden"
      : await tasks.shouldCreate({ args, caller, name }));
  if (tasks !== undefined && shouldCreateTask) {
    if (!nativeTasks && !supportsTasks(params)) {
      return rpcError(
        id,
        JSONRPC_MISSING_REQUIRED_CLIENT_CAPABILITY,
        "Missing required client capability",
        {
          requiredCapabilities: {
            extensions: { "io.modelcontextprotocol/tasks": {} },
          },
        },
      );
    }
    const createdAt = new Date().toISOString();
    const requestedTtl =
      requestedTaskParams !== undefined &&
      typeof requestedTaskParams.ttl === "number" &&
      requestedTaskParams.ttl >= 0
        ? requestedTaskParams.ttl
        : undefined;
    const task = {
      authorizationKey: await tasks.authorizationKey(caller),
      createdAt,
      lastUpdatedAt: createdAt,
      pollIntervalMs: tasks.pollIntervalMs,
      status: "working" as const,
      taskId: crypto.randomUUID(),
      ttlMs: tasks.ttlMs ?? requestedTtl ?? null,
    };
    const taskStore = watchMcpTaskStore(tasks.store);
    await taskStore.save(task);
    meta.auditDeferred = true;
    const controllers =
      activeTasks.get(tasks.store) ?? new Map<string, AbortController>();
    activeTasks.set(tasks.store, controllers);
    const { taskId } = task;
    setTimeout(() => {
      void (async () => {
        const control = new AbortController();
        controllers.set(taskId, control);
        let poll: ReturnType<typeof setInterval> | undefined;
        try {
          if (!(await taskStore.claim(taskId))) return;
          let checking = false;
          const check = async () => {
            if (checking) return;
            checking = true;
            try {
              const state = await taskStore.get(taskId);
              if (!state || state.cancelRequested || state.status !== "working")
                control.abort();
            } catch {
              control.abort();
            } finally {
              checking = false;
            }
          };
          await check();
          poll = setInterval(() => void check(), 250);
          const payload = await runTool(
            config,
            caller,
            scopes,
            id,
            name,
            args,
            meta,
            tool,
            { ...noElicit, signal: control.signal },
            true,
          );
          const result =
            isRecord(payload) && isRecord(payload.result)
              ? payload.result
              : { content: [], isError: true };
          if (result.isError === true && tool.execution === "side-effect")
            throw Error("Review");
          await taskStore.update(taskId, {
            result,
            statusMessage:
              result.isError === true ? "Tool failed" : "Completed",
            status:
              result.isError === true
                ? control.signal.aborted
                  ? "cancelled"
                  : "failed"
                : "completed",
          });
        } catch {
          await taskStore.update(
            taskId,
            tool.execution === "side-effect"
              ? {
                  reviewRequired: true,
                  statusMessage: "Outcome requires operator review",
                }
              : {
                  status: "failed",
                  error: {
                    code: JSONRPC_INTERNAL_ERROR,
                    message: "Task failed",
                  },
                },
          );
        } finally {
          if (poll) clearInterval(poll);
          controllers.delete(taskId);
        }
      })().catch(() => console.error("[mcp] Task storage unavailable"));
    }, 0);

    return nativeTasks
      ? rpcResult(id, { task: publicMcpTask(task) })
      : rpcResult(id, { ...publicMcpTask(task), resultType: "task" });
  }

  // A tool that may ask the user something answers over SSE — but only when
  // there IS a session to hang the question on. Otherwise it runs normally with
  // canElicit false, which every eliciting tool has to handle anyway.
  const sessions = context.sessions;
  const session = sessions
    ? await sessions.get(context.sessionId ?? null)
    : null;
  if (
    tool.mayElicit === true &&
    config.elicitation?.enabled === true &&
    sessions &&
    session
  ) {
    meta.auditDeferred = true;
    return toolsCallStreaming(
      config,
      caller,
      scopes,
      id,
      name,
      args,
      meta,
      tool,
      sessions,
      session.canElicit,
      session.canElicitUrl ?? false,
      context.requestSignal,
    );
  }

  const payload = await runTool(
    config,
    caller,
    scopes,
    id,
    name,
    args,
    meta,
    tool,
    { ...noElicit, signal: context.requestSignal },
  );

  return new Response(JSON.stringify(payload), {
    headers: { "content-type": "application/json" },
  });
};

const supportsTasks = (params: unknown) => {
  if (!isRecord(params) || !isRecord(params._meta)) return false;
  const capabilities =
    params._meta["io.modelcontextprotocol/clientCapabilities"];
  if (!isRecord(capabilities) || !isRecord(capabilities.extensions))
    return false;

  return isRecord(capabilities.extensions["io.modelcontextprotocol/tasks"]);
};

const authorizedTask = async <Caller>(
  config: McpServerConfig<Caller>,
  caller: Caller,
  params: unknown,
) => {
  if (
    config.tasks === undefined ||
    !isRecord(params) ||
    typeof params.taskId !== "string"
  ) {
    return null;
  }
  const task = await watchMcpTaskStore(config.tasks.store).get(params.taskId);
  if (task === null) return null;
  const authorizationKey = await config.tasks.authorizationKey(caller);

  return task.authorizationKey === authorizationKey ? task : null;
};

const tasksGet = async <Caller>(
  config: McpServerConfig<Caller>,
  caller: Caller,
  id: JsonRpcId,
  params: unknown,
  native: boolean,
) => {
  const task = await authorizedTask(config, caller, params);
  if (task === null)
    return rpcError(id, JSONRPC_INVALID_PARAMS, "Unknown task");

  return rpcResult(
    id,
    native
      ? publicMcpTask(task)
      : { ...publicMcpTask(task), resultType: "complete" },
  );
};

const tasksResult = async <Caller>(
  config: McpServerConfig<Caller>,
  caller: Caller,
  id: JsonRpcId,
  params: unknown,
  signal?: AbortSignal,
) => {
  let task = await authorizedTask(config, caller, params);
  if (task === null)
    return rpcError(id, JSONRPC_INVALID_PARAMS, "Unknown task");
  while (task.status === "working" || task.status === "input_required") {
    if (task.reviewRequired)
      return rpcError(
        id,
        JSONRPC_INTERNAL_ERROR,
        "Outcome requires operator review",
      );
    if (signal?.aborted) {
      return rpcError(
        id,
        JSONRPC_INTERNAL_ERROR,
        "Task result request cancelled",
      );
    }
    await new Promise((resolve) =>
      setTimeout(resolve, task?.pollIntervalMs ?? 100),
    );
    task = await authorizedTask(config, caller, params);
    if (task === null)
      return rpcError(id, JSONRPC_INVALID_PARAMS, "Unknown task");
  }
  if (task.error !== undefined) {
    return rpcError(
      id,
      typeof task.error.code === "number"
        ? task.error.code
        : JSONRPC_INTERNAL_ERROR,
      typeof task.error.message === "string"
        ? task.error.message
        : "Task failed",
    );
  }
  const result = task.result ?? {
    content: [],
    isError: task.status !== "completed",
  };
  return rpcResult(id, {
    ...result,
    _meta: {
      ...(isRecord(result._meta) ? result._meta : {}),
      "io.modelcontextprotocol/related-task": { taskId: task.taskId },
    },
  });
};

const tasksList = async <Caller>(
  config: McpServerConfig<Caller>,
  caller: Caller,
  id: JsonRpcId,
  params: unknown,
) => {
  if (config.tasks === undefined) {
    return rpcError(id, JSONRPC_METHOD_NOT_FOUND, "Tasks are not configured");
  }
  const authorizationKey = await config.tasks.authorizationKey(caller);
  let offset = 0;
  if (isRecord(params) && params.cursor !== undefined) {
    if (typeof params.cursor !== "string") {
      return rpcError(id, JSONRPC_INVALID_PARAMS, "Invalid task cursor");
    }
    try {
      offset = Number.parseInt(atob(params.cursor), 10);
    } catch {
      offset = -1;
    }
    if (!Number.isSafeInteger(offset) || offset < 0) {
      return rpcError(id, JSONRPC_INVALID_PARAMS, "Invalid task cursor");
    }
  }
  const pageSize = Math.min(100, Math.max(1, config.tasks.listPageSize ?? 50));
  const fetched = await watchMcpTaskStore(config.tasks.store).list(
    authorizationKey,
    {
      limit: pageSize + 1,
      offset,
    },
  );
  const items = fetched.slice(0, pageSize);
  const nextCursor =
    fetched.length > pageSize ? encodeCursor(offset + pageSize) : undefined;
  return rpcResult(id, {
    tasks: items.map(publicMcpTask),
    ...(nextCursor === undefined ? {} : { nextCursor }),
  });
};

const tasksUpdate = async <Caller>(
  config: McpServerConfig<Caller>,
  caller: Caller,
  id: JsonRpcId,
  params: unknown,
) => {
  const task = await authorizedTask(config, caller, params);
  if (task === null || !isRecord(params) || !isRecord(params.inputResponses)) {
    return rpcError(
      id,
      JSONRPC_INVALID_PARAMS,
      "Unknown task or invalid inputResponses",
    );
  }
  await config.tasks?.onUpdate?.({
    caller,
    inputResponses: params.inputResponses,
    task,
  });

  return rpcResult(id, { resultType: "complete" });
};

const tasksCancel = async <Caller>(
  config: McpServerConfig<Caller>,
  caller: Caller,
  id: JsonRpcId,
  params: unknown,
  native: boolean,
) => {
  const task = await authorizedTask(config, caller, params);
  if (task === null)
    return rpcError(id, JSONRPC_INVALID_PARAMS, "Unknown task");
  if (["cancelled", "completed", "failed"].includes(task.status)) {
    return rpcError(id, JSONRPC_INVALID_PARAMS, "Task is already terminal");
  }
  const store = config.tasks && watchMcpTaskStore(config.tasks.store);
  await store?.cancel(task.taskId);
  if (config.tasks)
    activeTasks.get(config.tasks.store)?.get(task.taskId)?.abort();
  const cancelled = await store?.get(task.taskId);
  if (cancelled?.cancelRequested && cancelled.status === "working")
    return rpcError(
      id,
      JSONRPC_INVALID_PARAMS,
      "Cancellation requested, outcome pending",
    );
  return rpcResult(
    id,
    native && cancelled !== null && cancelled !== undefined
      ? publicMcpTask(cancelled)
      : { resultType: "complete" },
  );
};

const promptsList = <Caller>(
  config: McpServerConfig<Caller>,
  id: JsonRpcId,
  params: unknown,
) => {
  const definitions = config.prompts?.definitions ?? {};
  const all = Object.entries(definitions).map(([name, def]) => ({
    arguments: def.arguments ?? [],
    description: def.description,
    name,
    title: def.title,
  }));
  const { items, nextCursor } = paginate(
    all,
    decodeCursor(params),
    config.listPageSize ?? DEFAULT_LIST_PAGE_SIZE,
  );

  return rpcResult(id, {
    prompts: items,
    ...(nextCursor === undefined ? {} : { nextCursor }),
  });
};

const promptsGet = async <Caller>(
  config: McpServerConfig<Caller>,
  caller: Caller,
  id: JsonRpcId,
  params: unknown,
) => {
  const prompts = config.prompts;
  if (!prompts) return rpcError(id, JSONRPC_METHOD_NOT_FOUND, "No prompts");
  if (!isRecord(params) || typeof params.name !== "string") {
    return rpcError(id, JSONRPC_INVALID_PARAMS, "prompts/get needs a name");
  }
  const def = prompts.definitions[params.name];
  if (!def) {
    return rpcError(
      id,
      JSONRPC_INVALID_PARAMS,
      `Unknown prompt: ${params.name}`,
    );
  }
  const args = isRecord(params.arguments) ? params.arguments : {};
  const text = await prompts.get({ args, caller, name: params.name });
  if (text === null) {
    return rpcError(id, JSONRPC_INTERNAL_ERROR, "Prompt failed to build");
  }

  return rpcResult(id, {
    description: def.description,
    messages: [{ content: { text, type: "text" }, role: "user" }],
  });
};

const visibleAppResources = async <Caller>(
  config: McpServerConfig<Caller>,
  caller: Caller,
  scopes: string[],
  canRenderUi: boolean,
) => {
  if (!canRenderUi || !config.apps) return [];
  const tools = await config.tools({ caller, meta: {} });
  const uris = new Set<string>();
  for (const [name, tool] of Object.entries(tools)) {
    if (
      tool.ui &&
      scopeAllows(tool, scopes) &&
      agencyAllows(config, tool, scopes) &&
      (await commerceDecision(config, caller, name, tool))?.allowed !== false &&
      config.apps.resources[tool.ui.resourceUri]
    )
      uris.add(tool.ui.resourceUri);
  }
  return [...uris].map((uri) =>
    appResourceContent(config.apps!.resources[uri]!, uri),
  );
};
const resourcesList = async <Caller>(
  config: McpServerConfig<Caller>,
  caller: Caller,
  id: JsonRpcId,
  params: unknown,
  scopes: string[],
  sessionId: string | null,
  canRenderUi: boolean,
) => {
  const ordinary = config.resources
    ? await config.resources.list({ caller })
    : [];
  const apps = await visibleAppResources(config, caller, scopes, canRenderUi);
  const { items, nextCursor } = paginate(
    [
      ...ordinary,
      ...apps.map(({ uri, mimeType }) => ({
        uri,
        mimeType,
        name: config.apps!.resources[uri]!.name,
      })),
    ],
    decodeCursor(params),
    config.listPageSize ?? DEFAULT_LIST_PAGE_SIZE,
  );
  if (config.onAppEvent)
    await observeApp(config, caller, sessionId, {
      method: "resources/list",
      count: items.length,
      more: nextCursor !== undefined,
      negotiated: canRenderUi,
      views: items
        .filter((item) => apps.some((app) => app.uri === item.uri))
        .map((item) => item.uri),
    });
  return rpcResult(id, {
    resources: items,
    ...(nextCursor === undefined ? {} : { nextCursor }),
  });
};
const resourcesRead = async <Caller>(
  config: McpServerConfig<Caller>,
  caller: Caller,
  id: JsonRpcId,
  params: unknown,
  scopes: string[],
  sessionId: string | null,
  canRenderUi: boolean,
) => {
  if (!isRecord(params) || typeof params.uri !== "string")
    return rpcError(id, JSONRPC_INVALID_PARAMS, "resources/read needs a uri");
  const uri = params.uri;
  if (uri.startsWith("ui://") && !config.apps && config.onAppEvent) {
    await observeApp(config, caller, sessionId, {
      method: "resources/read",
      resourceUri: null,
      alias: false,
      negotiated: false,
      served: false,
    });
  }
  if (uri.startsWith("ui://") && config.apps) {
    const contents = await visibleAppResources(
      config,
      caller,
      scopes,
      canRenderUi,
    );
    const target = config.apps.resourceAliases?.[uri] ?? uri;
    const resource = contents.find((resource) => resource.uri === target);
    if (config.onAppEvent)
      await observeApp(config, caller, sessionId, {
        method: "resources/read",
        resourceUri: resource?.uri ?? null,
        alias: Boolean(resource && target !== uri),
        negotiated: canRenderUi,
        served: Boolean(resource),
      });
    return resource
      ? rpcResult(id, { contents: [{ ...resource, uri }] })
      : rpcError(id, JSONRPC_INVALID_PARAMS, `Unknown resource: ${uri}`);
  }
  const resources = config.resources;
  if (!resources) return rpcError(id, JSONRPC_METHOD_NOT_FOUND, "No resources");
  const text = await resources.read({ caller, uri });
  if (text === null)
    return rpcError(id, JSONRPC_INVALID_PARAMS, `Unknown resource: ${uri}`);
  return rpcResult(id, {
    contents: [
      { mimeType: resources.mimeType ?? DEFAULT_RESOURCE_MIME, text, uri },
    ],
  });
};

/** Route one decoded JSON-RPC message to its handler. `scopes` are the caller's
 *  granted scopes (from `authorize`); they gate scope-restricted tools.
 *  Notifications (no `id`) get a bare 202; unknown methods get method-not-found. */
/** The client's answer to an `elicitation/create` we sent. It arrives as its
 *  own POST whose body is a JSON-RPC RESPONSE (an id, a result, no method) —
 *  hand it to the tool call that is blocked waiting for it. The transport says
 *  a response body gets 202 with no content, whether or not we recognised it. */
const elicitAnswer = async (
  message: Record<string, unknown>,
  context: McpDispatchContext,
) => {
  const requestId = typeof message.id === "string" ? message.id : null;
  if (!requestId || !context.sessions) return notificationAck();
  const result = isRecord(message.result) ? message.result : null;
  const action = result?.action;
  const answer: McpElicitResult =
    action === "accept"
      ? {
          action: "accept",
          content: isRecord(result?.content) ? result.content : {},
        }
      : action === "decline"
        ? { action: "decline" }
        : { action: "cancel" };
  // Resolves the waiting call if it's ours; otherwise the registry puts it on
  // the bus so the instance that ASKED can resolve it. Either way the client
  // gets its 202 — an answer we can't place is not the client's problem.
  await context.sessions.resolveElicit({
    requestId,
    result: answer,
    sessionId: context.sessionId ?? null,
  });

  return notificationAck();
};

/** The methods worth watching. A caller can send any string as a method, so
 *  nothing outside this list is recorded. `tools/call` records itself: it
 *  answers a failed dispatch instead of throwing. */
const WATCHED_METHODS = new Set([
  "initialize",
  "prompts/get",
  "prompts/list",
  "resources/list",
  "resources/read",
  "tasks/cancel",
  "tasks/get",
  "tasks/list",
  "tasks/result",
  "tasks/update",
  "tools/list",
]);

export const dispatchMcp = async <Caller>(
  config: McpServerConfig<Caller>,
  caller: Caller,
  scopes: string[],
  message: unknown,
  context: McpDispatchContext = {},
): Promise<Response> => {
  const method =
    isRecord(message) && "id" in message && typeof message.method === "string"
      ? message.method
      : "";
  if (!WATCHED_METHODS.has(method))
    return await routeMessage(config, caller, scopes, message, context);
  try {
    const response = await routeMessage(
      config,
      caller,
      scopes,
      message,
      context,
    );
    recordMcpSuccess("requests", method);

    return response;
  } catch (error) {
    recordMcpFailure("requests", method, mcpErrorKind(error));
    throw error;
  }
};

const routeMessage = async <Caller>(
  config: McpServerConfig<Caller>,
  caller: Caller,
  scopes: string[],
  message: unknown,
  context: McpDispatchContext = {},
): Promise<Response> => {
  if (!isRecord(message) || message.jsonrpc !== "2.0") {
    return rpcError(
      null,
      JSONRPC_INVALID_REQUEST,
      "Not a JSON-RPC 2.0 message",
    );
  }
  if (!("id" in message)) return notificationAck();
  // A body with an id but NO method is a RESPONSE to something we asked.
  if (!("method" in message)) return elicitAnswer(message, context);
  const id = idOf(message);
  // Direct dispatcher consumers predate transport-level version headers; keep
  // their legacy semantics unless they explicitly provide a negotiated version.
  const protocolVersion = context.protocolVersion ?? "2025-06-18";
  const method = typeof message.method === "string" ? message.method : "";
  const { params } = message;
  if (method === "initialize") {
    return await initialize(config, id, params, context, caller);
  }
  if (method === "server/discover") {
    return rpcResult(id, {
      capabilities: {
        extensions:
          config.tasks === undefined
            ? {}
            : { "io.modelcontextprotocol/tasks": {} },
      },
      serverInfo: config.serverInfo,
    });
  }
  if (method === "ping") return rpcResult(id, {});
  const canRenderUi = Boolean(
    config.apps &&
      context.sessions &&
      context.sessionId &&
      (await context.sessions.get(context.sessionId))?.canRenderUi,
  );
  if (method === "tools/list") {
    return toolsList(
      config,
      caller,
      scopes,
      id,
      params,
      protocolVersion,
      canRenderUi,
      context.sessionId ?? null,
    );
  }
  if (method === "tools/call") {
    return toolsCall(
      config,
      caller,
      scopes,
      id,
      params,
      {
        ...context,
        protocolVersion,
      },
      canRenderUi,
    );
  }
  if (method === "tasks/get")
    return tasksGet(
      config,
      caller,
      id,
      params,
      protocolVersion === MCP_LATEST_PROTOCOL_VERSION,
    );
  if (
    method === "tasks/result" &&
    protocolVersion === MCP_LATEST_PROTOCOL_VERSION
  )
    return tasksResult(config, caller, id, params, context.requestSignal);
  if (
    method === "tasks/list" &&
    protocolVersion === MCP_LATEST_PROTOCOL_VERSION
  )
    return tasksList(config, caller, id, params);
  if (
    method === "tasks/update" &&
    protocolVersion !== MCP_LATEST_PROTOCOL_VERSION
  )
    return tasksUpdate(config, caller, id, params);
  if (method === "tasks/cancel")
    return tasksCancel(
      config,
      caller,
      id,
      params,
      protocolVersion === MCP_LATEST_PROTOCOL_VERSION,
    );
  if (method === "prompts/list") return promptsList(config, id, params);
  if (method === "prompts/get") return promptsGet(config, caller, id, params);
  if (method === "resources/list") {
    return resourcesList(
      config,
      caller,
      id,
      params,
      scopes,
      context.sessionId ?? null,
      canRenderUi,
    );
  }
  if (method === "resources/read") {
    return resourcesRead(
      config,
      caller,
      id,
      params,
      scopes,
      context.sessionId ?? null,
      canRenderUi,
    );
  }

  return rpcError(id, JSONRPC_METHOD_NOT_FOUND, `Unknown method: ${method}`);
};
