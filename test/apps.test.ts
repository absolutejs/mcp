import { createMcpClient } from "../src/client";
import { expect, test } from "bun:test";
import { createMcpHandler } from "../src/handler";
import { createBillingApps } from "../src/billingApps";
import { withMcpApp, MCP_APP_MIME } from "../src/apps";
import type { McpServerConfig, McpSessionStore } from "../src/types";
const uri = "ui://test/report.html";
const rpc = (
  method: string,
  params: unknown = {},
  session?: string,
  token = "good",
) =>
  new Request("https://service.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "mcp-protocol-version": "2025-11-25",
      authorization: `Bearer ${token}`,
      ...(session ? { "mcp-session-id": session } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
const initialize = (mimeTypes: string[] = []) => ({
  capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes } } },
  protocolVersion: "2025-11-25",
});
const config = (): McpServerConfig<string> => ({
  issuer: "https://service.test",
  path: "/mcp",
  serverInfo: { name: "apps-test", version: "1" },
  authorize: async (request) =>
    request.headers.get("authorization") === "Bearer good"
      ? { ok: true, caller: "alice", scopes: ["read"] }
      : { ok: false, reason: "Bad token" },
  apps: {
    resources: {
      [uri]: {
        name: "Report",
        html: "<!doctype html><html><body>Offline report</body></html>",
      },
    },
  },
  tools: () => ({
    report: withMcpApp(
      {
        scope: "read",
        description: "Report",
        annotations: { readOnlyHint: true },
        inputSchema: { type: "object" },
        execution: "read-only" as const,
        handler: () => ({
          content: [{ type: "text", text: "3 credits" }],
          structuredContent: { remaining: 3 },
        }),
      },
      uri,
    ),
  }),
});
test("Apps negotiation decorates discovery and serves strict-CSP HTML without changing text results", async () => {
  const handler = createMcpHandler(config());
  const initialized = await handler(
    rpc("initialize", initialize([MCP_APP_MIME])),
  );
  const session = initialized!.headers.get("mcp-session-id")!;
  expect(
    (await initialized!.json()).result.capabilities.extensions[
      "io.modelcontextprotocol/ui"
    ],
  ).toEqual({});
  const tools = await (await handler(rpc("tools/list", {}, session)))!.json();
  expect(tools.result.tools[0]._meta.ui).toEqual({
    resourceUri: uri,
    visibility: ["model", "app"],
  });
  const resources = await (await handler(
    rpc("resources/list", {}, session),
  ))!.json();
  expect(resources.result.resources[0].mimeType).toBe(MCP_APP_MIME);
  const resource = await (await handler(
    rpc("resources/read", { uri }, session),
  ))!.json();
  expect(resource.result.contents[0].text).toContain("<!doctype html>");
  expect(resource.result.contents[0]._meta.ui.csp.connectDomains).toEqual([]);
  expect(resource.result.contents[0]._meta.ui.permissions).toEqual({});
  const result = await (await handler(
    rpc("tools/call", { name: "report", arguments: {} }, session),
  ))!.json();
  expect(result.result.content[0].text).toBe("3 credits");
  expect(
    (await handler(rpc("resources/read", { uri }, session, "bad")))!.status,
  ).toBe(401);
});
test("text-only, missing and spoofed capabilities never advertise or read Apps", async () => {
  const handler = createMcpHandler(config());
  for (const mimeTypes of [[], ["text/html"]]) {
    const session = (await handler(
      rpc("initialize", initialize(mimeTypes)),
    ))!.headers.get("mcp-session-id")!;
    const tools = await (await handler(
      rpc("tools/list", initialize([MCP_APP_MIME]), session),
    ))!.json();
    expect(tools.result.tools[0]._meta).toBeUndefined();
    expect(
      (await (await handler(rpc("resources/list", {}, session)))!.json()).result
        .resources,
    ).toEqual([]);
    expect(
      (await (await handler(rpc("resources/read", { uri }, session)))!.json())
        .error,
    ).toBeDefined();
  }
  expect(
    (await (await handler(rpc("tools/list")))!.json()).result.tools[0]._meta,
  ).toBeUndefined();
});
test("cached App URIs resolve only through an authorized current resource", async () => {
  const settings = config();
  const oldUri = "ui://test/report-v0.html";
  settings.apps!.resourceAliases = { [oldUri]: uri };
  const handler = createMcpHandler(settings);
  const session = (await handler(
    rpc("initialize", initialize([MCP_APP_MIME])),
  ))!.headers.get("mcp-session-id")!;
  const read = async (resourceUri = oldUri, sessionId = session) =>
    (await handler(
      rpc("resources/read", { uri: resourceUri }, sessionId),
    ))!.json();
  const listed = await (await handler(
    rpc("resources/list", {}, session),
  ))!.json();
  expect(
    listed.result.resources.map((item: { uri: string }) => item.uri),
  ).toEqual([uri]);
  const legacy = (await read()).result.contents[0];
  expect(legacy.uri).toBe(oldUri);
  expect(legacy.text).toContain("Offline report");
  expect(legacy._meta.ui.csp.connectDomains).toEqual([]);
  expect((await read("ui://test/unknown.html")).error).toBeDefined();
  const textSession = (await handler(
    rpc("initialize", initialize()),
  ))!.headers.get("mcp-session-id")!;
  expect((await read(oldUri, textSession)).error).toBeDefined();
  expect(
    (await handler(rpc("resources/read", { uri: oldUri }, session, "bad")))!
      .status,
  ).toBe(401);
  const originalTools = settings.tools;
  settings.tools = async (context) => {
    const tools = await originalTools(context);
    tools.report!.scope = "admin";
    return tools;
  };
  expect((await read()).error).toBeDefined();
  settings.tools = async (context) => {
    const tools = await originalTools(context);
    tools.report!.commerce = {
      action: "external_checkout",
      categories: ["usage_credits"],
    };
    return tools;
  };
  expect((await read()).error).toBeDefined();
  settings.tools = () => ({});
  expect((await read()).error).toBeDefined();
});
test("UI resource reads recheck scope and commerce after discovery", async () => {
  const settings = config();
  let blocked = false;
  settings.tools = () => ({
    report: withMcpApp(
      {
        description: "Report",
        scope: blocked ? "admin" : "read",
        commerce: {
          action: "external_checkout",
          categories: ["usage_credits"],
        },
        inputSchema: { type: "object" },
        execution: "read-only" as const,
        handler: () => "never",
      },
      uri,
    ),
  });
  // Unknown commerce profile must hide the resource as well as its tool.
  const handler = createMcpHandler(settings);
  const session = (await handler(
    rpc("initialize", initialize([MCP_APP_MIME])),
  ))!.headers.get("mcp-session-id")!;
  expect(
    (await (await handler(rpc("resources/list", {}, session)))!.json()).result
      .resources,
  ).toEqual([]);
  settings.tools = () => ({
    report: withMcpApp(
      {
        description: "Report",
        scope: blocked ? "admin" : "read",
        inputSchema: { type: "object" },
        execution: "read-only" as const,
        handler: () => "ok",
      },
      uri,
    ),
  });
  expect(
    (await (await handler(rpc("resources/list", {}, session)))!.json()).result
      .resources,
  ).toHaveLength(1);
  blocked = true;
  expect(
    (await (await handler(rpc("resources/read", { uri }, session)))!.json())
      .error,
  ).toBeDefined();
});
test("Apps capability survives instance changes through the supplied session store", async () => {
  const rows = new Map<string, Parameters<McpSessionStore["create"]>[0]>();
  const store: McpSessionStore = {
    create: (session) => {
      const id = crypto.randomUUID();
      rows.set(id, session);
      return id;
    },
    get: (id) => rows.get(id) ?? null,
    drop: (id) => {
      rows.delete(id);
    },
  };
  const settings = config();
  settings.apps!.store = store;
  const first = createMcpHandler(settings);
  const second = createMcpHandler({ ...settings });
  const session = (await first(
    rpc("initialize", initialize([MCP_APP_MIME])),
  ))!.headers.get("mcp-session-id")!;
  expect(
    (await (await second(rpc("tools/list", {}, session)))!.json()).result
      .tools[0]._meta.ui.resourceUri,
  ).toBe(uri);
  await store.drop(session);
  expect((await second(rpc("tools/list", {}, session)))!.status).toBe(404);
});
test("billing templates are reusable offline resources and decorators retain tool guards", () => {
  const apps = createBillingApps();
  expect(Object.keys(apps.resources)).toHaveLength(3);
  for (const resource of Object.values(apps.resources)) {
    expect(resource.html).toStartWith("<!doctype html>");
    expect(resource.html).not.toContain("<script src=");
    expect(resource.html).not.toContain("<iframe");
  }
  const tool = {
    description: "Status",
    scope: "read",
    commerce: {
      action: "entitlement_status" as const,
      categories: ["usage_credits" as const],
    },
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object" },
    execution: "read-only" as const,
    handler: () => "ok",
  };
  const decorated = apps.decorateTools({ get_billing_status: tool });
  expect(decorated.get_billing_status!.handler).toBe(tool.handler);
  expect(decorated.get_billing_status!.commerce).toBe(tool.commerce);
  expect(decorated.get_billing_status!.scope).toBe("read");
  expect(() =>
    apps.decorateTools({
      get_billing_status: { ...tool, annotations: { readOnlyHint: false } },
    }),
  ).toThrow();
});

