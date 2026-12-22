import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { McpFundingRequiredError } from "../src/backgroundWork";
import { createMcpClient } from "../src/client";
import { createMcpHandler } from "../src/handler";
import { clearMcpHealthLog, createMcpHealthChecks } from "../src/health";
import {
  beginMcpToolCall,
  mcpErrorKind,
  mcpHealthEvents,
  recordMcpFailure,
  recordMcpSuccess,
} from "../src/healthLog";
import { createMcpOAuthProvider } from "../src/oauth";
import { createSessionRegistry } from "../src/sessions";
import { createMemoryMcpTaskStore } from "../src/tasks";
import type { McpServerConfig, McpTool } from "../src/types";

const MINUTE = 60_000;
const URL_MCP = "https://app.test/mcp";
let clock = Date.now();
const now = () => clock;

const checker = (options: Parameters<typeof createMcpHealthChecks>[0] = {}) => {
  const checks = createMcpHealthChecks({ graceMs: 0, now, ...options });

  return async (name: string) => {
    const check = checks.find((entry) => entry.name === name);
    if (!check) throw new Error(`no check ${name}`);

    return check.check();
  };
};

const tool = (handler: McpTool["handler"]): McpTool => ({
  description: "Test tool",
  execution: "read-only" as const,
  handler,
  inputSchema: { type: "object" },
});

const refused = () => {
  throw Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:5432"), {
    code: "ECONNREFUSED",
  });
};

const server = (overrides: Partial<McpServerConfig<string>> = {}) => {
  const handler = createMcpHandler<string>({
    authorize: async () => ({ caller: "user", ok: true, scopes: [] }),
    issuer: "https://app.test",
    path: "/mcp",
    serverInfo: { name: "test", version: "1" },
    tools: () => ({ echo: tool(async () => "ok") }),
    ...overrides,
  });

  return async (
    method: string,
    params: unknown = {},
    headers: Record<string, string> = {},
  ) => {
    const response = await handler(
      new Request(URL_MCP, {
        body: JSON.stringify({ id: 1, jsonrpc: "2.0", method, params }),
        headers: { "content-type": "application/json", ...headers },
        method: "POST",
      }),
    );
    if (!response) throw new Error("not an MCP route");

    return response;
  };
};

const times = async (count: number, run: () => unknown) => {
  for (let index = 0; index < count; index += 1) await run();
};
const swallow = async (run: () => Promise<unknown>) => {
  try {
    await run();
  } catch {
    // The failure is what the test is about.
  }
};

const quiet = spyOn(console, "error").mockImplementation(() => undefined);

afterEach(() => {
  clearMcpHealthLog();
  quiet.mockClear();
  clock = Date.now();
});

describe("the list", () => {
  test("ten described checks; public ones carry the group, overrides apply", () => {
    const checks = createMcpHealthChecks({
      describe: { mcp_tools: { impact: "degraded" } },
      exclude: ["mcp_commerce"],
      group: "AI",
      now,
    });
    expect(checks.map((check) => check.name)).toEqual([
      "mcp_requests",
      "mcp_sign_in",
      "mcp_tools",
      "mcp_tool_errors",
      "mcp_sessions",
      "mcp_tasks",
      "mcp_audit",
      "mcp_remote_servers",
      "mcp_remote_sign_in",
    ]);
    for (const { describe: description } of checks) {
      expect(description?.source).toBe("@absolutejs/mcp");
      expect(description?.group).toBe(
        description?.audience === "public" ? "AI" : undefined,
      );
    }
    expect(
      checks.find((check) => check.name === "mcp_tools")?.describe?.impact,
    ).toBe("degraded");
  });

  test("quiet is not broken", async () => {
    const results = await Promise.all(
      createMcpHealthChecks({ graceMs: 0, now }).map((check) => check.check()),
    );
    expect(results.map((result) => result.status)).toEqual(
      results.map(() => "pass"),
    );
  });

  test("startup grace passes and says what it would be", async () => {
    const check = checker({ graceMs: 2 * MINUTE });
    const send = server({ tools: () => refused() });
    await times(3, () => send("tools/call", { name: "echo" }));
    const early = await check("mcp_requests");
    expect(early.status).toBe("pass");
    expect(early.observed?.["wouldBe"]).toBe("fail");
    clock += 3 * MINUTE;
    expect((await check("mcp_requests")).status).toBe("fail");
  });
});

