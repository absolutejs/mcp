import { test, expect } from "bun:test";
import { dispatchMcp, MCP_LATEST_PROTOCOL_VERSION } from "../src/dispatch";
import { createMemoryMcpTaskStore } from "../src/tasks";
import { createMcpClient } from "../src/client";
const fixture = () => {
  const store = createMemoryMcpTaskStore();
  let count = 0;
  let started = Promise.withResolvers<void>();
  let stop = Promise.withResolvers<void>();
  const config = {
    serverInfo: { name: "fixture", version: "1" },
    tools: () => ({
      write: {
        description: "fixture",
        execution: "side-effect",
        inputSchema: {
          type: "object",
          required: ["key"],
          properties: { key: { type: "string" } },
        },
        taskSupport: "optional",
        handler: async (v, c) => {
          count++;
          started.resolve();
          if (v.key === "wait") {
            await new Promise((resolve) =>
              c.signal.addEventListener("abort", resolve, { once: true }),
            );
            stop.resolve();
            throw Error("PRIVATE");
          }
          return "verified";
        },
      },
    }),
    authorizeWrite: async () => ({
      approval: {
        businessKey: "k",
        authorizationId: "g",
        tenant: "t",
        account: "a",
        expiresAt: Date.now() + 5000,
      },
      ledger: { durable: true, execute: (_, run) => run("id") },
    }),
    tasks: { store, authorizationKey: () => "user", shouldCreate: () => false },
  };
  const dispatch = async (params, signal?, method = "tools/call") =>
    (
      await dispatchMcp(
        config,
        "u",
        [],
        { jsonrpc: "2.0", id: 1, method, params },
        { protocolVersion: MCP_LATEST_PROTOCOL_VERSION, requestSignal: signal },
      )
    ).json();
  return {
    config,
    dispatch,
    store,
    count: () => count,
    started: started.promise,
    stopped: stop.promise,
  };
};
test("reject missing policy, invalid inputs and pre-cancelled calls", async () => {
  const f = fixture();
  const params = { name: "write", arguments: { key: "x" } };
  await f.dispatch({ ...params, arguments: {} });
  await f.dispatch(params, AbortSignal.abort());
  delete f.config.authorizeWrite;
  await f.dispatch(params);
  expect(f.count()).toBe(0);
});
for (const running of [false, true])
  test("task cancellation after start = " + running, async () => {
    const f = fixture();
    const { result } = await f.dispatch({
      name: "write",
      arguments: { key: "wait" },
      task: {},
    });
    const { taskId } = result.task;
    if (running) await f.started;
    await f.dispatch({ taskId }, undefined, "tasks/cancel");
    if (running) await f.stopped;
    await Bun.sleep(20);
    const row = await f.store.get(taskId);
    expect(row?.status).toBe(running ? "working" : "cancelled");
    expect(!!row?.reviewRequired).toBe(running);
    expect(f.count()).toBe(running ? 1 : 0);
    expect(JSON.stringify(row)).not.toContain("PRIVATE");
  });
for (const mode of [
  "wrong-id",
  "malformed",
  "refresh",
  "cap",
  "error",
  "policy",
  "incomplete",
])
  test("client rejects " + mode, async () => {
    let sent = 0,
      reads = 0,
      cancelled = false;
    const client = createMcpClient({
      url: "https://fixture.invalid/mcp",
      authorizeTool:
        mode === "policy"
          ? undefined
          : async () => ({ execution: "read-only" }),
      authorization: { headers: () => ({}), onUnauthorized: () => true },
      maxResponseBytes: mode === "cap" ? 64 : 1024,
      request: async (_, opts) => {
        sent++;
        if (mode === "refresh") return new Response(null, { status: 401 });
        if (mode === "incomplete")
          return new Response(
            'data: {"id":1,"jsonrpc":"2.0","result":{"content":[]}}',
            { headers: { "content-type": "text/event-stream" } },
          );
        if (mode === "cap")
          return new Response(
            new ReadableStream({
              pull(c) {
                if (reads++ < 8) c.enqueue(new Uint8Array(128));
                else c.close();
              },
              cancel() {
                cancelled = true;
              },
            }),
          );
        return Response.json({
          jsonrpc: "2.0",
          id: mode === "wrong-id" ? 999 : JSON.parse(opts.body).id,
          ...(mode === "error"
            ? { error: { code: -1, message: "PRIVATE" } }
            : {
                result:
                  mode === "malformed"
                    ? {}
                    : { content: [{ type: "text", text: "ok" }] },
              }),
        });
      },
    });
    const outcome = await client.callTool("send").catch((e) => e);
    expect(outcome).toBeInstanceOf(Error);
    expect(outcome.message).not.toContain("PRIVATE");
    expect(sent).toBe(mode === "policy" ? 0 : 1);
    if (mode === "cap") {
      expect(cancelled).toBe(true);
      expect(reads).toBeLessThan(8);
    }
  });
