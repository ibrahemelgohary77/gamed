import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema.ts";

declare global {
  var _postgresPool: Pool | undefined;
}

export const createPool = () => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool({
      host: process.env.SQL_HOST,
      user: process.env.SQL_USER,
      password: process.env.SQL_PASSWORD,
      database: process.env.SQL_DB_NAME,
      max: 10,
      connectionTimeoutMillis: 15000,
    });

    global._postgresPool.on("error", (err) => {
      console.error("Unexpected error on idle SQL pool client:", err);
    });
  }
  return global._postgresPool;
};

type DrizzleDb = ReturnType<typeof drizzle<typeof schema>>;

function createMockDb(): DrizzleDb {
  console.warn("[AI Studio] Database not connected — using mock");

  let nextUserId = 1;
  const userRows = new Map<string, { id: number; uid: string; email: string; createdAt: Date }>();
  const expenseRows = new Map<string, Record<string, unknown>>();
  const profileRows = new Map<number, Record<string, unknown>>();

  const insertImpl = (table: unknown) => ({
    values: (vals: Record<string, unknown>) => {
      const performUpsert = () => {
        if (table === schema.users) {
          const uid = String(vals.uid ?? "");
          const existing = userRows.get(uid);
          const row = existing
            ? { ...existing, email: String(vals.email ?? existing.email) }
            : { id: nextUserId++, uid, email: String(vals.email ?? "user@masrofy.app"), createdAt: new Date() };
          userRows.set(uid, row);
          return [row];
        }
        if (table === schema.expenses) {
          const id = String(vals.id ?? "");
          const row = { ...vals, createdAt: new Date() };
          expenseRows.set(id, row);
          return [row];
        }
        if (table === schema.financialProfiles) {
          const userId = Number(vals.userId ?? 0);
          const row = { id: userId, ...vals, updatedAt: new Date() };
          profileRows.set(userId, row);
          return [row];
        }
        return [vals];
      };

      const chain = {
        onConflictDoUpdate: (_opts?: unknown) => ({
          returning: async () => performUpsert(),
          then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
            Promise.resolve(performUpsert()).then(resolve, reject),
        }),
        returning: async () => performUpsert(),
        then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
          Promise.resolve(performUpsert()).then(resolve, reject),
      };
      return chain;
    },
  });

  const selectImpl = () => ({
    from: (table: unknown) => {
      const getRows = () => {
        if (table === schema.users) return Array.from(userRows.values());
        if (table === schema.expenses) return Array.from(expenseRows.values());
        if (table === schema.financialProfiles) return Array.from(profileRows.values());
        return [];
      };
      return {
        where: async (_cond?: unknown) => getRows(),
        then: (resolve: (v: unknown) => void, reject?: (e: unknown) => void) =>
          Promise.resolve(getRows()).then(resolve, reject),
      };
    },
  });

  const noOp = {
    findMany: async () => [],
    findFirst: async () => null,
    findUnique: async () => null,
    create: async (d: { data?: unknown }) => d?.data ?? {},
    update: async (d: { data?: unknown }) => d?.data ?? {},
    delete: async () => ({}),
  };

  return new Proxy(
    {
      insert: insertImpl,
      select: selectImpl,
      query: new Proxy({}, { get: () => noOp }),
    },
    {
      get(target, prop) {
        if (prop in target) {
          return (target as Record<PropertyKey, unknown>)[prop];
        }
        return async () => [];
      },
    },
  ) as unknown as DrizzleDb;
}

let db: DrizzleDb;
try {
  if (!process.env.SQL_HOST || !process.env.SQL_DB_NAME) {
    throw new Error("Cloud SQL environment variables not configured");
  }
  const pool = createPool();
  db = drizzle(pool, { schema });
} catch {
  db = createMockDb();
}

export { db };