describe("requests and sign-in", () => {
  test("a tool registry that can't load: warns once, fails three in a row, recovers", async () => {
    const check = checker();
    let broken = true;
    const send = server({
      tools: () => (broken ? refused() : { echo: tool(async () => "ok") }),
    });
    await send("tools/list");
    expect((await check("mcp_requests")).status).toBe("warn");
    await times(2, () => send("tools/list"));
    const result = await check("mcp_requests");
    expect(result.status).toBe("fail");
    expect(result.message).not.toContain("10.0.0.1");
    broken = false;
    await send("tools/list");
    expect((await check("mcp_requests")).status).toBe("warn");
    clock += 6 * MINUTE;
    expect((await check("mcp_requests")).status).toBe("pass");
  });

  test("a working method doesn't hide one that always fails", async () => {
    const check = checker();
    const send = server({ beforeCall: () => refused() });
    for (let index = 0; index < 3; index += 1) {
      await send("tools/call", { name: "echo" });
      await send("tools/list");
    }
    const result = await check("mcp_requests");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("tools/call");
  });

  test("what a caller can cause is not an outage: bad reads warn, junk is ignored", async () => {
    const check = checker();
    const send = server({
      resources: {
        list: () => [],
        read: () => {
          throw new Error("no such document");
        },
      },
    });
    await times(5, () => send("made/up"));
    await times(5, () => send("tools/call", { name: "nope" }));
    expect((await check("mcp_requests")).status).toBe("pass");
    await times(5, () => send("resources/read", { uri: "doc://x" }));
    expect((await check("mcp_requests")).status).toBe("warn");
    expect(mcpHealthEvents("requests").map((event) => event.key)).not.toContain(
      "made/up",
    );
  });

  test("a sign-in check that throws fails, without quoting why", async () => {
    const check = checker();
    const send = server({ authorize: async () => refused() });
    await times(3, () => swallow(() => send("initialize")));
    const result = await check("mcp_sign_in");
    expect(result.status).toBe("fail");
    expect(result.message).toBe("The sign-in check failed 3 times in a row");
  });

  test("refused tokens only ever warn; requests without one say nothing", async () => {
    const check = checker();
    const send = server({
      authorize: async () => ({ ok: false, reason: "Token expired" }),
    });
    await times(20, () => send("initialize"));
    expect((await check("mcp_sign_in")).observed?.["refusedInRow"]).toBe(0);
    const withToken = () =>
      send("initialize", {}, { authorization: "Bearer stale" });
    await times(9, withToken);
    expect((await check("mcp_sign_in")).status).toBe("pass");
    await times(20, withToken);
    const result = await check("mcp_sign_in");
    expect(result.status).toBe("warn");
    expect(result.message).toContain("signing key");
  });
});

describe("tools", () => {
  test("a tool that lost its database fails the team check, named, without its error", async () => {
    const check = checker();
    const send = server({
      tools: () => ({ echo: tool(async () => "ok"), find: tool(refused) }),
    });
    for (let index = 0; index < 3; index += 1) {
      await send("tools/call", { name: "find" });
      await send("tools/call", { name: "echo" });
    }
    const result = await check("mcp_tool_errors");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("`find`");
    expect(JSON.stringify(result)).not.toContain("10.0.0.1");
    expect((await check("mcp_tools")).status).toBe("pass");
  });

  test("ordinary throws, which bad input can cause, warn at 3 and fail at 9", async () => {
    const check = checker();
    const send = server({
      tools: () => ({
        find: tool(() => {
          throw new Error("No customer called Jane Doe");
        }),
      }),
    });
    await times(3, () => send("tools/call", { name: "find" }));
    const warned = await check("mcp_tool_errors");
    expect(warned.status).toBe("warn");
    expect(JSON.stringify(warned)).not.toContain("Jane");
    await times(6, () => send("tools/call", { name: "find" }));
    expect((await check("mcp_tool_errors")).status).toBe("fail");
  });

  test("every tool failing is the public check", async () => {
    const check = checker();
    const send = server({
      tools: () => ({ find: tool(refused), save: tool(refused) }),
    });
    await send("tools/call", { name: "find" });
    await send("tools/call", { name: "save" });
    expect((await check("mcp_tools")).status).toBe("pass");
    await send("tools/call", { name: "find" });
    const result = await check("mcp_tools");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "The last 3 tool calls all failed, across 2 tools",
    );
  });

  test("a tool that answers isError, or a caller out of credits, is healthy", async () => {
    const check = checker();
    const send = server({
      tools: () => ({
        paid: tool(() => {
          throw new McpFundingRequiredError(5, 1);
        }),
        strict: tool(async () => ({
          content: [{ text: "A name is required", type: "text" }],
          isError: true,
        })),
      }),
    });
    await times(12, async () => {
      await send("tools/call", { name: "paid" });
      await send("tools/call", { name: "strict" });
    });
    expect((await check("mcp_tool_errors")).observed?.["failures"]).toBe(0);
    expect((await check("mcp_tools")).status).toBe("pass");
  });

  test("a call that never finishes warns until it does", async () => {
    const check = checker();
    const finished = beginMcpToolCall("crawl", clock);
    clock += 9 * MINUTE;
    expect((await check("mcp_tool_errors")).status).toBe("pass");
    clock += 5 * MINUTE;
    const result = await check("mcp_tool_errors");
    expect(result.status).toBe("warn");
    expect(result.message).toContain("after 14 min, the oldest `crawl`");
    finished();
    expect((await check("mcp_tool_errors")).status).toBe("pass");
  });
});

