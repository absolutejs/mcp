# @absolutejs/mcp

MCP tool discovery preserves the OpenID AuthZEN COAZ `coaz` marker and
`x-coaz-mapping` JSON Schema extension end to end. Use `@absolutejs/policy` to
validate and evaluate the mapping before dispatching an authorized tool call.

Serve a remote [Model Context Protocol](https://modelcontextprotocol.io) endpoint
— streamable HTTP, stateless — from a tool/prompt/resource registry. You supply
**which** tools to expose and **how** to authorize a request into a caller; the
package owns the JSON-RPC protocol, protocol-version negotiation, RFC 9728
discovery metadata, and the `401` challenge that lets a client find your
authorization server. The default negotiated revision is the current finalized
`2025-11-25` specification; older finalized revisions remain available when
explicitly requested.

## Commerce across AI hosts

See [Commerce host rules and shared package design](docs/commerce-host-rules.md)
for the dated host-policy survey, checkout restrictions, secure handoffs, and
reusable AbsoluteJS package boundaries. Host eligibility is implemented;
checkout sessions, payment adapters and commerce UI remain planned.

### Enforce host commerce eligibility

`@absolutejs/mcp/commerce` exports `evaluateCommerce`, typed requirements and
review evidence. Tag every commerce tool with `commerce`; the server hides
ineligible tools and checks again before execution (including delayed tasks).
Tools without a commerce tag keep their existing behavior.

```ts
mcpServer<Caller>({
  // Existing authorize, issuer, path, serverInfo and agency configuration…
  commerce: ({ caller }) => resolveReviewedDeployment(caller),
  tools: () => ({
    open_checkout: {
      commerce: { action: "external_checkout", categories: ["usage_credits"] },
      description: "Open a secure checkout for service credits",
      inputSchema: { type: "object", properties: {} },
      handler: () => createSecureCheckoutHandoff(),
    },
  }),
});
```

`resolveReviewedDeployment` and `createSecureCheckoutHandoff` above are consumer
integration callbacks, not package exports. Return a `CommerceContext` based on
trusted server configuration, never the tool arguments or a claimed client name.
Unknown channels and missing/expired reviews fail closed. A deployment review
cannot override the bundled ChatGPT digital-sales, Claude interactive-purchase,
or Cursor marketplace paid-access restrictions. Ambiguous profiles intersect.

Reviews must bind the profile, actions, product categories, source URLs and
validity window. Capabilities such as external links are checked independently.
Classify every possible cart category server-side; never trust a model-supplied
product category. `meta.commerceDecision` records the result for `onCall`.

This gate is **host eligibility only**: preserve ownership checks, Agency action
authorization, exact purchase confirmation and provider reconciliation. It does
not inspect arbitrary text, prompts, resources or untagged tools for sales links.
Consumers must use the same evaluator for those surfaces until shared renderers
are implemented. An informational-link classification must never redirect users
to a transaction. No live sales path is enabled by installing this package.

## Agent action enforcement

Tools carrying manifest contract 2 `authorization` metadata fail closed unless
an `agency` enforcement point is configured. Every call becomes an exact-input
action request; allowed calls execute through a short-lived single-use lease and
produce a receipt. Requestable denials return an `absolute.action_decision`
payload containing the action id for an approval workflow.

Agency is a required host peer (`>=0.7.1 <0.8.0`) and is externalized from the
MCP build. This guarantees that every transport uses the host's one action
ledger instead of embedding a private enforcement runtime. The package tests
against exactly `0.7.1`; a new Agency minor requires an explicit compatibility
release.

```ts
import { createAgency, createMemoryAgencyStore } from "@absolutejs/agency";

const agency = createAgency({ policy, store: createMemoryAgencyStore() });

mcpServer<Caller>({
  agency: {
    enforcement: agency,
    resolveActor: ({ caller, scopes }) => ({
      agentId: caller.agentId,
      delegationId: caller.delegationId,
      scopes,
      userId: caller.userId,
    }),
  },
  // normal MCP config…
});
```

## Durable Tasks

The package implements native MCP `2025-11-25` task augmentation:
`execution.taskSupport`, client-requested task creation, `tasks/get`,
`tasks/result`, authorization-bound `tasks/list`, and terminal-safe
`tasks/cancel`. It also retains the older `io.modelcontextprotocol/tasks`
SEP-2663 wire shape only when an older protocol revision is negotiated.

```ts
tasks: {
  authorizationKey: (caller) => caller.userId,
  shouldCreate: ({ name }) => name === "long_running_report",
  store: createMemoryMcpTaskStore(), // use a durable shared store in production
  ttlMs: 60 * 60 * 1000,
}

tools: () => ({
  long_running_report: {
    taskSupport: "optional", // "required" and "forbidden" are also supported
    // normal tool definition…
  },
})
```

Clients can use `callToolAsTask`, then `getTask`, `listTasks`, `cancelTask`, and
`getTaskResult`. Task status never exposes the stored result or authorization
key; the final result is returned only by `tasks/result` with required
`io.modelcontextprotocol/related-task` metadata.

For multi-instance production deployments, use
`createPostgresMcpTaskStore()` and `createPostgresMcpSessionStore()` after
applying `mcpPostgresSchemaSql()`. Task updates and cancellation protect
terminal states in the database, task reads enforce TTL, and session access
atomically extends only unexpired sessions. The adapters accept a structural
SQL client and do not require a particular PostgreSQL driver.

Nothing here depends on a model. The tool shape is structurally compatible with
[`@absolutejs/ai`](https://github.com/absolutejs/ai)'s `AIToolMap`, so an AI tool
registry serves over MCP without conversion — but any typed tool registry works.

```
bun add @absolutejs/mcp
```

Peer dependency: `elysia`.

## Define an endpoint

```ts
import { Elysia } from "elysia";
import { mcpServer, verifyBearer } from "@absolutejs/mcp";
import { verifyJwt } from "@absolutejs/auth"; // or any JWT verifier

type Caller = { userId: string };

const server = new Elysia().use(
  mcpServer<Caller>({
    path: "/mcp",
    issuer: "https://your.app",
    serverInfo: { name: "your-app", title: "Your App", version: "1.0.0" },
    instructions: "What the model should know about this server.",
    scopesSupported: ["openid", "mcp"],
    serveRootMetadata: true,

    // You decide who is allowed in. verifyBearer does the standard OAuth
    // access-token checks; add your own (billing, role, MFA) on top.
    authorize: async (request) => {
      const token = await verifyBearer({
        audience: "https://your.app/mcp",
        request,
        issuer: "https://your.app",
        requiredScope: "mcp",
        verify: (jwt) => verifyJwt(jwt, publicJwk),
      });
      if ("error" in token) return { ok: false, reason: token.error };
      return { ok: true, caller: { userId: token.subject } };
    },

    // Called once per request; build the tools for this caller.
    tools: ({ caller }) => buildToolsFor(caller.userId),
  }),
);
```

That is a complete member endpoint. `GET /mcp` returns `405`, `POST /mcp` speaks
JSON-RPC, and `GET /.well-known/oauth-protected-resource[/mcp]` serves the
discovery metadata.

## Guards, prompts, resources

Everything beyond tools is a hook — the package ships no opinion about billing,
storage, or auditing.

```ts
mcpServer<Caller>({
  // ...as above

  // Refuse a single call before it runs (credits, rate limit). The message
  // comes back as an isError tool result the model can relay — not a crash.
  beforeCall: async ({ caller }) =>
    (await outOfCredits(caller))
      ? { block: "Out of credits this cycle." }
      : undefined,

  // Audit every call. `meta` carries whatever the tool handler wrote.
  onCall: ({ caller, name, ok, meta }) =>
    recordCall({ caller, name, ok, touched: meta.touched }),

  // Server-side prompts: recipes the client shows in its picker.
  prompts: {
    definitions: {
      daily_briefing: { title: "Daily briefing", description: "..." },
    },
    get: async ({ name, args, caller }) => buildPromptText(name, args, caller),
  },

  // Readable resources.
  resources: {
    list: ({ caller }) => listResources(caller),
    read: ({ caller, uri }) => readResource(caller, uri), // string | null
  },
});
```

### The `meta` scratchpad

Each `tools/call` gets a fresh `meta` object shared between `tools`,
`beforeCall`, and `onCall`. A tool handler can record what it touched, and your
audit hook can read it back:

```ts
tools: ({ caller, meta }) =>
  buildAdminTools(caller, (memberId) => { meta.touched = memberId; }),
onCall: ({ meta, name, ok }) =>
  ledger.write({ tool: name, ok, member: meta.touched }),
```

## Feedback: the channel a client can't give you

A connected AI client renders no UI for your server. There is no button for the
user to press, so when they say _"that was wrong"_ the only path back to you is
the model relaying it. Every MCP server has this hole, and every one of them
hand-rolls the same two tools.

```ts
import { feedbackTools, FEEDBACK_INSTRUCTIONS } from "@absolutejs/mcp";

mcpServer<Caller>({
  instructions: `${myInstructions} ${FEEDBACK_INSTRUCTIONS}`,
  tools: ({ caller }) => ({
    ...myTools(caller),
    ...feedbackTools({
      caller,
      store: {
        reportProblem: ({ caller, report }) => file(caller, report), // → "Filed as #42."
        submitFeedback: ({ caller, feedback }) => record(caller, feedback),
      },
    }),
  }),
});
```

`FEEDBACK_INSTRUCTIONS` is the load-bearing half. Without it a model treats a
complaint as something to apologise for, and the signal dies where it was
spoken.

## Elicitation: ask the user a question mid-call

A tool that can't finish without something only the user knows can **ask them**
(`elicitation/create`) and wait for the answer.

```ts
mcpServer<Caller>({
  elicitation: { enabled: true },
  tools: () => ({
    book_table: {
      description: "Book a table.",
      inputSchema: { type: "object" },
      mayElicit: true, // opt in: this tool may ask
      handler: async (args, { canElicit, elicit }) => {
        if (!canElicit) return "Tell me the party size and I'll book it.";
        const answer = await elicit({
          message: "How many people?",
          requestedSchema: {
            type: "object",
            properties: { people: { type: "integer", minimum: 1 } },
            required: ["people"],
          },
        });
        if (answer.action !== "accept") return "No problem — cancelled.";
        return `Booked for ${answer.content.people}.`;
      },
    },
  }),
});
```

`requestedSchema` is a **flat object of primitives** (string / number / integer
/ boolean / enum) — the spec restricts it so any client can render a form. The
answer is `accept` (with `content`), `decline` (they said no), `cancel` (they
dismissed it), or `unsupported` (this client can't ask anyone — check
`canElicit` and take another path). Never fabricate an answer for the user; the
spec also forbids eliciting **sensitive information**.

For credentials, third-party OAuth, or payment flows, use `mode: "url"` with a
unique `elicitationId` and HTTPS URL. The client advertises form and URL modes
separately, never prefetches the URL, and returns only the user's consent—not
credentials or page contents. Tool handlers can check `canElicitUrl` before
starting the flow. The server rejects non-HTTPS URLs except localhost
development URLs and rejects URLs containing embedded credentials.

**The trade-off, stated plainly.** Elicitation is the one MCP feature a
stateless server cannot do: the question goes out on the SSE stream of an
in-flight `tools/call`, and the client answers on a _separate_ HTTP POST. Two
requests have to meet, so the endpoint becomes **session-stateful**
(`Mcp-Session-Id`). Leave `elicitation` off — the default — and nothing changes:
the server stays stateless, `tools/call` keeps answering with a plain JSON body,
and only tools marked `mayElicit` ever stream.

**Running more than one instance.** Behind one server the defaults handle it.
Behind several, two different things break, and each has a seam:

```ts
elicitation: {
  enabled: true,
  // (1) The client initializes on A and calls a tool on B, which has never
  //     heard of the session. Put session state where every instance sees it.
  //     It is an id and a boolean — nothing sensitive, nothing large.
  store: {
    create: ({ canElicit }) => db.insertSession(canElicit), // → id
    get: (id) => db.findSession(id),                        // → { canElicit } | null
    drop: (id) => db.deleteSession(id),
  },
  // (2) The tool call and its question live on ONE instance, but the user's
  //     answer POST can land on any of them. A promise cannot move, so route
  //     the answer to the instance that is waiting — over whatever fan-out you
  //     already run (Postgres LISTEN/NOTIFY, Redis, …).
  bus: {
    publish: (answer) => notify("mcp_elicit", answer),
    subscribe: (handler) => listen("mcp_elicit", handler),
  },
}
```

Supply neither and run a single instance (or pin sessions). Supply both and
elicitation is safe behind a load balancer with **no sticky routing** — there is
a test for exactly that: instance A asks, the answer lands on B, the bus carries
it back, and A's call finishes.

AbsoluteJS already ships both production transports. PostgreSQL is the default;
Redis is an optional at-most-once fan-out optimization:

```ts
import { createPostgresChannelBus } from "@absolutejs/sync-bus-pg";
import type { McpElicitAnswer } from "@absolutejs/mcp";

const bus = createPostgresChannelBus<McpElicitAnswer>({
  sql,
  channel: "absolutejs_mcp_elicitation",
  spill: "always",
});

const config = {
  // ...
  elicitation: {
    enabled: true,
    store: createPostgresMcpSessionStore({ sql }),
    bus,
  },
};
```

The channel is only coordination: durable jobs and side effects belong in
`@absolutejs/queue` / `@absolutejs/execution`, not Redis pub/sub or NOTIFY.

Consuming a server that elicits? Pass `onElicit` to `createMcpClient` — that is
what declares the capability, and what the package uses to answer. Omit it and
servers are told you cannot ask anyone.

## A second, stricter endpoint

`mcpServer` is per-endpoint, so an admin console is the same call with a
different scope, a stricter `authorize` (role + MFA + a kill switch, re-checked
live), a rate-limit `beforeCall`, and an audit `onCall`:

```ts
app.use(mcpServer({ path: "/mcp" /* member */ })).use(
  mcpServer({
    path: "/mcp/admin",
    scopesSupported: ["openid", "mcp:admin"] /* stricter */,
  }),
);
```

Only one endpoint per app should set `serveRootMetadata` (the un-suffixed alias).

## OAuth-native MCP client

`createMcpOAuthProvider` handles the current MCP authorization flow without
coupling to an identity vendor: RFC 9728 protected-resource discovery, OAuth or
OIDC authorization-server discovery, Client ID Metadata Document identifiers,
PKCE S256, resource indicators, refresh rotation, incremental scope challenges,
and optional DPoP proofs. The host owns the user interaction and token store.

```ts
const authorization = createMcpOAuthProvider({
  endpoint: "https://tools.example/mcp",
  clientId: "https://my-agent.example/oauth-client.json",
  redirectUri: "https://my-agent.example/oauth/callback",
  fetch: egress.fetch,
  store: durableTokenStore,
  onAuthorize: showConsentAndWaitForCallback,
});

const client = createMcpClient({
  url: "https://tools.example/mcp",
  authorization,
});
```

The client retries a 401 only once and only after the authorization provider
reports success. Metadata fetches require HTTPS, reject redirects, enforce byte
limits, verify issuer/resource identity, and use the injected fetch so production
deployments can route discovery through `@absolutejs/egress`.

## Health checks

`@absolutejs/mcp/health` gives `@absolutejs/health` this package's own checks,
described so a status page can import them from `/readyz/describe`. Nothing to
wire: everything is recorded as it happens, per process.

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createMcpHealthChecks } from "@absolutejs/mcp/health";

const checker = createHealthChecker({
  checks: createMcpHealthChecks({ group: "AI apps" }),
});
```

Quiet is never broken: a server nobody has connected to passes.

| Check                | Audience | Impact         | Fails when                                                                                                                            |
| -------------------- | -------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `mcp_requests`       | public   | major outage   | `initialize`, `tools/list` or `tools/call` throws before a tool runs, 3 in a row. Other methods only warn                             |
| `mcp_sign_in`        | public   | major outage   | `authorize` throws 3 in a row. 10 refused tokens in a row only warn; requests without a token are ignored                             |
| `mcp_tools`          | public   | partial outage | nothing but failing tool calls, across at least 2 tools                                                                               |
| `mcp_tool_errors`    | team     | degraded       | one tool throws every time: 3 in a row if it can't reach a dependency, 9 for ordinary errors. A call running 10 min warns             |
| `mcp_sessions`       | team     | major outage   | the session store refuses, or the answer bus couldn't subscribe. Unknown sessions (instances not sharing a store) warn                |
| `mcp_tasks`          | team     | partial outage | the task store refuses the same operation 3 in a row                                                                                  |
| `mcp_audit`          | team     | degraded       | `onCall`, `onCallStart` or `onAppEvent` throws 3 in a row                                                                             |
| `mcp_commerce`       | team     | degraded       | the `commerce` policy lookup throws 3 in a row, which hides paid tools                                                                |
| `mcp_remote_servers` | team     | degraded       | a server used through `createMcpClient` answered before and now fails 3 in a row. Refused accounts and servers that never worked warn |
| `mcp_remote_sign_in` | team     | degraded       | OAuth with a server that worked before fails 3 in a row, or its tokens can't be loaded or saved                                       |

A tool that answers `isError`, or stops because the caller is out of credits,
is working. Messages name tools and operations, never arguments, results, tokens
or a tool's error text. Remote hosts are left out unless you set
`nameRemoteServers`, since `/readyz` is often public.

Options: `windowMs` (5 min), `failAfter` (3), `stuckAfterMs` (10 min), `graceMs`
(for 2 min after start a failing check passes with `observed.wouldBe`),
`nameRemoteServers`, `exclude`, and `describe` to change any check's title,
impact, audience, group or summary.

## Apps that may not create schemas

On a shared database an app usually owns one schema and may not make more. Pass
a prefix instead of a schema name, to the SQL and to every store:

```ts
const tables = { prefix: "mcp" };

mcpPostgresSchemaSql(tables);
// and `namespace: tables` when you create a store
```

The tables are then made in the connection's own schema, as `mcp_…`. A prefix
is at most 16 lowercase letters, digits and underscores.

## License

Business Source License 1.1 — see [LICENSE](./LICENSE). Converts to Apache 2.0
on the Change Date.

### Budgeted prepaid work

`budgetedMcpTool({ tool, execute })` adds a stable work ID, an explicit maximum-credit budget, and a `paid_access` commerce requirement. The executor must bind the account and use durable claims and settlement (for example `@absolutejs/billing/credit-work`). Only wrap tools whose effects and metering finish inside the execution scope. Deferred jobs need a durable budget handoff. Task-required, authorization-mapped, and already commerce-tagged tools are rejected rather than silently changing their enforcement contracts.

## Secure credit checkout

`createCheckoutHandoffTool` and `createPurchaseStatusTool` provide account-bound credit checkout and recovery contracts. The issuer must bind server pricing and identity; route these tools through the commerce guard. Checkout is classified as `external_checkout`, so restricted and unverified channels cannot discover or execute it. Status works at zero credits. Never pass card data in tool input. See [host rules](docs/commerce-host-rules.md).

`createBillingReportTools` binds billing status, paginated receipts, and bounded UTC usage reports to authenticated reader callbacks. These non-transactional tools remain available at zero balance. The shared billing projections discard payment/provider secrets and enforce reconciled usage breakdowns. `createBillingManagementTool` returns a fixed HTTPS browser page requiring normal browser authentication; because that page can initiate purchases, it retains `external_checkout` commerce classification. Never label a purchase-capable page informational to bypass host restrictions.

## Interactive MCP Apps

`createBillingApps()` adds reusable read-only credit, usage and receipt views with the official browser SDK. Apps capability negotiation, guarded resources and text fallbacks live in the package. See [MCP Apps](docs/mcp-apps.md) for integration, session migration, CSP restrictions and host validation boundaries.

### Saved credit-work results

Use `createCreditWorkResult(requestId, work)` for initial completion, duplicate
requests and read-only recovery. Pass the account-bound saved `budget`, `charged`,
`status` and `result`; extra database fields are not projected. Both MCP `content`
and `structuredContent` carry the same JSON envelope:

```json
{
  "requestId": "proposal-1",
  "status": "completed",
  "maxCredits": 1,
  "creditsCharged": 0,
  "result": { "actionId": "action-1", "status": "proposed" }
}
```

Read the tool outcome under `result`; the outer `status` describes credit work,
not action approval or delivery. Saved JSON is decoded once; plain text remains
a string, and serialized MCP results remain nested without discarding content.
The formatter never retries work. A missing saved result carries a same-ID polling
instruction. Bind account identity and authorization before retrieving the saved
work; this helper does not authorize access or filter the tool's saved payload.

## Budgeted background work

`createBackgroundWorkTools({ description, inputSchema, start, read })` exposes
`start_background_work` with a stable requestId and a server-managed budget, plus
read-only `get_background_work` recovery. Omit `start` to support recovery at zero
credits or while rollout is disabled. Account ownership must come from the
authenticated caller, never tool arguments.

The start adapter must atomically reserve credits, bind immutable work and enqueue
a durable job; duplicate IDs must return existing work and reject changed input or
budget. The read adapter returns public results and accounting only, without
starting, settling or retrying work. `createBackgroundWorkResult` projects the
same progress, results and spend in text and structured content for broad host
support. In uncertain states, retain the reservation and do not create a new ID
to repeat work.

Start is classified as `paid_access`; recovery is `entitlement_status`. Existing
commerce host reviews and account/client restrictions still apply. These tools
do not enable embedded checkout or override any host's commerce rules.

### Tool audit records

`onCall` receives normalized `result`, `outcome` (`completed`, `failed`, or
`rejected`), `durationMs`, JSON-RPC `requestId`, unique `traceId`, and `sessionId`,
alongside the existing caller, arguments, name, success flag, and shared metadata.
The trace ID is available in `meta.traceId` before admission. Rejected guards,
unknown tools, malformed calls, and dispatch failures are recorded too. Streaming
and deferred task calls produce one final record when their execution finishes.
An audit-hook exception is logged without replacing the executed tool result.
Hosts must redact credentials and choose payload size and retention limits before
persisting records. These records do not include the client's surrounding chat.

### Per-account instructions

`instructions` accepts a string or `async ({ caller }) => string | undefined`. The callback runs for the authenticated caller at initialization, without a shared caller cache. Refresh policy in tool results when settings can change during an existing session.

### Durable audit admission and usage correlation

`onCallStart` runs before tool dispatch. Persist a start receipt there; throwing prevents execution. `onCall` runs once at completion, including streamed/deferred execution. Its failure never replaces an executed result: use a durable local outbox or equivalent reconciliation mechanism, not a retry of the effect. A start without completion means incomplete evidence, not success.

For Bun/Node servers, import `withMcpCall` and `currentMcpCall` from `@absolutejs/mcp/call-context`, and set `withCallContext: withMcpCall` on the server config. The main entry remains browser-compatible; other runtimes can supply their own context adapter. `currentMcpCall()` exposes server-generated trace identity, request/session identity, tool, server version and the per-call metadata object across asynchronous execution. Use it to correlate downstream metering. Bind domain identifiers only after authorization; incoming arguments and external conversation identifiers are not authority. `withMcpCall` is available for trusted host adapters. Concurrent calls have isolated contexts. External host conversations, host-side retries and subscription costs are not visible to this server.

### Local stdio servers

`@absolutejs/mcp/stdio` exports `serveMcpStdio({ config, caller, scopes, input,
write })`. Supply an async byte stream (for example `Bun.stdin.stream()`) and a
protocol-only writer. It reuses the HTTP registry and dispatcher with bounded,
newline-delimited UTF-8 framing. The launching OS user is the local identity;
each tool remains responsible for authorizing remote actions. This initial
adapter processes calls sequentially and does not advertise elicitation, Apps,
or background tasks. Keep tools bounded; return a job reference for longer work.
Never send credentials or private delivery payloads through tool results, stdout,
stderr, prompts, or resources. Use a separate trusted local sink for such values.

### Automatic credit use is the default

`budgetedMcpTool` defaults to automatic funding. Configure
`resolveBudget(requestId, input, ceiling?)` to return the saved budget on replay,
or a bounded budget based on current spendable credits. The executor still
atomically reserves, validates exact input, and deduplicates work. The automatic
tool schema does not ask the model for `maxCredits`. Old direct calls carrying a
ceiling remain supported; the resolver must not increase that ceiling.

For `createBackgroundWorkTools`, configure `estimate` and `availableCredits`.
The default resolves the saved budget first, otherwise caps the estimate at the
available balance. It requests funding only when the minimum step cannot start.
Use `budgetPolicy: "explicit"` only when the host deliberately requires spending
approval; action authorization and external-effect approvals are unaffected.
Hosts without automatic funding adapters must migrate before exposing the new
schema. Do not replace missing configuration with an unbounded allowance.

Background snapshots support `paused`, `pauseReason`, and `canContinue`. A `resume`
adapter exposes `continue_background_work` and must atomically claim the saved
continuation, never start the original task again. Reading saved work is free.
Routine output includes progress and results; accounting is in
`_meta["absolutejs/accounting"]`. Use `createBackgroundWorkResult` with
`{ includeAccounting: true }` for explicit billing requests. Hosts must render
progress and restore task state after reconnect; the package does not promise
chat delivery without a connected renderer.

### Compact model context, complete app views

`createMcpAppResult({ model, view, text? })` returns compact `structuredContent`
and places complete presentation state under `_meta["absolutejs/app-view"]`,
which MCP hosts deliver to the app rather than the model. `readMcpAppView(result)`
reads that state and accepts legacy `structuredContent` during rolling upgrades.
Keep outcomes, blockers, revisions and authorized retrieval references in `model`.
Do not put secrets in presentation metadata; the connected host and app receive it.
A non-app host still receives the compact model data and can retrieve detail with
the same authorized tools. Avoid serializing full state into both text and
structured output on every mutation.

## Migrating to 0.37

Declare `execution: "read-only"` or `execution: "side-effect"` on every registered tool. Only classify verified reads as read-only. Treat remote annotations as hints. Unclassified tools and writes without authorizeWrite are hidden and rejected. Keep Agency authorization and commerce configuration. Both still apply. Use object arguments and locally resolvable JSON schemas. The raw HTTP handler limits request bodies to 2 MiB. Configure a corresponding transport limit in gateways that parse requests before dispatch.

Apply Reliability 0.2.3 TOOL_LEDGER_SCHEMA_SQL before enabling writes. Bind a createPostgresToolLedger<McpToolResult> to the authenticated tenant and account with a transaction runner and protected, exact JSON storage. Implement the server option as follows.

```ts
async function authorizeWrite({ caller, name, args, signal }) {
  const approval = await approvals.requireExact({ caller, name, args, signal });
  return { approval, ledger: ledgerFor(caller) };
}
```

Return a stable businessKey, tenant, account, single-use authorizationId and expiresAt in Unix milliseconds. Include the trusted destination and tool version in operation identity. Never accept a model-supplied grant. Forward context.signal and context.idempotencyKey. Existing budget wrappers still require their own Billing admission.

Drain old task workers before migration. Custom stores need an atomic claim(taskId) that refuses cancelled or started tasks. Cancellation must atomically stop queued work or set cancelRequested on an active task. Memory is for development. PostgreSQL stores flags in the existing data column. An active write can still finish. Never interpret a cancellation request as proof of no effect. Fence workers before review, reconcile the ledger against the destination, and use pending and resolve with audited evidence. Confirm the exact result or verify no effect and require fresh authorization. After reconciliation update the protected task row with the verified outcome and clear reviewRequired. Reconcile stuck working tasks on restart. No worker automatically replays them.

Clients must implement authorizeTool for callTool and callToolAsTask. Check the exact URL, name, arguments and task options against host policy. Return {execution:"read-only"} for trusted reads or {execution:"side-effect",approval,ledger} with a distinct outbound scope. Task submissions record the accepted handle. Verify final completion separately. Use a protected ledger for the result or handle. Client responses default to 8 MiB and allow 1 byte through 64 MiB. JSON-RPC replies must match the request ID and protocol. Redirects and automatic tool replay after 401 are disabled. Refresh credentials before submission. Treat ambiguous failures as review cases.

## Migration to 0.38.0

Use Agency 0.9 with a tenant-bound instance, operation authorization, trusted live policy revision and protected results. Review legacy pending actions offline and reissue approvals. Reuse a stable business key and exact inputs. Never automatically resubmit uncertain work. Supply agency.businessKey({caller,actor,name,args,clientKey}) from trusted host state for guarded tools. Validate any client hint.
