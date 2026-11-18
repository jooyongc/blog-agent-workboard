// Postgres for the test suite: one in-process PGlite database in a worker
// thread, with one schema per test environment built from the production DDL.
import fs from "node:fs";
import { runAsWorker } from "synckit";
import { PGlite } from "@electric-sql/pglite";

const ddl = fs
  .readFileSync(new URL("../supabase/blogwb.sql", import.meta.url), "utf8")
  .replace(/^notify .*$/gm, "");
let pg;
let seedSql = "";

async function database() {
  if (!pg) {
    pg = await PGlite.create();
    // The Supabase roles the DDL grants to.
    await pg.exec("create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;");
  }
  return pg;
}

runAsWorker(async (op) => {
  const db = await database();
  if (op.type === "seed") {
    seedSql = op.sql;
    return true;
  }
  if (op.type === "create") {
    await db.exec(ddl.replaceAll("blogwb", op.schema));
    await db.exec(seedSql.replaceAll("__SCHEMA__", op.schema));
    return true;
  }
  if (op.type === "exec") {
    const result = await db.query(`select public.${op.schema}_exec($1, $2) as r`, [op.q, !!op.returning]);
    return result.rows[0].r;
  }
  if (op.type === "explain") {
    // Tiny test tables always favour a sequential scan; with it disabled the plan shows whether an index can serve the query.
    await db.exec(`set search_path to ${op.schema}, public; set enable_seqscan to off;`);
    try {
      const result = await db.query("explain " + op.sql);
      return result.rows.map((row) => row["QUERY PLAN"]).join(" | ");
    } finally {
      await db.exec("reset enable_seqscan; set search_path to public;");
    }
  }
  if (op.type === "raw") {
    await db.exec(`set search_path to ${op.schema}, public; ${op.sql}; set search_path to public;`);
    return true;
  }
  throw new Error("unknown op " + op.type);
});