describe("sessions and tasks", () => {
  const app = {
    "ui://test/view": { html: "<p>hi</p>", name: "View" },
  } as const;

  test("a session store that refuses reads fails, naming the operation", async () => {
    const check = checker();
    const send = server({
      apps: {
        resources: app,
        store: { create: () => "s1", drop: () => undefined, get: refused },
      } as unknown as McpServerConfig<string>["apps"],
    });
    await times(3, () =>
      swallow(() => send("tools/list", {}, { "mcp-session-id": "s1" })),
    );
    const result = await check("mcp_sessions");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("Session store read failed 3 times");
  });

  test("sessions only another instance knows warn, and say to share a store", async () => {
    const check = checker();
    const send = server({
      apps: { resources: app } as unknown as McpServerConfig<string>["apps"],
    });
    await times(3, () =>
      send("tools/list", {}, { "mcp-session-id": "elsewhere" }),
    );
    const result = await check("mcp_sessions");
    expect(result.status).toBe("warn");
    expect(result.message).toContain("share a session store");
  });

  test("an answer bus that can't subscribe fails until it is closed", async () => {
    const check = checker();
    const registry = createSessionRegistry({
      bus: { publish: () => undefined, subscribe: async () => refused() },
    });
    await swallow(() => registry.ready);
    clock += 30 * MINUTE;
    const result = await check("mcp_sessions");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("answer bus");
    await swallow(() => registry.close());
    expect((await check("mcp_sessions")).status).toBe("pass");
  });

  test("answers that match no question, with no bus, warn", async () => {
    const check = checker();
    const registry = createSessionRegistry();
    await times(3, () =>
      registry.resolveElicit({
        requestId: "elicit_elsewhere",
        result: { action: "cancel" },
        sessionId: null,
      }),
    );
    expect((await check("mcp_sessions")).message).toContain("answer bus");
  });

  test("a task whose result can't be saved fails the check and doesn't crash", async () => {
    const check = checker();
    const store = { ...createMemoryMcpTaskStore(), update: refused };
    const send = server({
      tasks: {
        authorizationKey: (caller) => caller,
        shouldCreate: () => true,
        store,
      },
      tools: () => ({
        work: { ...tool(async () => "done"), taskSupport: "optional" },
      }),
    });
    const unhandled: unknown[] = [];
    const listen = (error: unknown) => unhandled.push(error);
    process.on("unhandledRejection", listen);
    await times(2, () =>
      send(
        "tools/call",
        { name: "work", task: {} },
        { "mcp-protocol-version": "2025-11-25" },
      ),
    );
    await Bun.sleep(20);
    process.off("unhandledRejection", listen);
    expect(unhandled).toEqual([]);
    const result = await check("mcp_tasks");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("Task store update failed");
  });
});

describe("audit and commerce", () => {
  test("an audit hook that fails is reported though every call succeeds", async () => {
    const check = checker();
    const send = server({ onCall: refused });
    await times(3, () => send("tools/call", { name: "echo" }));
    const result = await check("mcp_audit");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("`onCall`");
    expect((await check("mcp_tools")).status).toBe("pass");
  });

  test("a failing commerce lookup, which silently hides paid tools, fails", async () => {
    const check = checker();
    const send = server({
      commerce: refused,
      tools: () => ({
        buy: {
          ...tool(async () => "ok"),
          commerce: { action: "paid_access", categories: ["usage_credits"] },
        },
      }),
    });
    await times(3, () => send("tools/call", { name: "buy" }));
    expect((await check("mcp_commerce")).status).toBe("fail");
    expect((await check("mcp_tool_errors")).observed?.["failures"]).toBe(0);
  });
});

