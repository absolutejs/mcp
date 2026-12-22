import { SQL } from "bun";
import assert from "node:assert/strict";
import {
  TOOL_LEDGER_SCHEMA_SQL,
  createPostgresToolLedger,
  type TransactionRunner,
} from "@absolutejs/reliability";
import {
  createPostgresMcpTaskStore,
  mcpPostgresSchemaSql,
  dispatchMcp,
  type McpToolResult,
  type McpServerConfig,
} from "../src/index";
const url = process.env.MCP_TOOL_TEST_DB;
if (!url?.startsWith("postgres://postgres:") || !url.includes("@127.0.0.1:"))
  throw Error("Use the disposable PostgreSQL fixture");
const pg = new SQL({ url, max: 4 });
const runner: TransactionRunner = {
  transaction: (fn) =>
    pg.begin((tx) =>
      fn({
        query: async (q, v = []) => ({ rows: await tx.unsafe(q, [...v]) }),
      }),
    ),
};
try {
  await pg.unsafe(TOOL_LEDGER_SCHEMA_SQL + mcpPostgresSchemaSql()).simple();
  const tasks = createPostgresMcpTaskStore({
    client: {
      query: async (q, v = []) => {
        const rows = await pg.unsafe(q.replaceAll("::jsonb", "::text::jsonb"), [
          ...v,
        ]);
        return { rows, rowCount: rows.length };
      },
    },
  });
  const now = new Date().toISOString();
  const task = {
    authorizationKey: "u",
    createdAt: now,
    lastUpdatedAt: now,
    status: "working" as const,
    taskId: crypto.randomUUID(),
    ttlMs: null,
  };
  await tasks.save(task);
  assert.equal(
    (
      await Promise.all(
        Array.from({ length: 8 }, () => tasks.claim(task.taskId)),
      )
    ).filter(Boolean).length,
    1,
  );
  await tasks.cancel(task.taskId);
  assert.equal((await tasks.get(task.taskId))?.cancelRequested, true);
  const next = crypto.randomUUID();
  await tasks.save({ ...task, taskId: next });
  await tasks.cancel(next);
  assert.equal(await tasks.claim(next), false);
  const files = new Map<string, McpToolResult>();
  const ledger = () =>
    createPostgresToolLedger<McpToolResult>({
      runner,
      tenant: "t",
      account: "u",
      results: {
        save: async (k, v) => {
          files.set(k, v);
        },
        load: async (k) => files.get(k)!,
      },
    });
  let sent = 0;
  const config: McpServerConfig<string> = {
    path: "/mcp",
    issuer: "https://fixture.invalid",
    serverInfo: { name: "fixture", version: "1" },
    authorize: async () => ({ ok: true, caller: "u" }),
    authorizeWrite: async () => ({
      ledger: ledger(),
      approval: {
        tenant: "t",
        account: "u",
        authorizationId: "grant",
        businessKey: "order",
        expiresAt: Date.now() + 30000,
      },
    }),
    tools: () => ({
      submit: {
        execution: "side-effect",
        description: "fixture",
        inputSchema: { type: "object" },
        handler: (_, ctx) => {
          assert(ctx.idempotencyKey);
          sent++;
          return "ok";
        },
      },
    }),
  };
  const call = async (id: number, qty = 1) =>
    (await (
      await dispatchMcp(config, "u", [], {
        id,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { name: "submit", arguments: { qty } },
      })
    ).json()) as { result: McpToolResult };
  await Promise.all(Array.from({ length: 8 }, (_, i) => call(i)));
  assert.deepEqual((await call(10)).result.content, [
    { type: "text", text: "ok" },
  ]);
  assert((await call(11, 2)).result.isError);
  assert.equal(sent, 1);
  console.log("PostgreSQL task fencing and MCP durable admission passed");
} finally {
  await pg.close();
}
