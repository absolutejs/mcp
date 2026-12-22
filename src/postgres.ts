import type { McpSessionStore, McpTask, McpTaskStore } from "./types";

export type McpSqlResult<Row> = {
  rowCount: number;
  rows: ReadonlyArray<Row>;
};

export type McpSqlClient = {
  query: <Row = Record<string, unknown>>(
    sql: string,
    parameters?: ReadonlyArray<unknown>,
  ) => Promise<McpSqlResult<Row>>;
};

const namespaceOf = (namespace: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(namespace))
    throw new Error("MCP PostgreSQL namespace must be a simple identifier");
  return namespace;
};

const legacyMcpPostgresSchemaSql = (namespace = "mcp") => {
  const ns = namespaceOf(namespace);
  return `CREATE SCHEMA IF NOT EXISTS ${ns};
CREATE TABLE IF NOT EXISTS ${ns}.tasks (
  task_id text PRIMARY KEY,
  authorization_key text NOT NULL,
  status text NOT NULL CHECK (status IN ('working','input_required','completed','failed','cancelled')),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  expires_at timestamptz,
  data jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_authorization_updated_idx ON ${ns}.tasks (authorization_key, updated_at DESC);
CREATE INDEX IF NOT EXISTS tasks_expiry_idx ON ${ns}.tasks (expires_at) WHERE expires_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS ${ns}.sessions (
  session_id text PRIMARY KEY,
  can_elicit boolean NOT NULL,
  can_elicit_url boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
ALTER TABLE ${ns}.sessions ADD COLUMN IF NOT EXISTS can_elicit_url boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON ${ns}.sessions (expires_at);`;
};

/** Immutable migration entries keep existing Agent journal digests stable. */
export const mcpPostgresMigrations = (namespace = "mcp") => [
  { id: "mcp@0.10.1", sql: legacyMcpPostgresSchemaSql(namespace) },
  {
    id: "mcp@0.17.0",
    sql: `ALTER TABLE ${namespaceOf(namespace)}.sessions ADD COLUMN IF NOT EXISTS can_render_ui boolean NOT NULL DEFAULT false;`,
  },
];
export const mcpPostgresSchemaSql = (namespace = "mcp") =>
  mcpPostgresMigrations(namespace)
    .map((entry) => entry.sql)
    .join("\n");

type TaskRow = { data: McpTask };