describe("remote servers", () => {
  const remote = (answer: () => Response) =>
    createMcpClient({
      authorizeTool: async () => ({ execution: "read-only" }),
      request: (async () => answer()) as unknown as typeof fetch,
      url: "https://tools.customer.test/mcp",
    });
  const good = () =>
    Response.json({ id: 1, jsonrpc: "2.0", result: { tools: [] } });

  test("one that worked and stopped fails; its host is named only when asked", async () => {
    let answer = good;
    const client = remote(() => answer());
    await client.listTools();
    expect((await checker()("mcp_remote_servers")).status).toBe("pass");
    answer = () => new Response("bad gateway", { status: 502 });
    await times(3, () => swallow(() => client.listTools()));
    const result = await checker()("mcp_remote_servers");
    expect(result.status).toBe("fail");
    expect(JSON.stringify(result)).not.toContain("customer.test");
    const named = await checker({ nameRemoteServers: true })(
      "mcp_remote_servers",
    );
    expect(named.message).toContain("tools.customer.test");
  });

  test("one that never worked, or refuses the account, only warns", async () => {
    const down = remote(() => new Response("", { status: 503 }));
    await times(5, () => swallow(() => down.listTools()));
    expect((await checker()("mcp_remote_servers")).status).toBe("warn");
    clearMcpHealthLog();
    let answer = good;
    const client = remote(() => answer());
    await client.listTools();
    answer = () => new Response("", { status: 401 });
    await times(5, () => swallow(() => client.listTools()));
    expect((await checker()("mcp_remote_servers")).status).toBe("warn");
  });

  test("an expired session or a refused call is an answer, not an outage", async () => {
    let answer = () => new Response("", { status: 404 });
    const client = remote(() => answer());
    await times(3, () => swallow(() => client.listTools()));
    let seq = 3;
    answer = () =>
      Response.json({
        error: { code: -32602, message: "Unknown tool" },
        id: ++seq,
        jsonrpc: "2.0",
      });
    await times(3, () => swallow(() => client.listTools()));
    const result = await checker()("mcp_remote_servers");
    expect(result.status).toBe("pass");
    expect(result.observed?.["failures"]).toBe(0);
  });

  test("a sign-in whose tokens can't be read fails", async () => {
    const provider = createMcpOAuthProvider({
      clientId: "client",
      endpoint: "https://tools.customer.test/mcp",
      fetch: async () => new Response("", { status: 500 }),
      onAuthorize: async () => ({ code: "c", state: "s" }),
      redirectUri: "https://app.test/callback",
      store: {
        load: async () => refused(),
        remove: async () => undefined,
        save: async () => undefined,
      },
    });
    await times(3, () =>
      swallow(async () =>
        provider.headers({
          method: "POST",
          url: "https://tools.customer.test/mcp",
        }),
      ),
    );
    const result = await checker()("mcp_remote_sign_in");
    expect(result.status).toBe("fail");
    expect(result.message).toContain("token storage (load)");
  });
});

describe("the log", () => {
  test("a success right after a failure counts, however busy the app is", async () => {
    const check = checker();
    for (let index = 0; index < 3; index += 1) {
      recordMcpSuccess("requests", "tools/call", clock + index * 10);
      recordMcpFailure(
        "requests",
        "tools/call",
        "network",
        undefined,
        clock + index * 10 + 5,
      );
    }
    const result = await check("mcp_requests");
    expect(result.status).toBe("warn");
    expect(result.observed?.["failuresInRow"]).toBe(1);
  });

  test("errors are read for what they mean, through `cause`", () => {
    expect(mcpErrorKind(new Error("connect ETIMEDOUT 1.2.3.4:443"))).toBe(
      "network",
    );
    expect(
      mcpErrorKind(
        new Error("Failed query: select 1", {
          cause: new Error("Connection terminated"),
        }),
      ),
    ).toBe("network");
    expect(
      mcpErrorKind(new Error("OAuth token exchange failed with 503")),
    ).toBe("outage");
    expect(
      mcpErrorKind(new Error("OAuth token exchange failed with 400")),
    ).toBe("rejected");
    expect(mcpErrorKind(new Error("A request ID is required"))).toBe("error");
  });
});