test("package client advertises Apps only when enabled and preserves remote UI metadata", async () => {
  const handler = createMcpHandler(config());
  const client = createMcpClient({
    authorizeTool: async () => ({ execution: "read-only" }),
    apps: true,
    url: "https://service.test/mcp",
    headers: { authorization: "Bearer good" },
    request: async (input, init) =>
      (await handler(new Request(input, init))) ??
      new Response("Not found", { status: 404 }),
  });
  await client.initialize();
  expect((await client.listTools())[0]?._meta).toEqual({
    ui: { resourceUri: uri, visibility: ["model", "app"] },
  });
});

test("affected VS Code versions use text fallback without hiding report tools", async () => {
  for (const [name, version] of [
    ["Visual Studio Code", "1.135.0"],
    ["Visual Studio Code", "1.136.1"],
    ["Visual Studio Code", "1.146.0"],
    ["Visual Studio Code - Insiders", "1.146.0"],
  ] as const) {
    const handler = createMcpHandler(config());
    const initialized = await handler(
      rpc("initialize", {
        ...initialize([MCP_APP_MIME]),
        clientInfo: { name, version },
      }),
    );
    const session = initialized!.headers.get("mcp-session-id")!;
    const tools = (
      await (await handler(rpc("tools/list", {}, session)))!.json()
    ).result.tools;
    expect(tools.map((tool: { name: string }) => tool.name)).toEqual([
      "report",
    ]);
    expect(tools[0]._meta).toBeUndefined();
    const result = (
      await (await handler(
        rpc("tools/call", { name: "report", arguments: {} }, session),
      ))!.json()
    ).result;
    expect(result.content[0].text).toBe("3 credits");
    expect(result.structuredContent).toEqual({ remaining: 3 });
    const resource = await handler(rpc("resources/read", { uri }, session));
    expect((await resource!.json()).error).toBeDefined();
  }
});
test("VS Code builds with the mount fix keep Apps and the override still opts in", async () => {
  for (const [name, version, override] of [
    ["Claude", "1.135.0", false],
    ["Visual Studio Code", "1.147.0", false],
    ["Visual Studio Code - Insiders", "1.147.0", false],
    ["Visual Studio Code", "1.150.2", false],
    ["Visual Studio Code", "2.0.0", false],
    ["Visual Studio Code", "unknown", false],
    ["Visual Studio Code", "1.135.0", true],
  ] as const) {
    const cfg = config();
    cfg.apps!.allowKnownBrokenHosts = override;
    const handler = createMcpHandler(cfg);
    const response = await handler(
      rpc("initialize", {
        ...initialize([MCP_APP_MIME]),
        clientInfo: { name, version },
      }),
    );
    const session = response!.headers.get("mcp-session-id")!;
    const tools = (
      await (await handler(rpc("tools/list", {}, session)))!.json()
    ).result.tools;
    expect(tools[0]._meta.ui.resourceUri).toBe(uri);
  }
  const cfg = config();
  cfg.apps!.allowKnownBrokenHosts = true;
  const handler = createMcpHandler(cfg);
  const response = await handler(
    rpc("initialize", {
      ...initialize([]),
      clientInfo: { name: "Visual Studio Code", version: "1.135.0" },
    }),
  );
  const tools = (
    await (await handler(
      rpc("tools/list", {}, response!.headers.get("mcp-session-id")!),
    ))!.json()
  ).result.tools;
  expect(tools[0]._meta).toBeUndefined();
});