export const createPostgresMcpTaskStore = ({
  client,
  namespace = "mcp",
  now = () => new Date(),
}: {
  client: McpSqlClient;
  namespace?: string;
  now?: () => Date;
}): McpTaskStore => {
  const ns = namespaceOf(namespace);
  return {
    claim: async (taskId) => {
      const result = await client.query(
        `UPDATE ${ns}.tasks SET data=data || '{"started":true}'::jsonb WHERE task_id=$1 AND status='working' AND NOT (data ? 'started') AND (expires_at IS NULL OR expires_at>$2::timestamptz) RETURNING task_id`,
        [taskId, now().toISOString()],
      );
      return result.rows.length === 1;
    },
    cancel: async (taskId) => {
      const updatedAt = now().toISOString();
      await client.query(
        `UPDATE ${ns}.tasks SET status = CASE WHEN data ? 'started' THEN status ELSE 'cancelled' END, updated_at = $2::timestamptz, data = data || CASE WHEN data ? 'started' THEN '{"cancelRequested":true,"statusMessage":"Cancellation requested"}'::jsonb ELSE $3::jsonb END WHERE task_id = $1 AND status NOT IN ('cancelled','completed','failed')`,
        [
          taskId,
          updatedAt,
          JSON.stringify({ lastUpdatedAt: updatedAt, status: "cancelled" }),
        ],
      );
    },
    get: async (taskId) =>
      (
        await client.query<TaskRow>(
          `SELECT data FROM ${ns}.tasks WHERE task_id = $1 AND (expires_at IS NULL OR expires_at > $2::timestamptz)`,
          [taskId, now().toISOString()],
        )
      ).rows[0]?.data ?? null,
    list: async (authorizationKey, { limit, offset }) =>
      (
        await client.query<TaskRow>(
          `SELECT data FROM ${ns}.tasks WHERE authorization_key = $1 AND (expires_at IS NULL OR expires_at > $2::timestamptz) ORDER BY updated_at DESC LIMIT $3 OFFSET $4`,
          [authorizationKey, now().toISOString(), limit, offset],
        )
      ).rows.map((row) => row.data),
    save: async (task) => {
      const expiresAt =
        task.ttlMs === null
          ? null
          : new Date(
              new Date(task.createdAt).getTime() + task.ttlMs,
            ).toISOString();
      await client.query(
        `INSERT INTO ${ns}.tasks (task_id, authorization_key, status, created_at, updated_at, expires_at, data) VALUES ($1, $2, $3, $4::timestamptz, $5::timestamptz, $6::timestamptz, $7::jsonb) ON CONFLICT (task_id) DO NOTHING`,
        [
          task.taskId,
          task.authorizationKey,
          task.status,
          task.createdAt,
          task.lastUpdatedAt,
          expiresAt,
          JSON.stringify(task),
        ],
      );
    },
    update: async (taskId, update) => {
      const updatedAt = now().toISOString();
      const data = { ...update, lastUpdatedAt: updatedAt };
      const result = await client.query<TaskRow>(
        `UPDATE ${ns}.tasks SET status = COALESCE($2::text, status), updated_at = $3::timestamptz, data = data || $4::jsonb WHERE task_id = $1 AND status NOT IN ('cancelled','completed','failed') RETURNING data`,
        [taskId, update.status ?? null, updatedAt, JSON.stringify(data)],
      );
      if (result.rows[0] !== undefined) return result.rows[0].data;
      return (
        (
          await client.query<TaskRow>(
            `SELECT data FROM ${ns}.tasks WHERE task_id = $1`,
            [taskId],
          )
        ).rows[0]?.data ?? null
      );
    },
  };
};

export const createPostgresMcpSessionStore = ({
  client,
  namespace = "mcp",
  now = () => new Date(),
  ttlMs = 3_600_000,
}: {
  client: McpSqlClient;
  namespace?: string;
  now?: () => Date;
  ttlMs?: number;
}): McpSessionStore => {
  const ns = namespaceOf(namespace);
  return {
    create: async ({ canElicit, canElicitUrl, canRenderUi }) => {
      const id = crypto.randomUUID();
      const current = now();
      await client.query(
        `INSERT INTO ${ns}.sessions (session_id, can_elicit, can_elicit_url, created_at, last_seen_at, expires_at, can_render_ui) VALUES ($1, $2, $3, $4::timestamptz, $4::timestamptz, $5::timestamptz, $6)`,
        [
          id,
          canElicit,
          canElicitUrl ?? false,
          current.toISOString(),
          new Date(current.getTime() + ttlMs).toISOString(),
          canRenderUi ?? false,
        ],
      );
      return id;
    },
    drop: async (id) => {
      await client.query(`DELETE FROM ${ns}.sessions WHERE session_id = $1`, [
        id,
      ]);
    },
    get: async (id) => {
      const current = now();
      const result = await client.query<{
        can_elicit: boolean;
        can_elicit_url: boolean;
        can_render_ui: boolean;
      }>(
        `UPDATE ${ns}.sessions SET last_seen_at = $2::timestamptz, expires_at = $3::timestamptz WHERE session_id = $1 AND expires_at > $2::timestamptz RETURNING can_elicit, can_elicit_url, can_render_ui`,
        [
          id,
          current.toISOString(),
          new Date(current.getTime() + ttlMs).toISOString(),
        ],
      );
      const row = result.rows[0];
      return row === undefined
        ? null
        : {
            canElicit: row.can_elicit,
            canElicitUrl: row.can_elicit_url,
            canRenderUi: row.can_render_ui ?? false,
          };
    },
  };
};
