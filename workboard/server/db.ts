import type { Env } from "./env";
import { HttpError } from "./http";
/**
 * The Workboard database on Supabase Postgres (schema blogwb), behind the same
 * prepare/bind/first/all/run shape the server used with D1. Every statement is
 * one service-role call to public.blogwb_exec; bound values are inlined as
 * escaped literals because that RPC takes a single statement text.
 */
type Call = (url: string, init: RequestInit) => Promise<Response>;
type Result = { rows: Record<string, unknown>[]; changes: number };
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
/** A value as a Postgres literal. Booleans become 1/0 as they did in D1's integer columns. */
export function literal(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new HttpError(500, "DB 값이 숫자가 아닙니다.");
    return value < 0 ? `(${value})` : String(value);
  }
  if (typeof value === "bigint") return value < 0n ? `(${value})` : value.toString();
  if (typeof value === "boolean") return value ? "1" : "0";
  if (value instanceof ArrayBuffer) return `'\\x${hex(new Uint8Array(value))}'::bytea`;
  if (ArrayBuffer.isView(value))
    return `'\\x${hex(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))}'::bytea`;
  // standard_conforming_strings is on: only the quote needs doubling. NUL cannot be stored in text.
  return "'" + String(value).replace(/\u0000/g, "").replace(/'/g, "''") + "'";
}
/** Replace each ? placeholder outside quoted text with its literal. */
export function inlineParams(sql: string, params: unknown[]): string {
  let out = "",
    next = 0,
    quote = "";
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote) {
      out += ch;
      if (ch === quote) {
        if (sql[i + 1] === quote) out += sql[++i];
        else quote = "";
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
    } else if (ch === "?") {
      if (next >= params.length) throw new HttpError(500, "DB 쿼리 인자가 부족합니다.");
      out += literal(params[next++]);
    } else out += ch;
  }
  if (next !== params.length) throw new HttpError(500, "DB 쿼리 인자 수가 맞지 않습니다.");
  return out;
}
const READ = /^\s*(select|with)\b/i;
/**
 * Auth headers for a Supabase key. A new sb_secret_/sb_publishable_ key goes in
 * apikey only (the gateway rejects it as a bearer); a legacy JWT key is also the bearer.
 */
export function supabaseKeyHeaders(key: string): Record<string, string> {
  return { apikey: key, ...(key.startsWith("sb_") ? {} : { Authorization: "Bearer " + key }) };
}
/** Storage origin of the Supabase project before the 2026-12 Seoul move; older rows still link to it. */
export const LEGACY_SUPABASE_ORIGIN = "https://agkkvtfwqmzgbrqhvohs.supabase.co";
export function supabaseDatabase(url: string, key: string, call: Call = (u, i) => fetch(u, i)): D1Database {
  const endpoint = url.replace(/\/$/, "") + "/rest/v1/rpc/blogwb_exec";
  async function execute(sql: string, params: unknown[]): Promise<Result> {
    const q = inlineParams(sql, params);
    const body = JSON.stringify({ q, returning_rows: /\bRETURNING\b/i.test(sql) });
    // A read may be repeated once after a network or gateway failure; a write never is.
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await call(endpoint, {
          method: "POST",
          headers: { ...supabaseKeyHeaders(key), "Content-Type": "application/json" },
          body,
          signal: AbortSignal.timeout(25000),
        });
      } catch (e) {
        if (attempt === 0 && READ.test(sql)) continue;
        throw new HttpError(503, "DB 연결에 실패했습니다: " + String(e instanceof Error ? e.message : e).slice(0, 120));
      }
      if (response.ok) return (await response.json()) as Result;
      if (attempt === 0 && READ.test(sql) && [502, 503, 504].includes(response.status)) continue;
      const detail = (await response.json().catch(() => null)) as { message?: string; code?: string } | null;
      // The message carries trigger reasons such as monthly_budget_exceeded, which callers inspect.
      throw new Error(`DB_ERROR ${response.status}${detail?.code ? " " + detail.code : ""}: ${detail?.message ?? "요청을 처리하지 못했습니다."}`);
    }
  }
  function statement(sql: string, params: unknown[] = []) {
    return {
      bind: (...values: unknown[]) => statement(sql, values),
      async first<T = Record<string, unknown>>(column?: string): Promise<T | null> {
        const row = (await execute(sql, params)).rows[0];
        if (!row) return null;
        return (column ? row[column] : row) as T;
      },
      async all<T = Record<string, unknown>>() {
        const result = await execute(sql, params);
        return { results: result.rows as T[], success: true, meta: { changes: result.changes } };
      },
      async run() {
        const result = await execute(sql, params);
        return { results: result.rows, success: true, meta: { changes: result.changes } };
      },
    };
  }
  return { prepare: (sql: string) => statement(sql) } as unknown as D1Database;
}
/** The database every request uses: Supabase, unless a test supplied its own. */
export function withDatabase(env: Env): Env {
  if (env.WORKBOARD_DB) return env;
  if (!env.BLOGWB_SUPABASE_URL || !env.BLOGWB_SUPABASE_SERVICE_ROLE_KEY) return env;
  return {
    ...env,
    WORKBOARD_DB: supabaseDatabase(String(env.BLOGWB_SUPABASE_URL), String(env.BLOGWB_SUPABASE_SERVICE_ROLE_KEY)),
  };
}
