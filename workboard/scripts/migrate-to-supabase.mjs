#!/usr/bin/env node
// Move the Workboard database from Cloudflare D1 to Supabase (schema blogwb).
//
//   node workboard/scripts/migrate-to-supabase.mjs schema   create or update the blogwb schema
//   node workboard/scripts/migrate-to-supabase.mjs copy     replace blogwb data with a full D1 copy
//   node workboard/scripts/migrate-to-supabase.mjs verify   compare row counts, D1 against Supabase
//
// Reads BLOGWB_DATABASE_URL from the environment or the repository's .env.local (never printed).
// D1 is read with the logged-in wrangler CLI. Run from the repository root.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import postgres from "postgres";

const root = new URL("../../", import.meta.url);
const env = Object.fromEntries(
  fs
    .readFileSync(new URL(".env.local", root), "utf8")
    .split(/\r?\n/)
    .map((line) => line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/))
    .filter(Boolean)
    .map((m) => [m[1], m[2].trim().replace(/^["']|["']$/g, "")]),
);
// An exported BLOGWB_DATABASE_URL takes precedence over the file.
const databaseUrl = process.env.BLOGWB_DATABASE_URL || env.BLOGWB_DATABASE_URL;
if (!databaseUrl) throw new Error("BLOGWB_DATABASE_URL is empty in .env.local");
// The transaction pooler cannot keep prepared statements.
const sql = postgres(databaseUrl, { prepare: false, max: 1, onnotice: () => {}, connection: { application_name: "blogwb-migration" } });

const DATABASE = "blog-agent-workboard";
const TABLES = [
  "workspace_records", "workspace_budget_settings", "budget_settings", "ai_model_settings", "media_settings",
  "ai_runs", "login_attempts", "draft_receipts", "topic_ideas", "topic_feedback", "content_jobs",
  "scheduler_runs", "publication_receipts", "connection_tokens", "oauth_states", "media_assets",
  "site_measurements", "creative_requests", "reusable_media", "agent_workflows", "agent_steps", "media_imports",
];
const BYTEA = { media_assets: ["data"] };
const PAGE = 40;

function d1(query) {
  const out = execFileSync(
    "npx",
    ["--prefix", "workboard", "wrangler", "d1", "execute", DATABASE, "--remote", "--json", "--command", query],
    { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
  );
  const parsed = JSON.parse(out.slice(out.indexOf("[")));
  if (!parsed[0]?.success) throw new Error("D1 query failed: " + query);
  return parsed[0].results;
}
function d1Rows(table) {
  const rows = [];
  const position = table === "workspace_records" ? ",rowid AS position" : "";
  for (let offset = 0; ; offset += PAGE) {
    const page = d1(`SELECT *${position} FROM ${table} ORDER BY rowid LIMIT ${PAGE} OFFSET ${offset}`);
    for (const row of page)
      for (const column of BYTEA[table] || [])
        if (Array.isArray(row[column])) row[column] = Buffer.from(row[column]);
    rows.push(...page);
    if (page.length < PAGE) return rows;
  }
}

async function schema() {
  const ddl = fs.readFileSync(new URL("workboard/supabase/blogwb.sql", root), "utf8");
  await sql.unsafe(ddl);
  const tables = await sql`select count(*)::int as n from pg_tables where schemaname = 'blogwb'`;
  console.log(`blogwb schema ready: ${tables[0].n} tables`);
}

async function copy() {
  const data = {};
  for (const table of TABLES) {
    data[table] = d1Rows(table);
    console.log(`read  ${table.padEnd(26)} ${data[table].length}`);
  }
  await sql.begin(async (tx) => {
    await tx.unsafe("set local search_path to blogwb");
    await tx.unsafe(`truncate ${TABLES.map((t) => "blogwb." + t).join(",")} restart identity cascade`);
    for (const table of TABLES) await tx.unsafe(`alter table blogwb.${table} disable trigger user`);
    for (const table of TABLES) {
      const rows = data[table];
      for (let i = 0; i < rows.length; i += 50) {
        const batch = rows.slice(i, i + 50);
        await tx`insert into ${tx(table)} ${tx(batch, Object.keys(batch[0]))}`;
      }
      console.log(`wrote ${table.padEnd(26)} ${rows.length}`);
    }
    for (const table of TABLES) await tx.unsafe(`alter table blogwb.${table} enable trigger user`);
    await tx.unsafe(
      "select setval(pg_get_serial_sequence('blogwb.workspace_records','position'), coalesce((select max(position) from blogwb.workspace_records), 0) + 1, false)",
    );
  });
  await verify();
}

async function verify() {
  let mismatches = 0;
  for (const table of TABLES) {
    const source = d1(`SELECT COUNT(*) AS n FROM ${table}`)[0].n;
    const target = (await sql.unsafe(`select count(*)::int as n from blogwb.${table}`))[0].n;
    if (source !== target) mismatches++;
    console.log(`${source === target ? "ok  " : "DIFF"} ${table.padEnd(26)} d1=${source} supabase=${target}`);
  }
  console.log(mismatches ? `${mismatches} table(s) differ` : "all row counts match");
  if (mismatches) process.exitCode = 1;
}

const command = process.argv[2];
try {
  if (command === "schema") await schema();
  else if (command === "copy") await copy();
  else if (command === "verify") await verify();
  else throw new Error("usage: migrate-to-supabase.mjs schema|copy|verify");
} finally {
  await sql.end();
}
