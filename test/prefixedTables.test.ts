import { expect, test } from "bun:test";
import { createPostgresMcpSessionStore, mcpPostgresSchemaSql } from "../src";
import { queryClientOf, withTenantDatabase } from "./tenantDatabase";

const databaseUrl = process.env.DATABASE_URL;
const namespace = { prefix: "app_mcp" };

test.skipIf(!databaseUrl)(
  "an app that may not create schemas keeps its sessions under a prefix",
  () =>
    withTenantDatabase(databaseUrl!, async (sql) => {
      const schema = mcpPostgresSchemaSql(namespace);
      expect(schema).not.toContain("CREATE SCHEMA");
      await sql.unsafe(schema);
      await sql.unsafe(schema);
      const store = createPostgresMcpSessionStore({
        client: queryClientOf(sql),
        namespace,
      });
      const id = await store.create({ canElicit: true });
      expect((await store.get(id))?.canElicit).toBe(true);
      await store.drop(id);
      expect(await store.get(id)).toBeNull();
    }),
);