test("App evidence separates disabled servers, text hosts and blocked hosts", async () => {
  for (const [enabled, advertised, blocked] of [
    [false, true, false],
    [true, false, false],
    [true, true, true],
  ] as const) {
    const server = config();
    if (!enabled) delete server.apps;
    const events: unknown[] = [];
    server.onAppEvent = (record) => {
      events.push(record);
    };
    const handler = createMcpHandler(server);
    await handler(
      rpc("initialize", {
        ...initialize(advertised ? [MCP_APP_MIME] : []),
        clientInfo: {
          name: blocked ? "Visual Studio Code" : "Claude",
          version: "1.135.0",
        },
      }),
    );
    expect(events[0]).toMatchObject({
      appsEnabled: enabled,
      event: {
        clientAdvertisedUi: advertised,
        hostBlocked: blocked,
        negotiated: false,
      },
    });
  }
});
test("App evidence follows authorized discovery pages, reads and dispatch without copying client payloads", async () => {
  const server = config(),
    events: unknown[] = [],
    calls: unknown[] = [];
  const original = server.tools;
  server.tools = async (ctx) => {
    const { report } = await original(ctx);
    return {
      report: report!,
      secret: { ...report!, scope: "admin" },
      plain: { ...report!, ui: undefined },
    };
  };
  server.listPageSize = 1;
  server.onAppEvent = (r) => {
    events.push(r);
  };
  server.onCall = (r) => {
    calls.push(r.presentation);
  };
  const handler = createMcpHandler(server);
  const init = await handler(rpc("initialize", initialize([MCP_APP_MIME])));
  const session = init!.headers.get("mcp-session-id")!;
  const run = async (method: string, params = {}) =>
    await (await handler(rpc(method, params, session)))!.json();
  const first = await run("tools/list");
  await run("tools/list", { cursor: first.result.nextCursor });
  await run("resources/list");
  await run("resources/read", { uri });
  await run("resources/read", { uri: uri + "?private_canary" });
  for (const name of ["report", "plain"])
    await run("tools/call", { name, arguments: {} });
  expect(events).toMatchObject([
    { sessionId: session, caller: "alice", event: { negotiated: true } },
    { event: { count: 1, more: true } },
    { event: { count: 1, more: false } },
    { event: { views: [uri] } },
    { event: { served: true, resourceUri: uri } },
    { event: { served: false, resourceUri: null } },
  ]);
  expect(JSON.stringify(events)).toContain('"name":"report"');
  expect(JSON.stringify(events)).not.toMatch(
    /secret|private_canary|Offline report/,
  );
  expect(calls).toMatchObject([
    { negotiated: true, resourceUri: uri, resourceRegistered: true },
    { negotiated: true, resourceUri: null, resourceRegistered: false },
  ]);
  server.onAppEvent = () => {
    throw Error("offline");
  };
  expect((await run("resources/read", { uri })).result.contents[0].uri).toBe(
    uri,
  );
});
