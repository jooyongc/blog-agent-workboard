import { fileURLToPath } from "node:url";
import { createSyncFn } from "synckit";
import { inlineParams, literal, supabaseDatabase } from "../server/db";

type Op =
  | { type: "seed"; sql: string }
  | { type: "create"; schema: string }
  | { type: "exec"; schema: string; q: string; returning?: boolean }
  | { type: "raw"; schema: string; sql: string }
  | { type: "explain"; schema: string; sql: string };
type Result = { rows: Record<string, unknown>[]; changes: number };
const pg = createSyncFn(fileURLToPath(new URL("./pg-worker.mjs", import.meta.url))) as (op: Op) => any;

/** Tables whose rows must exist before others reference them. */
const ORDER = ["workspace_records", "workspace_budget_settings"];
/**
 * Seed every new test schema with the rows a fresh D1 database had after all
 * migrations, copied exactly as the production migration copies them.
 */
export function seedFromSqlite(tables: Record<string, Record<string, unknown>[]>) {
  const names = Object.keys(tables).sort((a, b) => {
    const ia = ORDER.indexOf(a), ib = ORDER.indexOf(b);
    return (ia < 0 ? ORDER.length : ia) - (ib < 0 ? ORDER.length : ib) || a.localeCompare(b);
  });
  const sql: string[] = [];
  for (const name of names) sql.push(`alter table __SCHEMA__.${name} disable trigger user;`);
  for (const name of names) {
    const rows = tables[name];
    if (!rows.length) continue;
    const columns = Object.keys(rows[0]);
    sql.push(
      `insert into __SCHEMA__.${name}(${columns.join(",")}) values ${rows
        .map((row) => "(" + columns.map((c) => literal(row[c])).join(",") + ")")
        .join(",")};`,
    );
  }
  for (const name of names) sql.push(`alter table __SCHEMA__.${name} enable trigger user;`);
  sql.push(
    "select setval(pg_get_serial_sequence('__SCHEMA__.workspace_records','position'), coalesce((select max(position) from __SCHEMA__.workspace_records), 0) + 1, false);",
  );
  pg({ type: "seed", sql: sql.join("\n") });
}

let schemas = 0;
/**
 * A fresh Postgres schema for one test environment. The server reaches it
 * through the production adapter and public.<schema>_exec; tests read and
 * write it synchronously through the same function.
 */
export function pgDatabase() {
  const schema = `t${++schemas}`;
  pg({ type: "create", schema });
  const exec = (q: string, returning = false): Result => pg({ type: "exec", schema, q, returning });
  const binding = supabaseDatabase("http://pglite.test", "test", async (_url, init) => {
    const { q, returning_rows } = JSON.parse(String(init.body));
    try {
      return Response.json(exec(q, returning_rows));
    } catch (e) {
      return Response.json({ message: e instanceof Error ? e.message : String(e) }, { status: 400 });
    }
  });
  const sqlite = {
    prepare(sql: string) {
      const returning = /\bRETURNING\b/i.test(sql);
      return {
        run: (...params: unknown[]) => ({ changes: exec(inlineParams(sql, params), returning).changes }),
        get: (...params: unknown[]): any => exec(inlineParams(sql, params), returning).rows[0],
        all: (...params: unknown[]): any[] => exec(inlineParams(sql, params), returning).rows,
      };
    },
    exec(sql: string) {
      pg({ type: "raw", schema, sql });
    },
    /** The Postgres plan for a query, with sequential scans disabled. */
    explain(sql: string): string {
      return pg({ type: "explain", schema, sql });
    },
  };
  return { sqlite, binding, schema };
}
