import {illustrate} from "../server/media";
import {mediaBrief,imageRequestId,mediaSearchQuery} from "../server/media-brief";
import {normalizeMarkdownSpacing} from "../shared/markdown-spacing";
import {nextWake,recoveryAction,controlRoom} from "../server/control-room";
import {editUnderSupervision,applyEditorialPatch,supervise} from "../server/supervisor";
import {expireLeases,classifyMessage,planAutoRetry,AUTO_RETRY_LIMIT} from "../server/harness";
import {boostedTokens} from "../server/model";
import {convertExhaustedResearch} from "../server/supervisor";
import {planFinalCorrection} from "../server/supervisor";
import {ImageCandidatesRejected,planMediaRecovery,recoveryScene,recordMediaResourceWait,planMediaRepair,planOperatorMediaRound,imageFraming} from "../server/media-recovery";
import {ProviderWait} from "../server/model";
import {researchSearchQueries,topicSourceFilter,assertTopicEvidence} from "../server/strategy";
import {applyModelSettings,saveModels} from "../server/model-settings";
import {importLicensedMedia} from "../server/media-import";
import {generatedPhoto,reviewPhoto,imageCost,assertReviewedPhotos,NoImageReturned,imageModelFor} from "../server/generated-media";
import { test } from "node:test";
import { parseGemini } from "../server/gemini";
import { workerModel, reviewModel, editorModel } from "../server/model";
import { getPosts } from "../server/content";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pgDatabase, seedFromSqlite } from "./pg";
import { inlineParams, supabaseDatabase } from "../server/db";
import { makeSession, verifySession } from "../server/auth";
import { onRequest } from "../server/router";
import { renderMarkdown, draftPayload, validateDraft } from "../server/content";
import { CATALOG, getWorkspace } from "../shared/catalog";
import type { Env } from "../server/env";
import type { DraftInput } from "../shared/types";
import { DEFAULT_MEDIA_SETTINGS, type MediaSettings } from "../shared/media-policy";
import { mediaSettings, saveMediaSettings, normalizeMediaSettings } from "../server/media-settings";
import { commonsCandidate } from "../server/commons";
import { articleUrl, workspace } from "../server/registry";
import { quality, extractFaq, schema } from "../server/seo";
import { googleCredentials } from "../server/oauth";
import { publishJob } from "../server/publication";
import { prepareForReview, validateSupervision, articleFingerprint, SUPERVISOR_MODEL } from "../server/supervisor";
import { modelJson, BudgetWait, budgetReset } from "../server/model";
import {
  advanceHarness,
  enqueueApproved,
  canRepairAgain,
  planRepair,
  recoverWorkflows,
} from "../server/harness";
import { approvedMedia, koreanMedia, stockPhotos, insertStockPhotos, tagMatches } from "../server/media";
import { creativeAsset, PendingMedia } from "../server/firefly";
import { verifyGenerated } from "../server/automation";
import { plainEvidence, reconcileSources } from "../server/strategy";
/** A fresh D1 database after every migration, the source of each test schema's seed rows. */
function sqliteSeed() {
  const d = new DatabaseSync(":memory:");
  for (const name of fs.readdirSync(new URL("../migrations/", import.meta.url)).filter((f) => f.endsWith(".sql")).sort())
    d.exec(fs.readFileSync(new URL("../migrations/" + name, import.meta.url), "utf8"));
  d.exec("UPDATE workspace_budget_settings SET monthly=10,weekly=2,article=0.5,revision=1 WHERE site_id<>'workboard-diagnostic'");
  // Earlier tests describe the generate-only pipeline; Claude-first defaults are covered by their own tests.
  d.exec(`INSERT INTO media_settings(id,sources,art_direction,image_model,corrective_image_model,updated_at) VALUES(1,'["generate"]',0,'gemini-3.1-flash-image','gemini-3.1-flash-image','now')`);
  const tables: Record<string, Record<string, unknown>[]> = {};
  for (const { name } of d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'d1_migrations'").all() as { name: string }[])
    tables[name] = d.prepare(name === "workspace_records" ? `SELECT *,rowid AS position FROM ${name}` : `SELECT * FROM ${name}`).all() as Record<string, unknown>[];
  return tables;
}
seedFromSqlite(sqliteSeed());
function db() {
  return pgDatabase();
}
const LEGACY_MEDIA: MediaSettings = { sources: ["generate"], art_direction: false, image_model: "gemini-3.1-flash-image", corrective_image_model: "gemini-3.1-flash-image" };
function environment() {
  const d = db();
  const env: Env = {
    WORKBOARD_DB: d.binding,
    DASHBOARD_PASSWORD: "test-password",
    DASHBOARD_SESSION_SECRET: "test-session-secret-at-least-32-chars",
    AI_ENABLED: "true",
    NATIVE_BLOG_SUPABASE_URL: "https://dhdjuldbdzbeddsggroh.supabase.co",
    MEDIA_SETTINGS: LEGACY_MEDIA,
  };
  return { d, env };
}
async function request(
  path: string,
  env: Env,
  options: RequestInit = {},
  logged = true,
) {
  const session = logged ? await makeSession(env.DASHBOARD_SESSION_SECRET) : "";
  return onRequest({
    request: new Request("https://test.pages.dev/api/" + path, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        ...(session ? { Cookie: "workboard_session=" + session } : {}),
        ...options.headers,
      },
    }),
    env,
    waitUntil: () => {},
  });
}
test("catalog excludes retired ASTY and preserves independently authored Blogger languages", () => {
  assert.deepEqual(
    CATALOG.map((w) => w.site_id),
    ["korea-buy-list", "koreabylocal", "koreadecode"],
  );
  assert.deepEqual(getWorkspace("korea-buy-list").languages, ["en", "ja"]);
  assert.throws(() => getWorkspace("../asty-cabin"));
});
test("session is signed, expires and rejects tampering", async () => {
  const secret = "test-session-secret-at-least-32-chars";
  const token = await makeSession(secret, 100000);
  assert.ok(!token.includes(secret));
  assert.equal(await verifySession(token, secret, 100001), true);
  assert.equal(await verifySession(token, secret, 700000000), false);
  assert.equal(await verifySession(token + "x", secret, 100001), false);
  assert.equal(await verifySession(secret, secret), false);
});
test("workspace API and active selection use the same complete catalog", async () => {
  const { env } = environment();
  const res = await request("workspaces", env);
  const j = (await res.json()) as { workspaces: unknown[] };
  assert.equal(j.workspaces.length, 3);
  const select = await request("workspaces/active", env, {
    method: "POST",
    body: JSON.stringify({ site_id: "koreadecode" }),
  });
  assert.equal(select.status, 200);
  assert.match(
    select.headers.get("set-cookie") ?? "",
    /active_workspace_id=koreadecode/,
  );
  const invalid = await request("workspaces/active", env, {
    method: "POST",
    body: JSON.stringify({ site_id: "not-registered" }),
  });
  assert.equal(invalid.status, 404);
});
test("custom workspace persists and native article URLs follow each site's route", async () => {
  const { env } = environment();
  const next = structuredClone(getWorkspace("koreabylocal"));
  next.site_id = "my-new-site";
  next.name = "My New Site";
  next.site_url = "https://new.example.com";
  next.admin_url = "https://new.example.com/admin";
  next.site_url_env = "MY_NEW_SITE_URL";
  next.article_path = "/stories/{slug}";
  const created = await request("workspaces", env, {
    method: "POST",
    body: JSON.stringify(next),
  });
  assert.equal(created.status, 201);
  assert.equal(
    articleUrl(await workspace(env, "my-new-site"), "a-guide"),
    "https://new.example.com/stories/a-guide",
  );
  assert.equal(
    articleUrl(await workspace(env, "koreabylocal"), "a-guide"),
    "https://koreabylocal.com/guidebook/a-guide",
  );
  assert.equal(
    articleUrl(await workspace(env, "koreadecode"), "a-guide"),
    "https://koreadecode.com/blog/a-guide",
  );
  assert.equal(
    articleUrl(await workspace(env, "koreadecode"), "-legacy-slug-"),
    "https://koreadecode.com/blog/-legacy-slug-",
  );
  next.article_path = "https://other.example.com/{slug}";
  assert.equal(
    (
      await request("workspaces", env, {
        method: "PUT",
        body: JSON.stringify(next),
      })
    ).status,
    400,
  );
});
test("scheduler requires its own bearer token and its check never advances schedules", async () => {
  const { env, d } = environment();
  env.SCHEDULER_TOKEN = "a-long-secret-for-scheduler";
  const w = structuredClone(getWorkspace("koreabylocal"));
  w.schedule.enabled = true;
  w.schedule.next_run = "2020-01-01T00:00:00.000Z";
  d.sqlite
    .prepare("UPDATE workspace_records SET config_json=? WHERE site_id=?")
    .run(JSON.stringify(w), w.site_id);
  const before = d.sqlite
    .prepare("SELECT config_json FROM workspace_records WHERE site_id=?")
    .get(w.site_id);
  assert.equal(
    (
      await request(
        "internal/scheduler",
        env,
        { method: "POST", body: "{}" },
        false,
      )
    ).status,
    401,
  );
  const res = await request(
    "internal/scheduler",
    env,
    {
      method: "POST",
      headers: { Authorization: "Bearer " + env.SCHEDULER_TOKEN },
      body: '{"dry_run":true}',
    },
    false,
  );
  assert.equal(res.status, 200);
  const data = (await res.json()) as { due: { site_id: string }[] };
  assert.ok(data.due.some((x) => x.site_id === w.site_id));
  assert.deepEqual(
    d.sqlite
      .prepare("SELECT config_json FROM workspace_records WHERE site_id=?")
      .get(w.site_id),
    before,
  );
});
test("FAQ schema reflects visible answers and images do not count as cited sources", () => {
  const w = getWorkspace("koreabylocal");
  const a = {
    title: "What is Seoul local culture?",
    meta_description: "A practical answer.",
    tags: [],
    primary_keyword: "Seoul local culture",
    content_md:
      "## Quick Answer\n" +
      Array(45).fill("Seoul culture is shared through daily walks.").join(" ") +
      "\n\n## What is local culture?\nIt is everyday life in Seoul.\n\n## How can visitors plan?\nUse official guides.\n\n## Where can travelers start?\nRead local maps.\n\n**Q: What is culture?**\nA: Everyday shared practice.\n\n**Q: How can I learn?**\nA: Read local guides.\n\n**Q: Where can I go?**\nA: Seoul.\n\nLast updated: 2026-10-05\n\n![Picture](https://example.com/image.jpg)",
  };
  const result = quality(a, w, "en");
  assert.ok(result.issues.some((i) => i.includes("출처")));
  const faq = extractFaq(a.content_md);
  const data = schema(
    w,
    a,
    "en",
    "https://koreabylocal.com/guidebook/test",
    "2026-10-05T00:00:00Z",
  );
  const faqSchema = data.find((x) => x["@type"] === "FAQPage") as {
    mainEntity: { name: string }[];
  };
  assert.deepEqual(
    faqSchema.mainEntity.map((x) => x.name),
    faq.map((x) => x.question),
  );
});
test("plain Q/A paragraphs from a generated article remain visible FAQ data", () => {
  const text =
    "## FAQs\n\nQ: What is banchan?\n\nA: Shared side dishes.\n\nQ: Can I ask for more?\n\nA: Ask the restaurant politely.\n\nQ: Where are chopsticks placed?\n\nA: Beside the spoon.\n\nLast updated: 2026-10-05";
  assert.deepEqual(extractFaq(text), [
    { question: "What is banchan?", answer: "Shared side dishes." },
    { question: "Can I ask for more?", answer: "Ask the restaurant politely." },
    { question: "Where are chopsticks placed?", answer: "Beside the spoon." },
  ]);
});
test("private APIs require a session and block cross-origin mutation", async () => {
  const { env } = environment();
  assert.equal((await request("workspaces", env, {}, false)).status, 401);
  assert.equal(
    (
      await request("workspaces/active", env, {
        method: "POST",
        headers: { Origin: "https://attacker.test" },
        body: JSON.stringify({ site_id: "koreadecode" }),
      })
    ).status,
    403,
  );
});
test("login succeeds with valid credentials and rejects wrong password", async () => {
  const { env } = environment();
  const wrong = await request(
    "auth/login",
    env,
    { method: "POST", body: JSON.stringify({ password: "wrong" }) },
    false,
  );
  assert.equal(wrong.status, 401);
  const good = await request(
    "auth/login",
    env,
    { method: "POST", body: JSON.stringify({ password: "test-password" }) },
    false,
  );
  assert.equal(good.status, 200);
  assert.match(good.headers.get("set-cookie") ?? "", /HttpOnly/);
  assert.match(good.headers.get("set-cookie") ?? "", /Secure/);
});
test("login attempts are rate limited", async () => {
  const { env } = environment();
  for (let i = 0; i < 10; i++)
    await request(
      "auth/login",
      env,
      { method: "POST", body: '{"password":"wrong"}' },
      false,
    );
  assert.equal(
    (
      await request(
        "auth/login",
        env,
        { method: "POST", body: '{"password":"wrong"}' },
        false,
      )
    ).status,
    429,
  );
});
test("untrusted markdown cannot produce executable HTML or unsafe links", () => {
  const html = renderMarkdown(
    "<script>alert(1)</script>\n\n[unsafe](javascript:alert%281%29)\n\n![bad](javascript:test)\n\n[safe](https://example.com)",
  );
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes('href="javascript:'));
  assert.ok(!html.includes('src="javascript:'));
  assert.ok(html.includes('href="https://example.com"'));
});
function draft(site_id = "koreabylocal"): DraftInput {
  return {
    request_id: "test-id",
    site_id,
    slug: "test-article",
    category:
      site_id === "koreabylocal"
        ? "NEWS"
        : site_id === "koreadecode"
          ? "News"
          : "practical",
    reviewed: true,
    translations: {
      en: {
        title: "Test Article",
        meta_description: "Test description",
        tags: [],
        content_md:
          "A reviewed draft article with a sufficiently detailed paragraph for the integration test.",
      },
    },
  };
}
test("draft payloads target the actual native schemas and stay private", () => {
  const input = draft();
  const w = validateDraft(input, getWorkspace(input.site_id));
  const payload = draftPayload(w, input);
  assert.equal(payload.status, "draft");
  assert.equal(
    "published_at" in payload ? payload.published_at : "missing",
    null,
  );
  const other = draft("koreadecode");
  assert.equal(
    draftPayload(validateDraft(other, getWorkspace(other.site_id)), other)
      .status,
    "draft",
  );
  assert.ok("writer_name" in draftPayload(getWorkspace("koreadecode"), other));
  assert.throws(() =>
    validateDraft({ ...input, reviewed: false }, getWorkspace(input.site_id)),
  );
  assert.throws(() =>
    validateDraft({ ...input, slug: "../bad" }, getWorkspace(input.site_id)),
  );
});
test("Blogger requires both independently written language drafts", async () => {
  const { env } = environment();
  const input = draft("korea-buy-list");
  const r = await request("content/draft", env, {
    method: "POST",
    body: JSON.stringify(input),
  });
  assert.equal(r.status, 400);
  input.translations.ja = {
    ...input.translations.en,
    title: "日本語の別記事",
    content_md:
      "日本語の読者に向けて独立した調査から書いた文章です。単純な英語からの機械翻訳ではありません。資料を確認してから読者に役立つ情報を記述します。",
  };
  const res = await request("content/draft", env, {
    method: "POST",
    body: JSON.stringify(input),
  });
  assert.equal(res.status, 200);
  const j = (await res.json()) as {
    mode: string;
    bundle: { translations: Record<string, unknown> };
  };
  assert.equal(j.mode, "export");
  assert.deepEqual(Object.keys(j.bundle.translations), ["en", "ja"]);
});
test("D1 transaction guard enforces article, week and month caps", () => {
  const { sqlite } = db();
  const insert = sqlite.prepare(
    "INSERT INTO ai_runs(id,article_key,month,week,reserved,status,created_at) VALUES(?,?,?,?,?,?,?)",
  );
  insert.run("a", "koreabylocal/article", "2026-10", "week", 0.4, "running", "date");
  assert.throws(
    () => insert.run("b", "koreabylocal/article", "2026-10", "week", 0.2, "running", "date"),
    /article_budget/,
  );
  for (let i = 0; i < 3; i++)
    insert.run(
      "week-" + i,
      "koreabylocal/other-" + i,
      "2026-10",
      "week",
      0.5,
      "running",
      "date",
    );
  assert.throws(
    () =>
      insert.run(
        "week-over",
        "koreabylocal/other-last",
        "2026-10",
        "week",
        0.2,
        "running",
        "date",
      ),
    /weekly_budget/,
  );
  for (let i = 0; i < 16; i++)
    insert.run(
      "month-" + i,
      "koreabylocal/m-" + i,
      "2026-10",
      "other-week-" + i,
      0.5,
      "running",
      "date",
    );
  assert.throws(
    () =>
      insert.run(
        "month-over",
        "koreabylocal/fresh",
        "2026-10",
        "fresh-week",
        0.2,
        "running",
        "date",
      ),
    /monthly_budget/,
  );
});
test("retired ASTY cannot be reconnected or dispatched", async () => {
  const { env } = environment();
  const r = await request("workspaces/active", env, {
    method: "POST",
    body: JSON.stringify({ site_id: "asty-cabin" }),
  });
  assert.equal(r.status, 404);
  const old = await request("pipeline", env, { method: "POST", body: "{}" });
  assert.equal(old.status, 404);
});
test("repeat draft submission cannot duplicate remote content", async () => {
  const { env } = environment();
  env.NATIVE_BLOG_SUPABASE_KEY = "mock";
  const old = globalThis.fetch;
  let writes = 0;
  globalThis.fetch = async (_url, init) => {
    if (init?.method === "POST") {
      writes++;
      return new Response('[{"id":12,"slug":"test-article"}]', { status: 201 });
    }
    return new Response("[]");
  };
  try {
    const input = draft();
    assert.equal(
      (
        await request("content/draft", env, {
          method: "POST",
          body: JSON.stringify(input),
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await request("content/draft", env, {
          method: "POST",
          body: JSON.stringify(input),
        })
      ).status,
      200,
    );
    assert.equal(writes, 1);
    input.translations.en.title = "Changed";
    assert.equal(
      (
        await request("content/draft", env, {
          method: "POST",
          body: JSON.stringify(input),
        })
      ).status,
      409,
    );
  } finally {
    globalThis.fetch = old;
  }
});

test("ASTY content endpoints reject removed workspaces", async () => {
  const { env } = environment();
  const r = await request("content/generate", env, {
    method: "POST",
    body: JSON.stringify({ site_id: "asty-cabin" }),
  });
  assert.equal(r.status, 404);
});
test("native publication creates a draft, then publishes at its real canonical path", async () => {
  const { env } = environment();
  env.NATIVE_BLOG_SUPABASE_KEY = "mock-secret";
  const old = globalThis.fetch;
  const calls: { method: string; url: string; body: string }[] = [];
  let row:any=null;
  globalThis.fetch = async (url, init) => {
    calls.push({
      method: init?.method ?? "GET",
      url: String(url),
      body: String(init?.body ?? ""),
    });
    if(init?.method==="POST") {row={...JSON.parse(String(init.body)),id:42,updated_at:"2026-10-06T00:00:00Z"};return Response.json([row],{status:201});}
    if(init?.method==="PATCH") {row={...row,...JSON.parse(String(init.body))};return Response.json([row]);}
    return Response.json(row?[row]:[]);
  };
  try {
    const result = await publishJob(
      env,
      getWorkspace("koreabylocal"),
      "native-job-1",
      draft(),
      "publish",
    );
    assert.equal(result.mode, "publish");
    assert.equal(calls.filter((c) => c.method === "POST").length, 1);
    const patch = calls.find((c) => c.method === "PATCH");
    assert.ok(patch);
    assert.match(
      calls.find(c=>c.method==="POST")!.body,
      /https:\/\/koreabylocal\.com\/guidebook\/test-article/,
    );
    assert.equal(JSON.parse(patch.body).status, "published");
    assert.ok(patch.url.includes("status=eq.draft"));
  } finally {
    globalThis.fetch = old;
  }
});
test("uncertain Blogger second-draft response does not create duplicate posts on replay", async () => {
  const { env } = environment();
  env.BLOGGER_ACCESS_TOKEN = "mock-token";
  const input = draft("korea-buy-list");
  input.translations.ja = {
    ...input.translations.en,
    title: "日本語の記事",
    content_md:
      "日本語で書いた独立した記事の本文です。読者が日本から韓国を訪れる場合の情報を明確に説明します。",
  };
  const old = globalThis.fetch;
  let creates = 0;
  globalThis.fetch = async (_url, init) => {
    if (init?.method === "POST") {
      creates++;
      if (creates === 2) return new Response("temporary", { status: 502 });
      return Response.json({
        id: "post-en",
        url: "https://koreabuylist.blogspot.com/2026/10/test.html",
      });
    }
    throw Error("No other remote call expected");
  };
  try {
    await assert.rejects(
      publishJob(
        env,
        getWorkspace("korea-buy-list"),
        "blogger-job-1",
        input,
        "publish",
      ),
    );
    await assert.rejects(
      publishJob(
        env,
        getWorkspace("korea-buy-list"),
        "blogger-job-1",
        input,
        "publish",
      ),
      /이전 전송 결과가 불명확/,
    );
    assert.equal(creates, 2);
  } finally {
    globalThis.fetch = old;
  }
});

test("director feedback is persisted separately for each workspace", async () => {
  const { env, d } = environment();
  const result = await request("topics/feedback", env, {
    method: "POST",
    body: JSON.stringify({
      site_id: "koreadecode",
      title: "Culture explained",
      rating: -1,
      context: { category: "Culture" },
    }),
  });
  assert.equal(result.status, 201);
  const rows = d.sqlite
    .prepare("SELECT site_id,rating FROM topic_feedback")
    .all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].site_id, "koreadecode");
  assert.equal(rows[0].rating, -1);
  const invalid = await request("topics/feedback", env, {
    method: "POST",
    body: JSON.stringify({ site_id: "koreadecode", title: "test", rating: 0 }),
  });
  assert.equal(invalid.status, 400);
});

test("approval creates one durable agent workflow and no unapproved workflows", async () => {
  const { env, d } = environment();
  d.sqlite
    .prepare(
      "INSERT INTO topic_ideas(id,site_id,title,category,note,status,brief_json,created_at) VALUES(?,?,?,?,?,?,?,?)",
    )
    .run(
      "approval-id",
      "koreadecode",
      "Korean food customs",
      "K-Food",
      "",
      "approved",
      "{}",
      new Date().toISOString(),
    );
  await Promise.all([enqueueApproved(env), enqueueApproved(env)]);
  assert.equal(
    d.sqlite.prepare("SELECT COUNT(*) n FROM agent_workflows").get()?.n,
    1,
  );
  assert.equal(
    d.sqlite.prepare("SELECT COUNT(*) n FROM content_jobs").get()?.n,
    1,
  );
  assert.equal(
    d.sqlite.prepare("SELECT stage FROM agent_workflows").get()?.stage,
    "researcher",
  );
});
test("stock photos retain license evidence and are distributed without repeat insertion", () => {
  const article = {
    title: "Korean food",
    meta_description: "A food guide",
    tags: [],
    content_md:
      "## Quick Answer\nIntro\n## What is it?\nFirst\n## How does it work?\nSecond\n## Why?\nThird",
  };
  const photos = [1, 2].map((i) => ({
    id: String(i),
    provider: "Pexels" as const,
    url: `https://images.pexels.com/photos/${i}/photo.jpeg`,
    page: `https://www.pexels.com/photo/${i}/`,
    photographer: "Photo author",
    photographer_url: "https://www.pexels.com/@author/",
    alt: "Food photograph",
    license_url: "https://www.pexels.com/license/",
  }));
  const result = insertStockPhotos(article, photos);
  assert.equal(result.images?.length, 2);
  assert.equal((result.content_md.match(/!\[/g) || []).length, 2);
  assert.ok(result.content_md.includes("Photo author / Pexels"));
  assert.equal(insertStockPhotos(result, photos).content_md, result.content_md);
});

test("Firefly persists async job IDs and does not submit generation twice", async () => {
  const { env } = environment();
  env.FIREFLY_SERVICES_CLIENT_ID = "test-id";
  env.FIREFLY_SERVICES_CLIENT_SECRET = "test-secret";
  env.NATIVE_BLOG_SUPABASE_KEY = "test-storage";
  const original = globalThis.fetch;
  let submissions = 0;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("adobelogin.com"))
      return Response.json({ access_token: "mock-token" });
    if (url.endsWith("/images/generate-async")) {
      submissions++;
      return Response.json({
        statusUrl: "https://firefly-api.adobe.io/v3/status/mock-job",
      });
    }
    if (url.endsWith("/status/mock-job"))
      return Response.json({
        status: "succeeded",
        outputs: [
          { image: { url: "https://generated.s3.amazonaws.com/example.png" } },
        ],
      });
    if (url.includes("s3.amazonaws.com"))
      return new Response(new Uint8Array([1, 2, 3]), {
        headers: { "Content-Type": "image/png" },
      });
    if (url.includes("/storage/v1/object/"))
      return Response.json({ Key: "test" });
    throw Error("Unexpected request");
  };
  try {
    await assert.rejects(
      creativeAsset(
        env,
        "workflow-image",
        "koreadecode",
        "image",
        "Concept scene",
      ),
      PendingMedia,
    );
    const result = await creativeAsset(
      env,
      "workflow-image",
      "koreadecode",
      "image",
      "Concept scene",
    );
    assert.equal(result.generated, true);
    assert.ok(result.url.includes("/object/public/workboard-media/firefly/"));
    await creativeAsset(
      env,
      "workflow-image",
      "koreadecode",
      "image",
      "Concept scene",
    );
    assert.equal(submissions, 1);
  } finally {
    globalThis.fetch = original;
  }
});
test("only licensed hosted videos become safe embedded players", () => {
  const html = renderMarkdown(
    "[Video: Seoul night](https://dhdjuldbdzbeddsggroh.supabase.co/storage/v1/object/public/workboard-media/adobe-stock/309209961.mov)",
  );
  assert.ok(html.includes("<video controls"));
  // Older articles still link to the storage of the project before the Seoul move.
  assert.ok(
    renderMarkdown(
      "[Video: Seoul night](https://agkkvtfwqmzgbrqhvohs.supabase.co/storage/v1/object/public/workboard-media/adobe-stock/309209961.mov)",
    ).includes("<video controls"),
  );
  assert.ok(
    !renderMarkdown("[Video: bad](javascript:alert(1))").includes("<video"),
  );
});

test("queue consumer persists the successor instead of relying on request lifetime", async () => {
  const worker = (await import("../../scheduler/index")).default;
  const original = globalThis.fetch;
  let acked = 0,
    retried = 0;
  const sent: any[] = [];
  globalThis.fetch = async () => Response.json({ worked: true, waiting: true });
  try {
    await worker.queue(
      {
        messages: [
          {
            ack() {
              acked++;
            },
            retry() {
              retried++;
            },
          },
        ],
      } as any,
      {
        WORKBOARD_URL: "https://test.pages.dev",
        SCHEDULER_TOKEN: "test",
        AGENT_QUEUE: {
          async send(body: any, options: any) {
            sent.push({ body, options });
          },
        },
      } as any,
    );
    assert.equal(acked, 1);
    assert.equal(retried, 0);
    assert.equal(sent[0].options.delaySeconds, 10);
  } finally {
    globalThis.fetch = original;
  }
});

test("verifier reports the unsupported claims instead of a bare failure", async () => {
  const { env } = environment();
  env.ANTHROPIC_API_KEY = "test-key";
  const w = await workspace(env, "koreadecode");
  const evidence = {
    en: {
      sources: [
        {
          url: "https://english.visitseoul.net/a",
          claim: "residential",
          evidence: "It is a residential space.",
        },
        {
          url: "https://english.visitseoul.net/b",
          claim: "hours",
          evidence: "Hours of Operation: 10:00 ~ 17:00",
        },
      ],
    },
  };
  const draft = (md: string) =>
    ({
      request_id: "verify-test",
      site_id: "koreadecode",
      slug: "bukchon-verify-test",
      category: "Travel",
      reviewed: true,
      translations: {
        en: {
          title: "Bukchon",
          meta_description: "Bukchon rules",
          tags: [],
          content_md: md,
          images: [],
        },
      },
    }) as DraftInput;
  const original = globalThis.fetch;
  let modelCalls = 0;
  globalThis.fetch = async () => {
    modelCalls++;
    return Response.json({
      stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: 10 },
      content: [
        {
          type: "text",
          text: JSON.stringify({
            passed: false,
            reason: "600 years is not in the evidence",
            claims: [
              {
                lang: "en",
                claim: "The village dates back 600 years",
                status: "unsupported",
              },
              {
                lang: "en",
                claim: "Bukchon is a residential space",
                status: "verified",
                source_url: "https://english.visitseoul.net/a",
              },
            ],
          }),
        },
      ],
    });
  };
  try {
    const foreign = await verifyGenerated(
      env,
      w,
      draft(
        "[a](https://english.visitseoul.net/a) [b](https://english.visitseoul.net/b) [x](https://example.com/x)",
      ),
      evidence,
    );
    assert.equal(foreign.passed, false);
    assert.ok(foreign.reason.includes("https://example.com/x"));
    assert.equal(modelCalls, 0);
    const report = await verifyGenerated(
      env,
      w,
      draft(
        "[a](https://english.visitseoul.net/a) [b](https://english.visitseoul.net/b)",
      ),
      evidence,
    );
    assert.equal(modelCalls, 1);
    assert.equal(report.passed, false);
    assert.equal(report.verified, 1);
    assert.ok((report.audited_claims?.length || 0) >= 2);
    assert.deepEqual(
      report.claims.map((c) => c.claim),
      ["The village dates back 600 years"],
    );
    assert.ok(report.reason.includes("600 years"));
  } finally {
    globalThis.fetch = original;
  }
});

test("research citation markup is stripped at the source and blocked in articles", async () => {
  const cleaned = plainEvidence({
    brief: "Bukchon is residential.",
    sources: [
      {
        url: "https://english.visitseoul.net/a",
        claim: "residential",
        evidence:
          '<cite index="1-1">It is important to remember that Bukchon is still a residential space.</cite>',
      },
    ],
    unsupported: ['(cite index="2-3">600 years</cite> is not sourced'],
  });
  assert.equal(
    cleaned.sources[0].evidence,
    "It is important to remember that Bukchon is still a residential space.",
  );
  assert.equal(cleaned.unsupported[0], "600 years is not sourced");
  const { env } = environment();
  const w = await workspace(env, "koreadecode");
  const base = {
    title: "What is Bukchon?",
    meta_description: "Bukchon explained",
    tags: [],
    primary_keyword: "Bukchon",
    images: [],
  };
  const body =
    "## Quick Answer\n\n" +
    Array(45).fill("word").join(" ") +
    "\n\n## What is Bukchon?\n\nBukchon is a neighborhood. [a](https://english.visitseoul.net/a) [b](https://english.visitseoul.net/b)\n\n## Why does it matter?\n\nIt is residential.\n\n## How do visitors behave?\n\nQuietly.\n\nLast updated: 2026-10-05\n\n## FAQ\n\nQ: One?\nA: Yes.\n\nQ: Two?\nA: Yes.\n\nQ: Three?\nA: Yes.\n";
  const clean = quality({ ...base, content_md: body }, w, "en");
  const leaked = quality(
    {
      ...base,
      content_md: body.replace(
        "It is residential.",
        '<cite index="1-1">It is residential.</cite>',
      ),
    },
    w,
    "en",
  );
  assert.ok(!clean.issues.some((i) => i.includes("<cite>")));
  assert.ok(leaked.issues.some((i) => i.includes("<cite>")));
  assert.equal(leaked.passed, false);
});

test("research sources are reconciled against actual search results deterministically", () => {
  const evidence = [
    "https://english.visitseoul.net/attractions/Bukchon-Hanok-Village_/263",
    "https://english.visitkorea.or.kr/svc/contents/contentsView.do?vcontsId=215658&menuSn=351",
    "http://www.english.visitseoul.net/tours/Bukchon/ENN000855/",
  ];
  const out = reconcileSources(
    [
      {
        url: "https://english.visitseoul.net/attractions/Bukchon-Hanok-Village_/263/",
        claim: "a",
        evidence: "x",
      },
      {
        url: "https://english.visitkorea.or.kr/svc/contents/contentsView.do?menuSn=351&vcontsId=215658",
        claim: "b",
        evidence: "y",
      },
      {
        url: "https://english.visitseoul.net/tours/Bukchon/ENN000855",
        claim: "c",
        evidence: "z",
      },
      {
        url: "https://english.visitseoul.net/made-up/page",
        claim: "d",
        evidence: "w",
      },
      { url: "https://example.com/x", claim: "e", evidence: "v" },
      {
        url: "https://english.visitseoul.net/attractions/Bukchon-Hanok-Village_/263",
        claim: "f",
        evidence: "",
      },
    ],
    evidence,
    ["english.visitkorea.or.kr", "english.visitseoul.net"],
  );
  assert.equal(out.accepted.length, 3);
  assert.equal(out.distinct, 3);
  assert.equal(out.searched, 3);
  assert.equal(
    out.accepted[2].url,
    "http://www.english.visitseoul.net/tours/Bukchon/ENN000855/",
  );
  assert.deepEqual(
    out.rejected.map((r) => r.reason),
    ["검색 결과에 없음", "검색 결과에 없음", "근거 인용 없음"],
  );
  assert.equal(reconcileSources([], [], []).distinct, 0);
  assert.equal(
    reconcileSources(
      [{ url: "https://english.visitseoul.net/x", claim: "a", evidence: "e" }],
      [
        "https://english.visitseoul.net/x",
        "https://english.visitseoul.net/x#top",
      ],
      ["english.visitseoul.net"],
    ).searched,
    1,
  );
});

test("a title cannot be approved twice while its agent run is active", async () => {
  const { env } = environment();
  const body = JSON.stringify({
    site_id: "koreadecode",
    title: "Korean tea houses in Seoul",
    category: "Culture",
    status: "approved",
  });
  const first = await request("topics", env, { method: "POST", body });
  assert.equal(first.status, 201);
  const second = await request("topics", env, { method: "POST", body });
  assert.equal(second.status, 409);
  const proposed = await request("topics", env, {
    method: "POST",
    body: JSON.stringify({
      site_id: "koreadecode",
      title: "Korean tea houses in Seoul",
      category: "Culture",
    }),
  });
  assert.equal(proposed.status, 201);
});

test("verification repair is bounded: one rewrite, a second only when claims decreased", () => {
  assert.equal(canRepairAgain(0, undefined, 3), true);
  assert.equal(canRepairAgain(1, 3, 1), true);
  assert.equal(canRepairAgain(1, 3, 3), false);
  assert.equal(canRepairAgain(1, 1, 2), false);
  assert.equal(canRepairAgain(1, undefined, 1), false);
  assert.equal(canRepairAgain(2, 3, 1), false);
});

test("research reconciliation never substitutes a different article query ID", () => {
  const out = reconcileSources(
    [
      {
        url: "https://english.visitkorea.or.kr/svc/contents/contentsView.do?vcontsId=999",
        claim: "wrong story",
        evidence: "text",
      },
    ],
    [
      "https://english.visitkorea.or.kr/svc/contents/contentsView.do?vcontsId=123",
    ],
    ["english.visitkorea.or.kr"],
  );
  assert.equal(out.accepted.length, 0);
});
test("Google OAuth rejects wrong identifiers and trims credential whitespace", () => {
  const { env } = environment();
  const w = structuredClone(CATALOG[0]);
  env.BLOGGER_CLIENT_ID = "wrong-provider-key";
  env.BLOGGER_CLIENT_SECRET = "secret";
  assert.throws(() => googleCredentials(env, w), /Google OAuth/);
  env.BLOGGER_CLIENT_ID = " 12345-valid_web_client.apps.googleusercontent.com ";
  env.BLOGGER_CLIENT_SECRET = " secret ";
  assert.deepEqual(googleCredentials(env, w), {
    client: "12345-valid_web_client.apps.googleusercontent.com",
    secret: "secret",
  });
});

test("confirmed rejected model requests release reservations without inventing paid usage", async () => {
  const { env, d } = environment();
  env.ANTHROPIC_API_KEY = "test-key";
  const original = globalThis.fetch;
  globalThis.fetch = async () =>
    Response.json({ error: "bad request" }, { status: 400 });
  try {
    await assert.rejects(modelJson(env, "koreabylocal/test-budget", "system", {}));
    const row = d.sqlite
      .prepare(
        "SELECT reserved,actual,status FROM ai_runs WHERE article_key='koreabylocal/test-budget'",
      )
      .get();
    assert.equal(row?.reserved, 0);
    assert.equal(row?.actual, 0);
    assert.equal(row?.status, "failed");
  } finally {
    globalThis.fetch = original;
  }
});
test("publisher checks current article quality before any remote delivery", async () => {
  const { env, d } = environment();
  const now = new Date().toISOString();
  const input = {
    site_id: "koreadecode",
    slug: "test-publisher",
    category: "Culture",
    request_id: "publisher-check",
    reviewed: true,
    translations: {
      en: {
        title: "test",
        meta_description: "test",
        tags: [],
        content_md: "too short",
      },
    },
  };
  // Every workflow has its job row; the queue only picks live jobs.
  d.sqlite
    .prepare(
      "INSERT INTO content_jobs(id,site_id,slug,title,category,request_json,status,created_at,updated_at) VALUES('publisher-check','koreadecode','test-publisher','test','Culture','{}','queued',?,?)",
    )
    .run(now, now);
  d.sqlite
    .prepare(
      "INSERT INTO agent_workflows(job_id,topic_id,site_id,stage,status,payload_json,created_at,updated_at) VALUES(?,?,?,'publisher','pending',?,?,?)",
    )
    .run(
      "publisher-check",
      "test-topic",
      "koreadecode",
      JSON.stringify({ input, quality: { factual: true } }),
      now,
      now,
    );
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw Error("Remote delivery should not happen");
  };
  try {
    const result = await advanceHarness(env);
    assert.ok("error" in result);
    assert.equal(
      d.sqlite
        .prepare(
          "SELECT status FROM agent_workflows WHERE job_id='publisher-check'",
        )
        .get()?.status,
      "failed",
    );
  } finally {
    globalThis.fetch = original;
  }
});

test("connected Blogger lists draft and live posts with ADMIN view", async () => {
  const { env } = environment();
  env.BLOGGER_ACCESS_TOKEN = "test-token";
  const w = structuredClone(CATALOG[0]);
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const u = new URL(String(input));
    assert.equal(u.searchParams.get("view"), "ADMIN");
    assert.deepEqual(u.searchParams.getAll("status"), [
      "draft",
      "live",
      "scheduled",
    ]);
    return Response.json({
      items: [
        {
          id: "draft-id",
          title: "日本語 draft",
          labels: ["日本語"],
          status: "DRAFT",
          published: "2026-10-06",
          updated: "2026-10-06",
          url: "https://example.blogspot.com/draft",
        },
        {
          id: "live-id",
          title: "English live",
          labels: ["English"],
          status: "LIVE",
          published: "2026-10-06",
          updated: "2026-10-06",
          url: "https://example.blogspot.com/live",
        },
      ],
    });
  };
  try {
    const result = await getPosts(w, env);
    assert.equal(result.posts[0].status, "draft");
    assert.equal(result.posts[0].canonicalLang, "ja");
    assert.ok(result.posts[0].url?.includes("blogger.com/blog/post/edit"));
    assert.equal(result.posts[1].status, "published");
  } finally {
    globalThis.fetch = original;
  }
});
test("Blogger private draft packaging verifies ADMIN view and replay keeps IDs", async () => {
  const { env } = environment();
  env.BLOGGER_ACCESS_TOKEN = "test-token";
  const w = structuredClone(CATALOG[0]);
  const original = globalThis.fetch;
  let creations = 0;
  const rows = new Map<string, any>();
  const input = {
    site_id: w.site_id,
    slug: "bilingual-draft",
    category: w.categories[0],
    request_id: "admin-draft",
    reviewed: true,
    translations: Object.fromEntries(
      w.languages.map((lang) => [
        lang,
        {
          title: lang + " article",
          meta_description: "description",
          tags: [],
          content_md: "## Quick Answer\nA short introductory answer.",
        },
      ]),
    ),
  } as DraftInput;
  globalThis.fetch = async (input, init) => {
    const u = new URL(String(input));
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      const id = String(++creations);
      const row = {
        ...body,
        id,
        url: "https://example.blogspot.com/" + id,
        status: "DRAFT",
      };
      rows.set(id, row);
      return Response.json(row);
    }
    const id = u.pathname.split("/").pop()!;
    if (init?.method === "PUT") {
      rows.set(id, { ...rows.get(id), ...JSON.parse(String(init.body)) });
      return Response.json(rows.get(id));
    }
    assert.equal(u.searchParams.get("view"), "ADMIN");
    return Response.json(rows.get(id));
  };
  try {
    const first = await publishJob(env, w, "admin-draft", input, "draft");
    const second = await publishJob(env, w, "admin-draft", input, "draft");
    assert.equal(creations, 2);
    assert.deepEqual(first.posts, second.posts);
  } finally {
    globalThis.fetch = original;
  }
});

test("Japanese labels never make an English article pass Japanese quality", async () => {
  const { env } = environment();
  const w = await workspace(env, "korea-buy-list");
  const article = {
    title: "Korea Duty-Free Shopping",
    meta_description: "English description of Korean tax refunds",
    tags: [],
    content_md:
      "## Quick Answer\n" +
      Array(50).fill("English").join(" ") +
      "\n## What is it?\nDefinition\n## How?\nSteps\n## Why?\nReasons\nQ: One?\nA: Yes.\nQ: Two?\nA: Yes.\nQ: Three?\nA: Yes.\nLast updated: 2026-10-06",
  };
  const result = quality(article, w, "ja");
  assert.equal(result.passed, false);
  assert.ok(result.issues.some((x) => x.includes("일본어 본문")));
  assert.ok(result.issues.some((x) => x.includes("일본어 제목")));
});


test("legacy verifier recovery uses the previous failed claims and preserves correct languages", () => {
  const payload: any = {repair_attempts:1, repair:{unsupported_claims:[{claim:"a"},{claim:"b"}],issues:[]}, input:{translations:{en:{},ja:{}}}, research:{briefs:{en:{sources:[{url:"https://example.com/hours",evidence:"weekends 24:00"}]} }}, quality:{languages:{en:{passed:true,issues:[]},ja:{passed:true,issues:[]}}, verification:{passed:false,reason:"wrong weekend",claims:[{lang:"en",claim:"weekends 01:00",status:"contradicted",source_url:"https://example.com/hours"}]}}};
  assert.equal(planRepair(payload,{languages:["en","ja"]}),true);
  assert.equal(payload.repair_attempts,2);
  assert.deepEqual(payload.repair.target_languages,["en"]);
  assert.equal(payload.repair.unsupported_claims[0].evidence[0].evidence,"weekends 24:00");
  assert.equal(planRepair(payload,{languages:["en","ja"]}),false);
});

test("budget reset matches the enforced Korean week and month boundaries", () => {
  const now=Date.parse("2026-10-06T01:00:00Z");
  assert.equal(budgetReset("weekly",now),"2026-10-11T15:00:00.000Z");
  assert.equal(budgetReset("monthly",now),"2026-10-31T15:00:00.000Z");
  assert.equal(budgetReset("article",now),budgetReset("monthly",now));
});

test("budget-blocked research waits without a model call then automatically resumes its checkpoint", async () => {
  const {d,env}=environment();env.ANTHROPIC_API_KEY="test-key";
  const now=Date.now(), month=new Date(now+9*3600000).toISOString().slice(0,7), week=String(Math.floor((now+9*3600000-4*86400000)/(7*86400000)));
  for(let i=0;i<5;i++) d.sqlite.prepare("INSERT INTO ai_runs(id,article_key,month,week,reserved,status,created_at) VALUES(?,?,?,?,0.398,'complete',?)").run("budget"+i,"koreabylocal/other"+i,month,week,new Date(now).toISOString());
  d.sqlite.prepare("INSERT INTO topic_ideas(id,site_id,title,category,status,created_at) VALUES('recover-budget','koreabylocal','Korean greetings','culture','approved',?)").run(new Date(now).toISOString());
  const original=globalThis.fetch;let calls=0;globalThis.fetch=(async()=>{calls++;throw Error("Must not call paid model");}) as typeof fetch;
  try {
    await advanceHarness(env);
    const task=d.sqlite.prepare("SELECT * FROM agent_workflows WHERE topic_id='recover-budget'").get() as any;
    assert.equal(task.status,"budget_wait");assert.equal(task.stage,"researcher");assert.equal(calls,0);
    const retry=JSON.parse(task.payload_json).recovery.retry_at;
    await recoverWorkflows(env,Date.parse(retry)-1);
    assert.equal((d.sqlite.prepare("SELECT status FROM agent_workflows WHERE job_id=?").get(task.job_id) as any).status,"budget_wait");
    await recoverWorkflows(env,Date.parse(retry));
    const resumed=d.sqlite.prepare("SELECT status,stage FROM agent_workflows WHERE job_id=?").get(task.job_id) as any;
    assert.equal(resumed.status,"pending");assert.equal(resumed.stage,"researcher");
    assert.equal((d.sqlite.prepare("SELECT status FROM content_jobs WHERE id=?").get(task.job_id) as any).status,"agent_pending");
  } finally {globalThis.fetch=original;}
});

test("known factual errors are prepared for rewrite while the budget wait remains in force", async () => {
  const {d,env}=environment();
  const payload={repair_attempts:1,repair:{unsupported_claims:[{claim:"a"},{claim:"b"}],issues:[]},input:{translations:{en:{}}},research:{briefs:{en:{sources:[]}}},quality:{languages:{en:{passed:true,issues:[]}},verification:{passed:false,claims:[{lang:"en",claim:"wrong weekend",status:"contradicted"}]}},recovery:{scope:"weekly",retry_at:"2026-10-11T15:00:00Z"}};
  d.sqlite.prepare("INSERT INTO content_jobs(id,site_id,slug,title,category,request_json,status,created_at,updated_at) VALUES('waiting-repair','koreabylocal','waiting-repair','Subway','culture','{}','budget_wait','now','now')").run();
  d.sqlite.prepare("INSERT INTO agent_workflows(job_id,topic_id,site_id,stage,status,payload_json,created_at,updated_at) VALUES('waiting-repair','topic','koreabylocal','verifier','budget_wait',?,'now','now')").run(JSON.stringify(payload));
  await recoverWorkflows(env,Date.parse("2026-10-06T01:00:00Z"));
  await recoverWorkflows(env,Date.parse("2026-10-06T01:00:01Z"));
  const result=d.sqlite.prepare("SELECT stage,status,payload_json FROM agent_workflows WHERE job_id='waiting-repair'").get() as any;
  assert.equal(result.stage,"supervisor");assert.equal(result.status,"budget_wait");
  const saved=JSON.parse(result.payload_json);
  assert.equal(saved.repair_attempts,1);
  assert.equal(saved.recovery.retry_at,payload.recovery.retry_at);
});

test("budget settings require login and reject invalid limits without changing the guard", async () => {
  const {d,env}=environment();
  assert.equal((await request("budget",env,{method:"PUT",body:JSON.stringify({site_id:"koreabylocal",monthly:20,weekly:3,article:1})},false)).status,401);
  for(const input of [{monthly:10,weekly:11,article:0.5},{monthly:10,weekly:2,article:3},{monthly:-1,weekly:2,article:0.5},{monthly:10,weekly:2.001,article:0.5},{monthly:10,weekly:"3",article:0.5}])
    assert.equal((await request("budget",env,{method:"PUT",body:JSON.stringify({...input,site_id:"koreabylocal"})})).status,400);
  const settings=d.sqlite.prepare("SELECT monthly,weekly,article,revision FROM workspace_budget_settings WHERE site_id='koreabylocal'").get() as any;
  assert.deepEqual({...settings},{monthly:10,weekly:2,article:0.5,revision:1});
});

test("saved budgets drive the DB spending guard and unchanged saves do not reset usage or retry revisions", async () => {
  const {d,env}=environment();
  const period={month:"2026-10",week:"2961"};
  const insert=d.sqlite.prepare("INSERT INTO ai_runs(id,article_key,month,week,reserved,status,created_at) VALUES(?,?,?,?,?,'complete','now')");
  assert.throws(()=>insert.run("too-high","koreabylocal/one",period.month,period.week,0.7),/article_budget/);
  const response=await request("budget",env,{method:"PUT",body:JSON.stringify({site_id:"koreabylocal",monthly:20,weekly:3,article:1})});
  assert.equal(response.status,200);assert.equal((await response.json() as any).revision,2);
  insert.run("allowed","koreabylocal/one",period.month,period.week,0.7);
  assert.throws(()=>insert.run("blocked","koreabylocal/one",period.month,period.week,0.4),/article_budget/);
  const same=await request("budget",env,{method:"PUT",body:JSON.stringify({site_id:"koreabylocal",monthly:20,weekly:3,article:1})});
  assert.equal((await same.json() as any).revision,2);
  assert.equal((d.sqlite.prepare("SELECT SUM(reserved) AS used FROM ai_runs").get() as any).used,0.7);
});

test("a budget increase resumes waiting jobs before the calendar reset without executing a paid call", async () => {
  const {d,env}=environment();
  const payload={recovery:{scope:"weekly",retry_at:"2026-10-11T15:00:00Z",budget_revision:1}};
  d.sqlite.prepare("INSERT INTO content_jobs(id,site_id,slug,title,category,request_json,status,created_at,updated_at) VALUES('increased-budget','koreabylocal','increased-budget','Greetings','culture','{}','budget_wait','now','now')").run();
  d.sqlite.prepare("INSERT INTO agent_workflows(job_id,topic_id,site_id,stage,status,payload_json,created_at,updated_at) VALUES('increased-budget','topic','koreabylocal','researcher','budget_wait',?,'now','now')").run(JSON.stringify(payload));
  await recoverWorkflows(env,Date.parse("2026-10-06T01:00:00Z"));
  assert.equal((d.sqlite.prepare("SELECT status FROM agent_workflows").get() as any).status,"budget_wait");
  await request("budget",env,{method:"PUT",body:JSON.stringify({site_id:"koreabylocal",monthly:10,weekly:3,article:0.5})});
  await recoverWorkflows(env,Date.parse("2026-10-06T01:00:01Z"));
  const result=d.sqlite.prepare("SELECT status,stage,payload_json FROM agent_workflows").get() as any;
  assert.equal(result.status,"pending");assert.equal(result.stage,"researcher");assert.equal(JSON.parse(result.payload_json).recovery,undefined);
});

test("workspace budgets isolate spending guards, reports and saves", async () => {
  const {d,env}=environment();
  const now=Date.now(),month=new Date(now+9*3600000).toISOString().slice(0,7),week=String(Math.floor((now+9*3600000-4*86400000)/(7*86400000)));
  const insert=d.sqlite.prepare("INSERT INTO ai_runs(id,article_key,month,week,reserved,actual,status,created_at) VALUES(?,?,?,?,?,?,'complete',?)");
  for(let i=0;i<4;i++) insert.run("local"+i,"koreabylocal/topic-"+i,month,week,0.5,0.5,new Date(now).toISOString());
  assert.throws(()=>insert.run("local-over","koreabylocal/fresh",month,week,0.1,0.1,"now"),/weekly_budget/);
  insert.run("decode","koreadecode/fresh",month,week,0.4,0.3,new Date(now).toISOString());
  const local=await (await request("reports?site_id=koreabylocal",env)).json() as any;
  const decode=await (await request("reports?site_id=koreadecode",env)).json() as any;
  assert.equal(local.budget.reserved,2);assert.equal(local.weekly.reserved,2);
  assert.equal(decode.budget.reserved,0.4);assert.equal(decode.budget.actual,0.3);
  assert.equal(decode.runs.length,1);assert.equal(decode.limits.site_id,"koreadecode");
  await request("budget",env,{method:"PUT",body:JSON.stringify({site_id:"koreabylocal",monthly:20,weekly:3,article:1})});
  const unchanged=await (await request("reports?site_id=koreadecode",env)).json() as any;
  assert.equal(unchanged.limits.monthly,10);assert.equal(unchanged.limits.weekly,2);assert.equal(unchanged.limits.revision,1);
  assert.equal((await request("reports?site_id=unknown",env)).status,404);
  assert.equal((await request("budget",env,{method:"PUT",body:JSON.stringify({monthly:10,weekly:2,article:0.5})})).status,400);
});

test("new workspaces start with zero budgets and similarly named sites cannot consume each other's allowance", async () => {
  const {d,env}=environment();
  const w=structuredClone(CATALOG[2]);w.site_id="koreabylocal-extra";w.schedule.enabled=false;
  assert.equal((await request("workspaces",env,{method:"POST",body:JSON.stringify(w)})).status,201);
  const created=await (await request("reports?site_id=koreabylocal-extra",env)).json() as any;
  assert.equal(created.limits.monthly,0);assert.equal(created.limits.weekly,0);assert.equal(created.limits.article,0);
  const insert=d.sqlite.prepare("INSERT INTO ai_runs(id,article_key,month,week,reserved,status,created_at) VALUES(?,?,?,?,?,'running','now')");
  assert.throws(()=>insert.run("paused","koreabylocal-extra/topic","2026-10","week",0.01),/monthly_budget/);
  assert.throws(()=>insert.run("unknown","missing/topic","2026-10","week",0.01),/workspace_budget_missing/);
  await request("budget",env,{method:"PUT",body:JSON.stringify({site_id:w.site_id,monthly:10,weekly:2,article:0.5})});
  insert.run("extra","koreabylocal-extra/topic","2026-10","week",0.4);
  insert.run("local","koreabylocal/topic","2026-10","week",0.4);
  assert.throws(()=>insert.run("extra-over","koreabylocal-extra/topic","2026-10","week",0.2),/article_budget/);
});

test("changing a workspace budget resumes only its own waiting agents", async () => {
  const {d,env}=environment();
  for(const site of ["koreabylocal","koreadecode"]) {
    d.sqlite.prepare("INSERT INTO content_jobs(id,site_id,slug,title,category,request_json,status,created_at,updated_at) VALUES(?,?,?,'Topic','culture','{}','budget_wait','now','now')").run(site,site,site);
    d.sqlite.prepare("INSERT INTO agent_workflows(job_id,topic_id,site_id,stage,status,payload_json,created_at,updated_at) VALUES(?,?,?,'researcher','budget_wait',?,'now','now')").run(site,site,site,JSON.stringify({recovery:{retry_at:"2026-10-11T15:00:00Z",budget_revision:1}}));
  }
  await request("budget",env,{method:"PUT",body:JSON.stringify({site_id:"koreabylocal",monthly:10,weekly:3,article:0.5})});
  await recoverWorkflows(env,Date.parse("2026-10-06T01:00:00Z"));
  assert.equal((d.sqlite.prepare("SELECT status FROM agent_workflows WHERE site_id='koreabylocal'").get() as any).status,"pending");
  assert.equal((d.sqlite.prepare("SELECT status FROM agent_workflows WHERE site_id='koreadecode'").get() as any).status,"budget_wait");
});

function supervisorFixture() {
  const w=structuredClone(CATALOG[2]);
  const urls=["https://english.visitseoul.net/miscellaneous","https://english.visitseoul.net/subway"];
  const photos=[1,2].map(i=>({id:String(i),provider:"Pexels" as const,url:`https://images.pexels.com/${i}.jpg`,page:`https://www.pexels.com/photo/${i}`,photographer:"Author",photographer_url:"https://www.pexels.com/@author",alt:"Seoul context",license_url:"https://www.pexels.com/license"}));
  const article={title:"Seoul subway night guide",meta_description:"A sourced Seoul subway guide.",tags:["Seoul"],format:"guide",content_md:`## Quick Answer\n${"Seoul subway is a useful travel option for visitors who want to understand the city and plan a reliable journey with official information before they leave their hotel. Check the station timetable and remember that different days can have different operating hours."}\n\n## What are the hours?\nWeekdays 05:00 to 25:00 means 01:00 next day. Weekends close at 24:00.\n\n## How do visitors plan?\nUse the official timetable.\n\n## Why check the day?\nThe service is different on weekdays and weekends.\n\n## FAQ\nQ: What does 25:00 mean?\nA: It means 01:00 the next day.\nQ: What does 24:00 mean?\nA: It means midnight.\nQ: Where do I check?\nA: Use official information.\n\nLast updated: 2026-10-06\n\nSources: [Official hours](${urls[0]}), [Subway information](${urls[1]})`,images:photos};
  const prepared=prepareForReview(article,{sources:urls.map(url=>({url,claim:"Weekday hours",evidence:"Transportation Subway: 05:00 - 25:00 (Weekdays) / 05:00 – 24:00 (Weekends & Holidays)",checked_at:"2026-10-05"}))},"en");
  const input:DraftInput={site_id:w.site_id,slug:"review-fixture",category:"Travel",request_id:"review-fixture",reviewed:true,translations:{en:prepared}};
  const research={briefs:{en:{sources:urls.map(url=>({url,claim:"Weekday hours",evidence:"Transportation Subway: 05:00 - 25:00 (Weekdays) / 05:00 – 24:00 (Weekends & Holidays)",checked_at:"2026-10-05"}))}}};
  const decision={action:"approve",reason:"공식 근거와 표기 동치를 확인했습니다.",instructions:"",target_languages:["en"],claims:[{lang:"en",claim:"25:00 is 01:00 next day",status:"verified",source_url:urls[0],evidence_quote:"05:00 - 25:00 (Weekdays)"}]};
  return {w,input,research,decision};
}
test("senior approval requires real quotes, all languages and structural checks", () => {
  const {w,input,research,decision}=supervisorFixture();
  assert.equal(quality(input.translations.en,w,"en").passed,true);
  assert.equal(validateSupervision(decision,w,input,research.briefs).action,"approve");
  assert.equal(validateSupervision({...decision,claims:[{...decision.claims[0],evidence_quote:"invented supporting sentence"}]},w,input,research.briefs).action,"edit");
  assert.equal(validateSupervision({...decision,claims:[]},w,input,research.briefs).action,"edit");
  const noLinks=structuredClone(input);noLinks.translations.en.content_md="short";
  assert.equal(validateSupervision(decision,w,noLinks,research.briefs).action,"edit");
});
test("format recovery restores exact sources and photos without changing the Quick Answer", () => {
  const {w,input,research}=supervisorFixture();
  const article=input.translations.en;
  const oldAnswer=article.content_md.match(/## Quick Answer\n([\s\S]*?)(?=\n## )/)![1];
  const repaired=prepareForReview({...article,content_md:article.content_md.replace(/Sources:[\s\S]*$/, "Sources: names without links")},research.briefs.en,"en");
  assert.equal(repaired.content_md.match(/## Quick Answer\n([\s\S]*?)(?=\n## )/)![1].trim(),oldAnswer.trim());
  assert.equal((repaired.content_md.match(/!\[/g)||[]).length,2);
  assert.equal(quality(repaired,w,"en").passed,true);
});
test("Sonnet costs and model identity use the correct rates", async () => {
  const {env,d}=environment();env.ANTHROPIC_API_KEY="test";
  const original=globalThis.fetch;
  globalThis.fetch=async (_url,init)=>{
    assert.equal(JSON.parse(String(init?.body)).model,SUPERVISOR_MODEL);
    return Response.json({stop_reason:"end_turn",usage:{input_tokens:1000,output_tokens:100},content:[{type:"text",text:'{"ok":true}'}]});
  };
  try {
    const result=await modelJson(env,"koreadecode/model-price","system",{},1000,undefined,SUPERVISOR_MODEL);
    assert.equal(result.cost_usd,0.003);
    const run=d.sqlite.prepare("SELECT model,actual FROM ai_runs").get() as any;
    assert.equal(run.model,SUPERVISOR_MODEL);assert.equal(run.actual,0.003);
  } finally {globalThis.fetch=original;}
});
test("a stalled verifier is supervised, edited and approved entirely in the background", async () => {
  const {env,d}=environment();env.ANTHROPIC_API_KEY="test";
  const {w,input,research,decision}=supervisorFixture();
  const payload={title:input.translations.en.title,slug:input.slug,category:input.category,input,research,repair_attempts:2,quality:{factual:false}};
  d.sqlite.prepare("INSERT INTO content_jobs(id,site_id,slug,title,category,request_json,status,created_at,updated_at) VALUES('review-fixture',?,?,?,'Travel','{}','review','now','now')").run(w.site_id,input.slug,input.translations.en.title);
  d.sqlite.prepare("INSERT INTO agent_workflows(job_id,topic_id,site_id,stage,status,payload_json,created_at,updated_at) VALUES('review-fixture','topic',?,'verifier','failed',?,'now','now')").run(w.site_id,JSON.stringify(payload));
  const original=globalThis.fetch;let supervisorCalls=0;
  globalThis.fetch=async (_url,init)=>{
    const body=JSON.parse(String(init?.body));let data:any;
    if(body.system.includes("senior editorial supervisor")) data=++supervisorCalls===1 ? {...decision,action:"edit",instructions:"Keep supported times and fix the prior report."} : decision;
    else if(body.system.includes("senior correction editor")) data=input.translations.en;
    else data={passed:true,reason:"supported",claims:decision.claims};
    return Response.json({stop_reason:"end_turn",usage:{input_tokens:100,output_tokens:100},content:[{type:"text",text:JSON.stringify(data)}]});
  };
  try {
    for(let i=0;i<4;i++) await advanceHarness(env);
    const state=d.sqlite.prepare("SELECT stage,status,payload_json FROM agent_workflows").get() as any;
    assert.equal(state.stage,"publisher");assert.equal(state.status,"pending");
    const saved=JSON.parse(state.payload_json);
    assert.equal(saved.supervision.length,2);assert.equal(saved.supervision[0].action,"edit");assert.equal(saved.supervision[1].action,"approve");
    assert.equal(saved.supervisor_approval,await articleFingerprint(saved.input));
    saved.input.translations.en.title+=" changed";
    d.sqlite.prepare("UPDATE agent_workflows SET payload_json=?").run(JSON.stringify(saved));
    const result=await advanceHarness(env);
    assert.ok("error" in result && result.error?.includes("상위 검토 승인"));
  } finally {globalThis.fetch=original;}
});

test("a confirmed truncated senior response gets only one automatic recovery", async () => {
  const {env,d}=environment();env.ANTHROPIC_API_KEY="test";
  const {w,input,research}=supervisorFixture();
  d.sqlite.prepare("INSERT INTO content_jobs(id,site_id,slug,title,category,request_json,status,created_at,updated_at) VALUES('truncated-review',?,?,?,'Travel','{}','review','now','now')").run(w.site_id,input.slug,input.translations.en.title);
  d.sqlite.prepare("INSERT INTO agent_workflows(job_id,topic_id,site_id,stage,status,payload_json,created_at,updated_at) VALUES('truncated-review','topic',?,'supervisor','pending',?,'now','now')").run(w.site_id,JSON.stringify({title:input.translations.en.title,slug:input.slug,input,research}));
  const original=globalThis.fetch;let calls=0;
  globalThis.fetch=async()=>{calls++;return Response.json({stop_reason:"max_tokens",usage:{input_tokens:100,output_tokens:100},content:[]});};
  try {
    await advanceHarness(env);
    assert.equal((d.sqlite.prepare("SELECT status FROM agent_workflows").get() as any).status,"pending");
    await advanceHarness(env);
    assert.equal((d.sqlite.prepare("SELECT status FROM agent_workflows").get() as any).status,"failed");
    await advanceHarness(env);
    assert.equal(calls,2);
    assert.equal((d.sqlite.prepare("SELECT COUNT(*) AS n FROM ai_runs WHERE actual>0").get() as any).n,2);
  } finally {globalThis.fetch=original;}
});

test("provider rate limits defer the checkpoint and release unspent reservations", async () => {
  const {env,d}=environment();env.ANTHROPIC_API_KEY="test";
  const {w,input,research,decision}=supervisorFixture();
  const payload={slug:input.slug,input,research,supervision:[{...decision,action:"edit",run_id:"assignment",model:SUPERVISOR_MODEL}]};
  d.sqlite.prepare("INSERT INTO content_jobs(id,site_id,slug,title,category,request_json,status,created_at,updated_at) VALUES('rate-limited',?,?,?,'Travel','{}','editing','now','now')").run(w.site_id,input.slug,input.translations.en.title);
  d.sqlite.prepare("INSERT INTO agent_workflows(job_id,topic_id,site_id,stage,status,payload_json,created_at,updated_at) VALUES('rate-limited','topic',?,'editor','pending',?,'now','now')").run(w.site_id,JSON.stringify(payload));
  const original=globalThis.fetch;let calls=0;
  globalThis.fetch=async()=>++calls===1 ? Response.json({error:{type:"rate_limit_error"}},{status:429,headers:{"Retry-After":"60"}}) : Response.json({stop_reason:"end_turn",usage:{input_tokens:100,output_tokens:100},content:[{type:"text",text:JSON.stringify(input.translations.en)}]});
  try {
    const result=await advanceHarness(env);assert.ok("waiting" in result && result.waiting);
    let state=d.sqlite.prepare("SELECT status,payload_json FROM agent_workflows").get() as any;
    assert.equal(state.status,"retry_wait");
    assert.equal((d.sqlite.prepare("SELECT actual,reserved FROM ai_runs").get() as any).reserved,0);
    await advanceHarness(env);assert.equal(calls,1);
    await recoverWorkflows(env,Date.parse(JSON.parse(state.payload_json).provider_retry_at)+1);
    await advanceHarness(env);
    state=d.sqlite.prepare("SELECT status,stage,payload_json FROM agent_workflows").get() as any;
    assert.equal(state.stage,"photo_editor");assert.equal(calls,2);
    assert.deepEqual(JSON.parse(state.payload_json).editor_completed.assignment,["en"]);
  } finally {globalThis.fetch=original;}
});

test("an existing public original becomes a private correction draft without duplicate creation on replay", async () => {
  const {env,d}=environment();env.NATIVE_BLOG_SUPABASE_KEY="test";
  const {w,input}=supervisorFixture(),job="revision-job";
  const originalRow={id:99,slug:input.slug,status:"published",content:"Original published body"};
  const rows=new Map<string,any>([[input.slug,{...originalRow}]]);
  d.sqlite.prepare("INSERT INTO publication_receipts(job_id,lang,phase,updated_at) VALUES(?,'en','create','now')").run(job);
  const original=globalThis.fetch;let creates=0,patches=0;
  globalThis.fetch=async(url,init)=>{
    if(init?.method==="POST") {creates++;const body=JSON.parse(String(init.body));const row={...body,id:100};rows.set(body.slug,row);return Response.json([row],{status:201});}
    if(init?.method==="PATCH") {patches++;throw Error("Original must never be patched");}
    const slug=new URL(String(url)).searchParams.get("slug")!.slice(3);
    const row=rows.get(slug);return Response.json(row?[row]:[]);
  };
  try {
    const first=await publishJob(env,w,job,input,"draft") as any;
    const second=await publishJob(env,w,job,input,"draft") as any;
    assert.equal(first.posts.en.id,100);assert.equal(first.posts.en.status,"draft");
    assert.equal(first.posts.en.revision_of.id,99);
    assert.equal(first.posts.en.slug,second.posts.en.slug);
    assert.ok(first.posts.en.slug.includes("-review-"));
    assert.equal(creates,1);assert.equal(patches,0);
    assert.deepEqual(rows.get(input.slug),originalRow);
    assert.equal((d.sqlite.prepare("SELECT COUNT(*) AS n FROM publication_receipts WHERE remote_json IS NULL").get() as any).n,0);
  } finally {globalThis.fetch=original;}
});

test("Gemini runs without Anthropic and accounts for thinking and cached tokens", async () => {
  const {env,d}=environment();env.AI_PROVIDER="gemini";env.GEMINI_API_KEY="test-google-key";
  assert.equal(workerModel(env),"gemini-3.1-flash-lite");assert.equal(reviewModel(env),"gemini-3.1-pro-preview");
  const original=globalThis.fetch;
  globalThis.fetch=async(url,init)=>{
    assert.ok(String(url).endsWith("gemini-3.1-flash-lite:generateContent"));
    assert.ok(!String(url).includes("test-google-key"));
    assert.equal((init?.headers as Record<string,string>)["x-goog-api-key"],"test-google-key");
    const body=JSON.parse(String(init?.body));assert.equal(body.generationConfig.responseMimeType,"application/json");
    return Response.json({candidates:[{finishReason:"STOP",content:{parts:[{thought:true,text:"private reasoning"},{text:'{"ok":true}'}]}}],usageMetadata:{promptTokenCount:1000,candidatesTokenCount:200,thoughtsTokenCount:300,cachedContentTokenCount:100}});
  };
  try {
    const result=await modelJson(env,"koreadecode/gemini-price","system",{},2000);
    assert.deepEqual(result.data,{ok:true});assert.ok(Math.abs(result.cost_usd-0.0009775)<1e-10);
    assert.equal((d.sqlite.prepare("SELECT model FROM ai_runs").get() as any).model,"gemini-3.1-flash-lite");
  } finally {globalThis.fetch=original;}
});

test("Gemini grounding trusts only exact observed redirects to approved sources", async () => {
  const direct="https://english.visitseoul.net/miscellaneous",redirect="https://vertexaisearch.cloud.google.com/grounding-api-redirect/source";
  const original=globalThis.fetch;let calls=0;
  globalThis.fetch=async()=>{calls++;return new Response(null,{status:302,headers:{Location:direct}});};
  try {
    const raw={candidates:[{finishReason:"STOP",content:{parts:[{text:JSON.stringify({sources:[{url:redirect,claim:"hours",evidence:"05:00"}]})}]},groundingMetadata:{webSearchQueries:["hours","hours"],groundingChunks:[{web:{uri:redirect}},{web:{uri:direct}},{web:{uri:"https://malicious.test/source"}}]}}],usageMetadata:{promptTokenCount:100,candidatesTokenCount:10}};
    const result=await parseGemini(raw,["english.visitseoul.net"]);
    assert.equal(calls,1);assert.equal(result.data.sources[0].url,direct);
    assert.ok(result.evidence_urls.every(url=>url===direct));assert.equal(result.searches,1);
  } finally {globalThis.fetch=original;}
});

test("provider transition resumes credit-blocked edits at their existing checkpoint", async () => {
  const {env,d}=environment();env.AI_PROVIDER="gemini";env.GEMINI_API_KEY="test";
  const {w,input,research,decision}=supervisorFixture();
  const payload={slug:input.slug,input,research,supervision:[{...decision,run_id:"old-sonnet"}],editor_completed:{"old-sonnet":["en"]}};
  d.sqlite.prepare("INSERT INTO content_jobs(id,site_id,slug,title,category,request_json,status,created_at,updated_at) VALUES('gemini-transition',?,?,?,'Travel','{}','review','now','now')").run(w.site_id,input.slug,input.translations.en.title);
  d.sqlite.prepare("INSERT INTO agent_workflows(job_id,topic_id,site_id,stage,status,payload_json,error,created_at,updated_at) VALUES('gemini-transition','topic',?,'editor','failed',?,'Your credit balance is too low','now','now')").run(w.site_id,JSON.stringify(payload));
  await recoverWorkflows(env);
  const state=d.sqlite.prepare("SELECT status,stage,payload_json FROM agent_workflows").get() as any;
  assert.equal(state.stage,"editor");assert.equal(state.status,"pending");
  assert.deepEqual(JSON.parse(state.payload_json).editor_completed["old-sonnet"],["en"]);
});

test("malformed received responses retry once but unknown charges stay gated", async () => {
  for (const actual of [0.01, null]) {
    const {env,d}=environment();const {w,input}=supervisorFixture();
    d.sqlite.prepare("INSERT INTO content_jobs(id,site_id,slug,title,category,request_json,status,created_at,updated_at) VALUES('format-retry',?,?,?,'Travel','{}','review','now','now')").run(w.site_id,input.slug,input.translations.en.title);
    d.sqlite.prepare("INSERT INTO agent_workflows(job_id,topic_id,site_id,stage,status,payload_json,error,created_at,updated_at) VALUES('format-retry','topic',?,'editor','failed',?,'AI 응답 형식을 확인하지 못했습니다.','now','now')").run(w.site_id,JSON.stringify({slug:input.slug}));
    d.sqlite.prepare("INSERT INTO ai_runs(id,article_key,month,week,reserved,actual,status,created_at) VALUES('bad-json',?,'2026-10','2026-10-05',0.1,?,'failed','now')").run(`${w.site_id}/${input.slug}`,actual);
    await recoverWorkflows(env);
    assert.equal((d.sqlite.prepare("SELECT status FROM agent_workflows").get() as any).status,actual===null?"failed":"pending");
    if(actual!==null) {
      d.sqlite.prepare("UPDATE agent_workflows SET status='failed'").run();
      await recoverWorkflows(env);
      assert.equal((d.sqlite.prepare("SELECT status FROM agent_workflows").get() as any).status,"failed");
    }
  }
});

 test("Gemini text chunks preserve JSON string boundaries", async () => {
 const result=await parseGemini({candidates:[{finishReason:"STOP",content:{parts:[{text:'{"content_md":"first '},{text:'second"}'}]}}]});
 assert.deepEqual(result.data,{content_md:"first second"});
 });

 test("Korean Adobe media policy rejects Japanese and public API assets without fallback", async () => {
  assert.equal(koreanMedia("Kyoto Japan temple for Korea story"),false);
  assert.equal(koreanMedia("Seoul Korean subway interior"),true);
  const {env}=environment();const previous=globalThis.fetch;let calls=0;
  globalThis.fetch=async()=>{calls++;throw Error("Public stock API must not run");};
  try {await assert.rejects(()=>stockPhotos(env,"Korean bowing etiquette",2,"koreabylocal"),/MEDIA_REVIEW/);assert.equal(calls,0);}finally{globalThis.fetch=previous;}
  const {input}=supervisorFixture();assert.equal(approvedMedia(input.translations.en),false);
 });

 test("plain grounded search uses only fetched official evidence, never model memory", async () => {
 const previous=globalThis.fetch;
 globalThis.fetch=async()=>new Response("<main>Official Korean restaurant guidance. Visitors can consult menu information and ask restaurant staff about ingredients. This is fetched primary source evidence.</main>",{headers:{"content-type":"text/html"}});
 try {
 const result=await parseGemini({candidates:[{finishReason:"STOP",content:{parts:[{text:"A model summary without JSON"}]},groundingMetadata:{groundingChunks:[{web:{uri:"https://english.visitseoul.net/etiquette"}}],groundingSupports:[{segment:{text:"A grounded claim"},groundingChunkIndices:[0]}]}}]},["english.visitseoul.net"]);
 assert.equal(result.data.sources.length,1);assert.ok(result.data.sources[0].evidence.includes("fetched primary source evidence"));assert.equal(result.data.sources[0].evidence.includes("A model summary"),false);
 const empty=await parseGemini({candidates:[{finishReason:"STOP",content:{parts:[{text:"Memory-only answer"}]}}]},["english.visitseoul.net"]);
 assert.equal(empty.data.sources.length,0);assert.equal(empty.evidence_urls.length,0);
 }finally{globalThis.fetch=previous;}
 });

test("official source redirects are followed but outside-domain redirects are rejected", async () => {
 const previous=globalThis.fetch;
 const raw={candidates:[{finishReason:"STOP",content:{parts:[{text:"Concise cited research"}]},groundingMetadata:{groundingChunks:[{web:{uri:"https://english.visitkorea.or.kr/source"}}],groundingSupports:[{segment:{text:"Grounded tourism guidance"},groundingChunkIndices:[0]}]}}]};
 try {
   for(const destination of ["https://english.visitkorea.or.kr/actual","https://unapproved.test/private"]) {
     let calls=0;
     globalThis.fetch=async()=>{calls++;return calls===1 ? new Response(null,{status:302,headers:{Location:destination}}) : new Response("<main>Official restaurant information for visitors to Korea. This primary evidence is enough text to verify retrieval after a normal official-site redirect.</main>",{headers:{"content-type":"text/html"}});};
     const result=await parseGemini(raw,["english.visitkorea.or.kr"]);
     assert.equal(result.data.sources.length,destination.includes("unapproved")?0:1);
     assert.equal(calls,destination.includes("unapproved")?1:2);
   }
 }finally{globalThis.fetch=previous;}
});

 test("Gemini uses Flash-Lite for correction and reserves Pro for senior review", () => {
 const {env}=environment();env.AI_PROVIDER="gemini";
 assert.equal(workerModel(env),"gemini-3.1-flash-lite");assert.equal(editorModel(env),"gemini-3.1-flash-lite");assert.equal(reviewModel(env),"gemini-3.1-pro-preview");
 });
 test("oversized-but-valid cached research resumes writing without researching again", async () => {
 const {env,d}=environment();const {w,input}=supervisorFixture();
 const payload={slug:input.slug,research:{research:{en:"A".repeat(35165)},briefs:{en:{sources:[]}}}};
 d.sqlite.prepare("INSERT INTO content_jobs(id,site_id,slug,title,category,request_json,status,created_at,updated_at) VALUES('research-length',?,?,?,'Travel','{}','review','now','now')").run(w.site_id,input.slug,input.translations.en.title);
 d.sqlite.prepare("INSERT INTO agent_workflows(job_id,topic_id,site_id,stage,status,payload_json,error,created_at,updated_at) VALUES('research-length','topic',?,'writer','failed',?,'EN 출처 메모를 30자 이상 입력해 주세요.','now','now')").run(w.site_id,JSON.stringify(payload));
 await recoverWorkflows(env);const state=d.sqlite.prepare("SELECT status,stage,payload_json FROM agent_workflows").get() as any;
 assert.equal(state.status,"pending");assert.equal(state.stage,"writer");assert.equal(JSON.parse(state.payload_json).research.research.en.length,35165);
 });

 test("generated media is metered, visually reviewed, cached and checked again before delivery", async () => {
 const {env,d}=environment();Object.assign(env,{AI_ENABLED:"true",AI_PROVIDER:"gemini",GEMINI_IMAGES_ENABLED:"true",GEMINI_API_KEY:"test",NATIVE_BLOG_SUPABASE_URL:"https://test.supabase.co",NATIVE_BLOG_SUPABASE_KEY:"test"});
 const old=globalThis.fetch;let generates=0,audits=0;let pixels=new Uint8Array([137,80,78,71,13,10,26,10]);
 globalThis.fetch=async(url,init)=>{
   if(String(url).includes("gemini-3.1-flash-image:")) {const config=JSON.parse(String(init?.body)).generationConfig.imageConfig;assert.equal(config.aspectRatio,"16:9");assert.equal(config.imageSize,"1K");generates++;return Response.json({candidates:[{content:{parts:[{inlineData:{mimeType:"image/png",data:btoa(String.fromCharCode(...pixels))}}]}}],usageMetadata:{promptTokenCount:100,candidatesTokensDetails:[{modality:"IMAGE",tokenCount:1120}]}});}
   if(String(url).includes("gemini-3.1-pro-preview:")) {audits++;const request=JSON.parse(String(init?.body));assert.equal(request.contents[0].parts[1].inlineData.mimeType,"image/png");return Response.json({candidates:[{finishReason:"STOP",content:{parts:[{text:JSON.stringify({approved:true,reason:"한국 주제에 적합한 삽화"})}]}}],usageMetadata:{promptTokenCount:100, candidatesTokenCount:30}});}
   if(init?.method==="POST") return new Response("",{status:200});
   return new Response(pixels,{headers:{"Content-Type":"image/png"}});
 };
 try {
   const first=await generatedPhoto(env,"koreabylocal","image-test","Korean restaurant ordering",0);
   const again=await generatedPhoto(env,"koreabylocal","image-test","Korean restaurant ordering",0);
   assert.equal(first.url,again.url);assert.equal(generates,1);assert.equal(audits,1);assert.ok(first.visual_review?.approved);assert.match(first.visual_review!.sha256,/^[a-f0-9]{64}$/);
   const runs=d.sqlite.prepare("SELECT model,actual FROM ai_runs ORDER BY created_at").all() as any[];assert.equal(runs.length,2);assert.ok(runs.some(run=>run.model==="gemini-3.1-flash-image" && run.actual>0.067));
   await assertReviewedPhotos(env,[first]);pixels=new Uint8Array([1,2,3]);await assert.rejects(()=>assertReviewedPhotos(env,[first]),/이미지가 변경/);
 }finally {globalThis.fetch=old;}
 });
 test("image budget exhaustion blocks provider calls and creates no unfinished generation", async () => {
 const {env,d}=environment();Object.assign(env,{AI_ENABLED:"true",AI_PROVIDER:"gemini",GEMINI_IMAGES_ENABLED:"true",GEMINI_API_KEY:"test",NATIVE_BLOG_SUPABASE_URL:"https://test.supabase.co",NATIVE_BLOG_SUPABASE_KEY:"test"});
 d.sqlite.prepare("UPDATE workspace_budget_settings SET article=0 WHERE site_id='koreabylocal'").run();let calls=0;const old=globalThis.fetch;globalThis.fetch=async()=>{calls++;throw Error("Must not charge");};
 try {await assert.rejects(()=>generatedPhoto(env,"koreabylocal","image-budget","Korean restaurant",0),BudgetWait);assert.equal(calls,0);assert.equal((d.sqlite.prepare("SELECT COUNT(*) AS n FROM creative_requests").get() as any).n,0);}finally{globalThis.fetch=old;}
 });
 test("licensed Adobe uploads receive the same actual-pixel review without image generation", async () => {
 const {env}=environment();Object.assign(env,{AI_ENABLED:"true",AI_PROVIDER:"gemini",GEMINI_API_KEY:"test",NATIVE_BLOG_SUPABASE_URL:"https://test.supabase.co"});let generated=false;const old=globalThis.fetch;
 globalThis.fetch=async(url)=>{if(String(url).includes("generativelanguage")){generated=String(url).includes("flash-image");return Response.json({candidates:[{finishReason:"STOP",content:{parts:[{text:'{"approved":true,"reason":"주제와 배경이 맞음"}'}]}}],usageMetadata:{promptTokenCount:100,candidatesTokenCount:30}});}return new Response(new Uint8Array([1,2,3]),{headers:{"Content-Type":"image/jpeg"}});};
 try {const checked=await reviewPhoto(env,"koreabylocal","stock-test","Seoul subway",{id:"licensed-one",provider:"Adobe Stock",url:"https://test.supabase.co/storage/v1/object/public/workboard-media/adobe/one.jpg",page:"https://stock.adobe.com/images/one",photographer:"Author",photographer_url:"https://stock.adobe.com",alt:"Seoul Korean subway",license_url:"https://stock.adobe.com/license-terms"});assert.equal(checked.visual_review?.approved,true);assert.equal(generated,false);}finally{globalThis.fetch=old;}
 });

 test("missing assets wait without delaying unrelated queue jobs", async () => {
 const {env,d}=environment();const {w,input}=supervisorFixture();input.translations.en.images=[];
 const payload={slug:input.slug,title:input.translations.en.title,category:input.category,input};
 d.sqlite.prepare("INSERT INTO content_jobs(id,site_id,slug,title,category,request_json,status,created_at,updated_at) VALUES('media-wait-test',?,?,?,?,'{}','agent_pending','now','now')").run(w.site_id,input.slug,input.translations.en.title,input.category);
 d.sqlite.prepare("INSERT INTO agent_workflows(job_id,topic_id,site_id,stage,status,payload_json,created_at,updated_at) VALUES('media-wait-test','topic',?,'photo_editor','pending',?,'now','now')").run(w.site_id,JSON.stringify(payload));
 const result=await advanceHarness(env) as any;
 assert.equal(result.worked,true);assert.equal(result.waiting,undefined);
 assert.equal((d.sqlite.prepare("SELECT status FROM agent_workflows WHERE job_id='media-wait-test'").get() as any).status,"media_wait");
 });

 test("licensed Adobe import stores the original once and removes its expiring download link", async () => {
 const {env,d}=environment();Object.assign(env,{NATIVE_BLOG_SUPABASE_URL:"https://test.supabase.co",NATIVE_BLOG_SUPABASE_KEY:"test"});
 d.sqlite.prepare("INSERT INTO media_imports(id,site_id,asset_id,title,tags_json,download_url,license_reference,license_state,pricing,created_at,updated_at) VALUES('import-test','koreabylocal','123','Korean restaurant','[\"restaurant\"]','https://stock-apex-images-prod-ew1.s3.eu-west-1.amazonaws.com/photo.jpg','Free Adobe Stock licence 123','purchased','free','now','now')").run();
 const old=globalThis.fetch;let gets=0,uploads=0;globalThis.fetch=async(url,init)=>{if(init?.method==="POST"){uploads++;assert.ok(String(url).includes("test.supabase.co/storage"));return new Response("",{status:200});}gets++;return new Response(new Uint8Array([1,2,3]),{headers:{"Content-Type":"image/jpeg"}});};
 try {assert.equal(await importLicensedMedia(env),true);assert.equal(await importLicensedMedia(env),false);assert.equal(gets,1);assert.equal(uploads,1);const row=d.sqlite.prepare("SELECT status,download_url FROM media_imports").get() as any;assert.equal(row.status,"complete");assert.equal(row.download_url,"");assert.equal((d.sqlite.prepare("SELECT provider FROM reusable_media").get() as any).provider,"Adobe Stock");}finally{globalThis.fetch=old;}
 });

 test("evidence-demoted approval replaces contradictory no-edit instructions", () => {
 const {w,input,research,decision}=supervisorFixture();
 const raw={...decision,instructions:"No further edits required.",claims:[{...decision.claims[0],evidence_quote:"This quotation does not exist in the supplied source"}]};
 const checked=validateSupervision(raw,w,input,research.briefs);
 assert.equal(checked.action,"edit");assert.equal(checked.claims[0].status,"unsupported");assert.ok(checked.instructions.includes("Remove or correct"));assert.ok(checked.instructions.includes(decision.claims[0].claim));assert.equal(checked.instructions.includes("No further edits required."),false);
 });

 test("review preparation bounds editor metadata without changing facts or images", () => {
 const fixture=supervisorFixture();
 const article=fixture.input.translations.en;
 const research=fixture.research;
 const input={...article,meta_description:"Verified restaurant etiquette for visitors. ".repeat(8)};
 const prepared=prepareForReview(input,research.briefs.en,"en");
 assert.ok(prepared.meta_description.length<=160);
 assert.ok(prepared.meta_description.startsWith("Verified restaurant etiquette"));
 assert.deepEqual(prepared.images,input.images);
 });

test("question headings mentioning sources count as editorial sections", () => {
 const {w,input}=supervisorFixture();
 const a={...input.translations.en,content_md:input.translations.en.content_md.replace("## What are the hours?","## What do the official sources say?")};
 assert.equal(quality(a,w,"en").signals.question_h2_count,3);
 assert.equal(quality(a,w,"en").passed,true);
});

test("model settings persist mixed providers, reject missing models and keep credentials server side",async()=>{
 const {env}=environment();env.GEMINI_API_KEY="google-test";env.ANTHROPIC_API_KEY="claude-test";
 const fetchBefore=globalThis.fetch;
 globalThis.fetch=async(url)=>Response.json(String(url).includes("googleapis")?{models:[{name:"models/gemini-3.1-flash-lite",supportedGenerationMethods:["generateContent"]}]}:{data:[{id:"claude-sonnet-5-5"}]});
 try{
  await saveModels(env,{worker:"gemini-3.1-flash-lite",supervisor:"claude-sonnet-5-5"});
  const selected=await applyModelSettings(env);
  assert.equal(workerModel(selected),"gemini-3.1-flash-lite");assert.equal(reviewModel(selected),"claude-sonnet-5-5");assert.equal(editorModel(selected),"gemini-3.1-flash-lite");
  await assert.rejects(saveModels(env,{worker:"unknown",supervisor:"claude-sonnet-5-5"}));
  await assert.rejects(saveModels(env,{worker:"gemini-3.1-flash-lite",supervisor:"claude-haiku-4-5"}));
  await assert.rejects(saveModels(env,{worker:"claude-opus-5-5",supervisor:"claude-sonnet-5-5"}));
  const response=await request("ai-models",env);
  const text=await response.text();assert.equal(response.status,200);assert.equal(text.includes("claude-test"),false);assert.equal(text.includes("google-test"),false);
  assert.equal((await request("ai-models",env,{},false)).status,401);
 }finally{globalThis.fetch=fetchBefore;}
});
test("Claude visual review sends real image bytes and records the selected model",async()=>{
 const {env,d}=environment();env.AI_ENABLED="true";env.ANTHROPIC_API_KEY="claude-test";
 const before=globalThis.fetch;let sent:any;
 globalThis.fetch=async(_url,init)=>{sent=JSON.parse(String(init?.body));return Response.json({stop_reason:"end_turn",content:[{type:"text",text:'{"approved":true,"reason":"적합"}'}],usage:{input_tokens:20,output_tokens:20}});};
 try{
  const result=await modelJson(env,"koreabylocal/vision-fixture","Inspect actual image",{},200,undefined,"claude-sonnet-5-5",[{mimeType:"image/jpeg",data:"YWJj"}]);
  assert.equal(result.data.approved,true);assert.equal(sent.model,"claude-sonnet-5-5");assert.equal(sent.messages[0].content[1].source.data,"YWJj");
  assert.equal((d.sqlite.prepare("SELECT model FROM ai_runs WHERE id=?").get(result.run_id) as any).model,"claude-sonnet-5-5");
 }finally{globalThis.fetch=before;}
});
test("Claude 5.5 requests set effort explicitly, never disable thinking and reserve room for it",async()=>{
 const {env,d}=environment();env.ANTHROPIC_API_KEY="claude-test";
 const before=globalThis.fetch;const sent:any[]=[];const reserved:number[]=[];
 globalThis.fetch=async(_url,init)=>{
  sent.push(JSON.parse(String(init?.body)));
  reserved.push((d.sqlite.prepare("SELECT reserved FROM ai_runs WHERE status='running'").get() as any).reserved);
  return Response.json({stop_reason:"end_turn",content:[{type:"thinking",thinking:"",signature:"sig"},{type:"text",text:'{"ok":true}'}],usage:{input_tokens:1000,output_tokens:100}});
 };
 try{
  for(const model of ["claude-opus-5-5","claude-sonnet-5-5","claude-haiku-5-5"] as const){
   const result=await modelJson(env,"koreabylocal/claude-shape","system",{},1000,undefined,model);
   const body=sent.at(-1);
   assert.equal(result.data.ok,true);assert.equal(body.model,model);
   assert.equal(body.output_config.effort,"medium");assert.equal(body.max_tokens,1000+4000);
   // Opus 5.5 rejects disabled thinking and budgets; none of the three accept sampling or forced tool choice.
   for(const field of ["thinking","temperature","top_p","top_k","tool_choice"])assert.equal(field in body,false);
  }
  assert.ok(reserved[0]>=5000*20/1000000);
 }finally{globalThis.fetch=before;}
});
test("Haiku 4.5 never receives an effort level, which it rejects",async()=>{
 const {env}=environment();env.ANTHROPIC_API_KEY="claude-test";env.AI_ANTHROPIC_EFFORT="low";
 const before=globalThis.fetch;let sent:any;
 globalThis.fetch=async(_url,init)=>{sent=JSON.parse(String(init?.body));return Response.json({stop_reason:"end_turn",content:[{type:"text",text:'{"ok":true}'}],usage:{input_tokens:10,output_tokens:10}});};
 try{await modelJson(env,"koreabylocal/haiku-legacy","system",{},1000,undefined,"claude-haiku-4-5");assert.equal(sent.output_config,undefined);assert.equal(sent.max_tokens,1000);}finally{globalThis.fetch=before;}
});
test("Claude defaults to Haiku 5.5 for work and prices the 5.5 family from current rates",async()=>{
 const {env,d}=environment();env.AI_PROVIDER="anthropic";env.ANTHROPIC_API_KEY="claude-test";
 assert.equal(workerModel(env),"claude-haiku-5-5");assert.equal(reviewModel(env),"claude-sonnet-5-5");
 const before=globalThis.fetch;let input=1000;
 globalThis.fetch=async()=>Response.json({stop_reason:"end_turn",content:[{type:"text",text:'{"ok":true}'}],usage:{input_tokens:input,output_tokens:100}});
 try{
  const close=(a:number,b:number)=>assert.ok(Math.abs(a-b)<1e-12,`${a} != ${b}`);
  close((await modelJson(env,"koreadecode/price-opus","system",{},1000,undefined,"claude-opus-5-5")).cost_usd,(1000*4+100*20)/1000000);
  close((await modelJson(env,"koreadecode/price-sonnet","system",{},1000,undefined,"claude-sonnet-5-5")).cost_usd,(1000*2+100*10)/1000000);
  close((await modelJson(env,"koreadecode/price-haiku","system",{},1000,undefined,"claude-haiku-5-5")).cost_usd,(1000*0.1+100*0.5)/1000000);
  input=200000;
  close((await modelJson(env,"koreadecode/price-haiku-long","system",{},1000,undefined,"claude-haiku-5-5")).cost_usd,(200000*0.5+100*2.5)/1000000);
  assert.equal((d.sqlite.prepare("SELECT COUNT(*) AS n FROM ai_runs WHERE status='complete' AND actual=reserved").get() as any).n,4);
 }finally{globalThis.fetch=before;}
});
test("a Claude safety refusal is recorded once and stops instead of retrying with more tokens",async()=>{
 const {env,d}=environment();env.ANTHROPIC_API_KEY="claude-test";
 const before=globalThis.fetch;
 globalThis.fetch=async()=>Response.json({stop_reason:"refusal",stop_details:{type:"refusal",category:"cyber",explanation:"declined"},content:[],usage:{input_tokens:100,output_tokens:0}});
 try{
  const error=await modelJson(env,"koreabylocal/refusal","system",{},1000,undefined,"claude-opus-5-5").then(()=>null,(e)=>e);
  assert.match(error.message,/AI 요청이 거절되었습니다 \(Claude 안전 정책 검사: cyber\)/);assert.equal(error.recoverable,false);
  assert.equal(classifyMessage(error.message,"writer"),"provider");
  assert.equal((d.sqlite.prepare("SELECT status FROM ai_runs").get() as any).status,"failed");
 }finally{globalThis.fetch=before;}
});
test("Claude image review rejects originals above the 10MB base64 limit before any charge",async()=>{
 const {env,d}=environment();Object.assign(env,{ANTHROPIC_API_KEY:"claude-test",AI_REVIEW_MODEL:"claude-opus-5-5",NATIVE_BLOG_SUPABASE_URL:"https://test.supabase.co"});
 const before=globalThis.fetch;let claude=0;
 globalThis.fetch=async(url)=>{if(String(url).includes("anthropic")){claude++;throw Error("Must not charge");}return new Response(new Uint8Array(7_500_001),{headers:{"Content-Type":"image/jpeg"}});};
 try{
  await assert.rejects(()=>reviewPhoto(env,"koreabylocal","big-image","Seoul",{id:"big",provider:"Adobe Stock",url:"https://test.supabase.co/storage/v1/object/public/workboard-media/adobe/big.jpg",page:"https://stock.adobe.com/images/big",photographer:"Author",photographer_url:"https://stock.adobe.com",alt:"Seoul Korea",license_url:"https://stock.adobe.com/license-terms"}),/7\.5MB 이하/);
  assert.equal(claude,0);assert.equal((d.sqlite.prepare("SELECT COUNT(*) AS n FROM ai_runs").get() as any).n,0);
 }finally{globalThis.fetch=before;}
});
test("media resume starts one adaptive batch, then at most two fresh operator rounds, retaining article and billing history",async()=>{
 const {env,d}=environment();
 d.sqlite.prepare("INSERT INTO content_jobs(id,site_id,slug,title,category,request_json,status,created_at,updated_at) VALUES('media-retry','koreadecode','media-retry','Fandom','culture','{}','media_wait','now','now')").run();
 d.sqlite.prepare("INSERT INTO agent_workflows(job_id,topic_id,site_id,stage,status,payload_json,created_at,updated_at) VALUES('media-retry','topic-retry','koreadecode','photo_editor','media_wait',?,'now','now')").run(JSON.stringify({input:{saved:true},research:{saved:true}}));
 const response=await request("automation/retry",env,{method:"POST",body:JSON.stringify({site_id:"koreadecode",job_id:"media-retry"})});assert.equal(response.status,200);
 const row=d.sqlite.prepare("SELECT status,payload_json FROM agent_workflows WHERE job_id='media-retry'").get() as any;const p=JSON.parse(row.payload_json);assert.equal(row.status,"pending");assert.equal(p.photo_retry_revision,4);assert.equal(p.input.saved,true);assert.equal(p.research.saved,true);
 for(const round of [1,2]){
  d.sqlite.prepare("UPDATE agent_workflows SET status='media_wait' WHERE job_id='media-retry'").run();
  assert.equal((await request("automation/retry",env,{method:"POST",body:JSON.stringify({site_id:"koreadecode",job_id:"media-retry"})})).status,200);
  const next=JSON.parse((d.sqlite.prepare("SELECT payload_json FROM agent_workflows WHERE job_id='media-retry'").get() as any).payload_json);
  assert.equal(next.media_round,round);assert.equal(next.photo_retry_revision,undefined);assert.equal(next.media_recovery.state,"operator_round");assert.equal(next.input.saved,true);
 }
 d.sqlite.prepare("UPDATE agent_workflows SET status='media_wait' WHERE job_id='media-retry'").run();
 assert.equal((await request("automation/retry",env,{method:"POST",body:JSON.stringify({site_id:"koreadecode",job_id:"media-retry"})})).status,409);
});

test("culture fallback search preserves the topic and excludes irrelevant official pages",()=>{
 const q=researchSearchQueries("K-pop Bias and Stan",["korea.net"]);assert.ok(q[0].includes("Bias and Stan"));assert.equal(q[0].includes("restaurant"),false);
 const wrong={evidence:"Temple food and palace visit etiquette",claim:"bias stan"};const right={evidence:"K-pop fandom: bias means a favorite idol; stan means a devoted fan"};
 assert.deepEqual(topicSourceFilter("K-pop Bias and Stan",[wrong,right]),[right]);
 assert.throws(()=>assertTopicEvidence("K-pop Bias and Stan",[wrong]),/핵심/);assert.doesNotThrow(()=>assertTopicEvidence("K-pop Bias and Stan",[right]));
});
test("FAQ extraction accepts bold question and answer labels",()=>{
 assert.deepEqual(extractFaq("**Q:** What is bias?\n**A:** A favorite idol.\n\n**Q:** What is stan?\n**A:** A devoted fan."),[{question:"What is bias?",answer:"A favorite idol."},{question:"What is stan?",answer:"A devoted fan."}]);
});

test("confirmed visual rejection schedules only one adaptive batch and unknown outcomes do not",()=>{
 const payload:any={input:{saved:true},recovery:{old:true}};
 assert.equal(planMediaRecovery(payload,new Error("Unknown paid response")),false);
 assert.equal(planMediaRecovery(payload,new ImageCandidatesRejected(1,["가짜 문자", "손가락 왜곡"])),true);
 assert.equal(payload.photo_retry_revision,4);assert.equal(payload.input.saved,true);assert.equal(payload.media_recovery.slot,1);
 assert.equal(planMediaRecovery(payload,new ImageCandidatesRejected(1,["Rejected again"])),false);
 assert.ok(recoveryScene("K-pop fandom",["손가락 왜곡"]).includes("without people"));
});
test("adaptive batch reuses an already approved slot without a paid request",async()=>{
 const {env,d}=environment();Object.assign(env,{AI_PROVIDER:"gemini",GEMINI_IMAGES_ENABLED:"true",GEMINI_API_KEY:"test",NATIVE_BLOG_SUPABASE_KEY:"test",MEDIA_GENERATION_REVISION:4});
 const photo={id:"koreabylocal-cache-photo-gemini-image-v3-0-0",url:"https://test.supabase.co/one.jpg",visual_review:{approved:true,policy:"korea-topic-photographic-v3"}};
 d.sqlite.prepare("INSERT INTO creative_requests(id,site_id,kind,prompt,status,result_json,created_at,updated_at) VALUES(?,'koreabylocal','image','old','complete',?,'now','now')").run(photo.id,JSON.stringify(photo));
 const before=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;throw Error("No paid retry");};
 try{const restored=await generatedPhoto(env,"koreabylocal","cache-photo","Korean scene",0);assert.equal(restored.id,photo.id);assert.equal(restored.fresh,false);assert.equal(calls,0);}finally{globalThis.fetch=before;}
});
test("temporary original image fetch failure is retryable before making a paid review call",async()=>{
 const {env}=environment();const before=globalThis.fetch;let calls=0;
 globalThis.fetch=async()=>{calls++;return new Response("temporary",{status:503});};
 try{await assert.rejects(()=>reviewPhoto(env,"koreabylocal","fetch-wait","Seoul",{id:"one",provider:"Adobe Stock",url:"https://dhdjuldbdzbeddsggroh.supabase.co/storage/v1/object/public/workboard-media/adobe/one.jpg",page:"https://stock.adobe.com/images/one",photographer:"Author",photographer_url:"https://stock.adobe.com",alt:"Seoul Korea",license_url:"https://stock.adobe.com/license-terms"}),ProviderWait);assert.equal(calls,1);}finally{globalThis.fetch=before;}
});

test("photo workflow recovers confirmed rejection once then waits for originals without paid loops",async()=>{
 const {env,d}=environment();Object.assign(env,{AI_PROVIDER:"gemini",GEMINI_API_KEY:"test",GEMINI_IMAGES_ENABLED:"true",NATIVE_BLOG_SUPABASE_KEY:"test",MEDIA_POLICY:"adobe-generated"});
 const {w,input}=supervisorFixture();input.translations.en.images=[];input.translations.en.primary_keyword="unique-media-recovery";
 const brief=await mediaBrief(input.translations.en,w);
 const slug="bounded-photo-recovery",payload={slug,title:input.translations.en.title,input};
 d.sqlite.prepare("INSERT INTO content_jobs(id,site_id,slug,title,category,request_json,status,created_at,updated_at) VALUES('bounded-photo',?,?,?,'culture','{}','agent_pending','now','now')").run(w.site_id,slug,payload.title);
 d.sqlite.prepare("INSERT INTO agent_workflows(job_id,topic_id,site_id,stage,status,payload_json,created_at,updated_at) VALUES('bounded-photo','bounded-topic',?,'photo_editor','pending',?,'now','now')").run(w.site_id,JSON.stringify(payload));
 const insert=d.sqlite.prepare("INSERT INTO creative_requests(id,site_id,kind,prompt,status,result_json,created_at,updated_at) VALUES(?,?,?,'old','complete',?,'now','now')");
 for(const rev of [3,4])for(const variant of [0,1]){
  const id=imageRequestId(w.site_id,slug,rev,0,variant,brief);const review={approved:false,reason:"가짜 문자와 손가락 왜곡",policy:"korea-topic-photographic-v3"};
  const photo={id,url:"https://dhdjuldbdzbeddsggroh.supabase.co/storage/v1/object/public/workboard-media/gemini/test.jpg",alt:"Seoul Korea",provider:"Gemini",visual_review:review};
  insert.run(id,w.site_id,"image",JSON.stringify(photo));insert.run(w.site_id+'-'+slug+'-visual-v3-'+id+'-b'+brief.key.slice(0,16)+'-s0',w.site_id,"visual_review",JSON.stringify(review));
 }
 const before=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;throw Error("No duplicate paid calls");};
 try{
  const first=await advanceHarness(env) as any;assert.equal(first.recovering,true);
  let row=d.sqlite.prepare("SELECT status,payload_json FROM agent_workflows WHERE job_id='bounded-photo'").get() as any;assert.equal(row.status,"pending");assert.equal(JSON.parse(row.payload_json).photo_retry_revision,4);
  const second=await advanceHarness(env) as any;assert.equal(second.recovering,true);
  const assigned=d.sqlite.prepare("SELECT payload_json FROM agent_workflows WHERE job_id='bounded-photo'").get() as any;
  assert.equal(JSON.parse(assigned.payload_json).media_repair.slot,0);
  // The final strategy also has a receipt. Once rejected it must wait, never submit again.
  const repaired=imageRequestId(w.site_id,slug,5,0,0,brief);
  const rejectedPhoto={id:repaired,url:"https://dhdjuldbdzbeddsggroh.supabase.co/storage/v1/object/public/workboard-media/gemini/repair.jpg",alt:"Seoul Korea",provider:"Gemini",visual_review:{approved:false,reason:"still distorted",policy:"korea-topic-photographic-v3"}};
  insert.run(repaired,w.site_id,"image",JSON.stringify(rejectedPhoto));insert.run(w.site_id+'-'+slug+'-visual-v3-'+repaired+'-b'+brief.key.slice(0,16)+'-s0',w.site_id,"visual_review",JSON.stringify(rejectedPhoto.visual_review));
  const third=await advanceHarness(env) as any;assert.equal(third.media_wait,true);
  row=d.sqlite.prepare("SELECT status,payload_json FROM agent_workflows WHERE job_id='bounded-photo'").get() as any;assert.equal(row.status,"media_wait");assert.equal(JSON.parse(row.payload_json).media_recovery.state,"needs_resource");assert.ok(JSON.parse(row.payload_json).input);assert.equal(calls,0);
 }finally{globalThis.fetch=before;}
});

test("repeated editorial misses escalate once to senior correction, not unlimited review rounds",()=>{
 const p:any={};assert.equal(planFinalCorrection(p,{action:"edit",round:2}),false);assert.equal(planFinalCorrection(p,{action:"edit",round:3}),true);assert.equal(p.final_repair_state,"assigned");assert.equal(planFinalCorrection(p,{action:"edit",round:3}),false);assert.equal(planFinalCorrection({}, {action:"research",round:3}),false);
});
test("exhausted ordinary edit workflow is recovered only once at its existing senior assignment",async()=>{
 const {env,d}=environment();const {w,input,research,decision}=supervisorFixture();
 const payload={slug:input.slug,input,research,supervisor_rounds:3,supervision:[{...decision,action:"edit",round:3,run_id:"final-fix",instructions:"Delete unsupported statement"}]};
 d.sqlite.prepare("INSERT INTO content_jobs(id,site_id,slug,title,category,request_json,status,created_at,updated_at) VALUES('senior-final',?,?,?,'culture','{}','review','now','now')").run(w.site_id,input.slug,input.translations.en.title);
 d.sqlite.prepare("INSERT INTO agent_workflows(job_id,topic_id,site_id,stage,status,payload_json,error,created_at,updated_at) VALUES('senior-final','final-topic',?,'supervisor','failed',?,'자동 보완 한도에 도달했습니다.','now','now')").run(w.site_id,JSON.stringify(payload));
 await recoverWorkflows(env);let row=d.sqlite.prepare("SELECT stage,status,payload_json FROM agent_workflows").get() as any;assert.equal(row.stage,"editor");assert.equal(row.status,"pending");assert.equal(JSON.parse(row.payload_json).supervisor_rounds,3);assert.equal(JSON.parse(row.payload_json).final_repair_attempted,true);
 d.sqlite.prepare("UPDATE agent_workflows SET stage='supervisor',status='failed'").run();await recoverWorkflows(env);row=d.sqlite.prepare("SELECT status FROM agent_workflows").get() as any;assert.equal(row.status,"failed");
});

function stalledJob(d:any,id:string,stage:string,status:string,payload:any,site="koreadecode",error:string|null=null){
 d.sqlite.prepare("INSERT INTO content_jobs(id,site_id,slug,title,category,request_json,status,created_at,updated_at) VALUES(?,?,?,?,'Travel','{}','review','now','now')").run(id,site,payload.slug,payload.title||"Stalled");
 d.sqlite.prepare("INSERT INTO agent_workflows(job_id,topic_id,site_id,stage,status,payload_json,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'now','now')").run(id,"topic-"+id,site,stage,status,JSON.stringify(payload),error);
}
function anthropic(data:unknown,stop="end_turn"){return Response.json({stop_reason:stop,usage:{input_tokens:100,output_tokens:100},content:stop==="end_turn"?[{type:"text",text:JSON.stringify(data)}]:[]});}

test("each role gets its own bounded recovery and the repeat uses a larger output ceiling",async()=>{
 const {env,d}=environment();env.ANTHROPIC_API_KEY="test";
 const {input,research,decision}=supervisorFixture();
 stalledJob(d,"per-role",  "supervisor","pending",{title:input.translations.en.title,slug:input.slug,input,research});
 const original=globalThis.fetch;const seen:{role:string,max:number}[]=[];let supervisor=0,editor=0;
 globalThis.fetch=async(_url,init)=>{
  const body=JSON.parse(String(init?.body));
  if(body.system.includes("senior editorial supervisor")){seen.push({role:"supervisor",max:body.max_tokens});return ++supervisor===1?anthropic(null,"max_tokens"):anthropic({...decision,action:"edit",instructions:"Remove the unsupported claim."});}
  if(body.system.includes("senior correction editor")){seen.push({role:"editor",max:body.max_tokens});return ++editor===1?anthropic(null,"max_tokens"):anthropic(input.translations.en);}
  throw Error("unexpected call");
 };
 try{
  for(let i=0;i<4;i++)await advanceHarness(env);
  const state=d.sqlite.prepare("SELECT stage,status,payload_json FROM agent_workflows WHERE job_id='per-role'").get() as any;
  // Before: one shared counter let the supervisor consume the only retry, so the truncated editor stopped the job.
  assert.equal(state.stage,"photo_editor");assert.equal(state.status,"pending");
  // Each Claude 5.5 ceiling also carries 4000 tokens of medium-effort thinking room.
  assert.deepEqual(seen,[{role:"supervisor",max:10000},{role:"supervisor",max:16000},{role:"editor",max:11000},{role:"editor",max:18000}]);
  assert.deepEqual(JSON.parse(state.payload_json).retries,{"supervisor/0":1,"editor/1":1});
  const waits=d.sqlite.prepare("SELECT agent,error FROM agent_steps WHERE status='waiting' ORDER BY started_at").all() as any[];
  assert.equal(waits.length,2);assert.ok(waits.every(w=>w.error.includes(`자동 복구 1/${AUTO_RETRY_LIMIT}`)));
 }finally{globalThis.fetch=original;}
});

test("a malformed preliminary verifier answer is recovered once instead of stopping the job",async()=>{
 const {env,d}=environment();env.ANTHROPIC_API_KEY="test";
 const {input,research,decision}=supervisorFixture();
 stalledJob(d,"verifier-format","verifier","pending",{title:input.translations.en.title,slug:input.slug,input,research});
 const original=globalThis.fetch;let calls=0;
 globalThis.fetch=async()=>++calls===1?Response.json({stop_reason:"end_turn",usage:{input_tokens:100,output_tokens:100},content:[{type:"text",text:"not json at all"}]}):anthropic({passed:true,reason:"ok",claims:decision.claims});
 try{
  await advanceHarness(env);
  assert.equal((d.sqlite.prepare("SELECT status FROM agent_workflows").get() as any).status,"pending");
  await advanceHarness(env);
  const state=d.sqlite.prepare("SELECT stage,status FROM agent_workflows").get() as any;
  assert.equal(state.stage,"supervisor");assert.equal(state.status,"pending");assert.equal(calls,2);
 }finally{globalThis.fetch=original;}
});

test("a repeated senior research request becomes a deletion assignment instead of a stop",async()=>{
 const {env,d}=environment();env.ANTHROPIC_API_KEY="test";
 const {input,research,decision}=supervisorFixture();
 stalledJob(d,"research-twice","supervisor","pending",{title:input.translations.en.title,slug:input.slug,input,research,supervisor_rounds:1,supervisor_researches:1});
 const original=globalThis.fetch;let calls=0;
 globalThis.fetch=async()=>{calls++;return anthropic({...decision,action:"research",instructions:"Find a K-pop glossary source.",claims:[{lang:"en",claim:"Stan means a devoted fan",status:"unsupported"}]});};
 try{
  const result=await advanceHarness(env) as any;
  assert.equal(result.error,undefined);
  const state=d.sqlite.prepare("SELECT stage,status,payload_json FROM agent_workflows").get() as any;
  assert.equal(state.stage,"editor");assert.equal(state.status,"pending");
  const saved=JSON.parse(state.payload_json),last=saved.supervision.at(-1);
  assert.equal(last.action,"edit");assert.equal(last.converted_from,"research");
  assert.ok(last.instructions.includes("Stan means a devoted fan"));assert.ok(last.instructions.includes("Do not add new facts"));
  assert.equal(saved.supervisor_researches,1);assert.equal(calls,1);
 }finally{globalThis.fetch=original;}
 const {w}=supervisorFixture();
 const lastRound={...decision,action:"research",claims:[],round:3,model:"m",run_id:"r",at:"now"} as any;
 // With no named claim there is nothing safe to delete, so the stop stays for a person.
 assert.equal(convertExhaustedResearch(lastRound,{input,supervisor_researches:0},w).action,"research");
 assert.equal(convertExhaustedResearch({...lastRound,round:1},{input,supervisor_researches:0},w).action,"research");
 const converted=convertExhaustedResearch({...lastRound,claims:[{lang:"en",claim:"Unsupported",status:"unsupported"}]},{input,supervisor_researches:0},w);
 assert.equal(converted.action,"edit");assert.ok(converted.reason.includes("마지막 검토 라운드"));assert.equal(converted.reason.includes("이미 한 차례"),false);
});

test("an answer that never arrived keeps its reservation and is not repeated automatically",async()=>{
 const {env,d}=environment();env.ANTHROPIC_API_KEY="test";
 const {input,research}=supervisorFixture();
 stalledJob(d,"timeout","supervisor","pending",{title:input.translations.en.title,slug:input.slug,input,research});
 const original=globalThis.fetch;let calls=0;
 globalThis.fetch=async()=>{calls++;throw new DOMException("The operation timed out.","TimeoutError");};
 try{
  await advanceHarness(env);await advanceHarness(env);
  const state=d.sqlite.prepare("SELECT status,payload_json FROM agent_workflows").get() as any;
  assert.equal(state.status,"failed");assert.equal(calls,1);
  assert.equal(JSON.parse(state.payload_json).last_failure.kind,"unknown");
  assert.ok((d.sqlite.prepare("SELECT error FROM agent_workflows").get() as any).error.includes("비용이 확인되지 않아"));
  const run=d.sqlite.prepare("SELECT actual,reserved FROM ai_runs").get() as any;
  assert.equal(run.actual,null);assert.ok(run.reserved>0);
 }finally{globalThis.fetch=original;}
});

test("an expired lease is closed everywhere and waits for reconciliation instead of a blind replay",async()=>{
 const {env,d}=environment();
 const {input,research}=supervisorFixture();
 stalledJob(d,"lost-lease","editor","running",{slug:input.slug,input,research,supervisor_rounds:1});
 d.sqlite.prepare("UPDATE agent_workflows SET lease_until='2026-10-01T00:12:00Z'").run();
 d.sqlite.prepare("INSERT INTO agent_steps(id,job_id,agent,status,started_at) VALUES('lost-step','lost-lease','editor','running','2026-10-01T00:00:00Z')").run();
 d.sqlite.prepare("INSERT INTO agent_steps(id,job_id,agent,status,started_at) VALUES('orphan-step','other-job','writer','running','2026-10-01T00:00:00Z')").run();
 d.sqlite.prepare("INSERT INTO ai_runs(id,article_key,month,week,reserved,status,created_at) VALUES('lost-run',?,'2026-10','x',0.2,'running','2026-10-01T00:00:00Z')").run(`koreadecode/${input.slug}`);
 assert.equal(await expireLeases(env,Date.parse("2026-10-02T00:00:00Z")),1);
 assert.equal((d.sqlite.prepare("SELECT status FROM agent_workflows").get() as any).status,"interrupted");
 assert.deepEqual((d.sqlite.prepare("SELECT status FROM agent_steps ORDER BY id").all() as any[]).map(r=>r.status),["interrupted","interrupted"]);
 const run=d.sqlite.prepare("SELECT status,reserved,actual FROM ai_runs").get() as any;
 assert.equal(run.status,"interrupted");assert.equal(run.reserved,0.2);assert.equal(run.actual,null);
 assert.equal((d.sqlite.prepare("SELECT status FROM content_jobs").get() as any).status,"review");
 await recoverWorkflows(env);
 assert.equal((d.sqlite.prepare("SELECT status FROM agent_workflows").get() as any).status,"interrupted");
});

test("recovery never hides an earlier unknown charge, never overwrites an operator edit and leaves a visible record",async()=>{
 const make=()=>{const {env,d}=environment();const {input,research}=supervisorFixture();
  stalledJob(d,"legacy","editor","failed",{slug:input.slug,input,research,supervisor_rounds:1},"koreadecode","AI 응답 형식을 확인하지 못했습니다.");
  d.sqlite.prepare("UPDATE content_jobs SET request_json=?").run(JSON.stringify(input));
  d.sqlite.prepare("INSERT INTO agent_steps(id,job_id,agent,status,started_at) VALUES('role','legacy','editor','failed','2026-10-10T00:00:00Z')").run();
  return {env,d,key:`koreadecode/${input.slug}`};};
 const status=(d:any)=>(d.sqlite.prepare("SELECT status FROM agent_workflows").get() as any).status;
 // An unknown run made by the role stays decisive even when a newer recheck settled.
 let {env,d,key}=make();
 d.sqlite.prepare("INSERT INTO ai_runs(id,article_key,month,week,reserved,actual,status,created_at) VALUES('unknown',?,'2026-10','x',0.1,NULL,'failed','2026-10-10T00:00:01Z')").run(key);
 d.sqlite.prepare("INSERT INTO ai_runs(id,article_key,month,week,reserved,actual,status,created_at) VALUES('recheck',?,'2026-10','x',0.01,0.01,'complete','2026-10-10T01:00:00Z')").run(key);
 await recoverWorkflows(env);assert.equal(status(d),"failed");
 // A draft the operator edited after the stop is theirs.
 ({env,d,key}=make());
 d.sqlite.prepare("INSERT INTO ai_runs(id,article_key,month,week,reserved,actual,status,created_at) VALUES('known',?,'2026-10','x',0.1,0.1,'failed','2026-10-10T00:00:01Z')").run(key);
 d.sqlite.prepare("UPDATE content_jobs SET request_json='{\"edited\":true}'").run();
 await recoverWorkflows(env);assert.equal(status(d),"failed");
 // Legacy checkpoints keep the retry they already spent.
 ({env,d,key}=make());
 d.sqlite.prepare("INSERT INTO ai_runs(id,article_key,month,week,reserved,actual,status,created_at) VALUES('known',?,'2026-10','x',0.1,0.1,'failed','2026-10-10T00:00:01Z')").run(key);
 d.sqlite.prepare("UPDATE agent_workflows SET payload_json=jsonb_set(payload_json::jsonb,'{format_retries}','1')::text").run();
 await recoverWorkflows(env);assert.equal(status(d),"failed");
 // Otherwise one visible repeat.
 ({env,d,key}=make());
 d.sqlite.prepare("INSERT INTO ai_runs(id,article_key,month,week,reserved,actual,status,created_at) VALUES('known',?,'2026-10','x',0.1,0.1,'failed','2026-10-10T00:00:01Z')").run(key);
 await recoverWorkflows(env);assert.equal(status(d),"pending");
 assert.ok((d.sqlite.prepare("SELECT error FROM agent_steps WHERE status='waiting'").get() as any).error.includes("자동 복구 1/1"));
 d.sqlite.prepare("UPDATE agent_workflows SET status='failed'").run();
 await recoverWorkflows(env);assert.equal(status(d),"failed");
});

test("Aside-owned workspaces are never resumed by Cloudflare recovery",async()=>{
 const {env,d}=environment();
 d.sqlite.prepare("UPDATE workspace_records SET config_json=jsonb_set(config_json::jsonb,'{schedule,owner}','\"aside\"')::text WHERE site_id='korea-buy-list'").run();
 stalledJob(d,"aside-job","editor","failed",{slug:"aside-slug"},"korea-buy-list","AI 답변이 완결되지 않았습니다. 출력 복구가 필요합니다.");
 await recoverWorkflows(env);
 assert.equal((d.sqlite.prepare("SELECT status FROM agent_workflows").get() as any).status,"failed");
 assert.equal((d.sqlite.prepare("SELECT status FROM content_jobs").get() as any).status,"review");
});

test("legacy failure messages map to recovery classes and retries stay bounded per role and round",()=>{
 assert.equal(classifyMessage("AI 답변이 완결되지 않았습니다. 자동 재시도하지 않았습니다.","supervisor"),"incomplete");
 assert.equal(classifyMessage("AI 응답 형식을 확인하지 못했습니다.","verifier"),"malformed");
 assert.equal(classifyMessage("독립적인 출처를 2개 이상 확보하지 못했습니다. 검색 결과 0개","researcher"),"evidence");
 assert.equal(classifyMessage("상위 검토: 근거 없음. 자동 보완 한도에 도달했습니다.","supervisor"),"review");
 assert.equal(classifyMessage("원격에 같은 slug가 있거나 조회가 실패했습니다.","publisher"),"other");
 const payload:any={supervisor_rounds:2};
 assert.equal(planAutoRetry(payload,"editor","incomplete",true),1);
 assert.equal(planAutoRetry(payload,"editor","incomplete",true),0);
 assert.equal(planAutoRetry(payload,"writer","malformed",false),0);
 assert.equal(planAutoRetry(payload,"publisher","malformed",true),0);
 assert.equal(planAutoRetry(payload,"photo_editor","incomplete",true),0);
 assert.equal(planAutoRetry(payload,"supervisor","review",true),0);
 payload.supervisor_rounds=3;assert.equal(planAutoRetry(payload,"editor","incomplete",true),1);
 assert.equal(boostedTokens(7000,0),7000);assert.equal(boostedTokens(7000,1),14000);assert.equal(boostedTokens(12000,1),16000);assert.equal(boostedTokens(20000,1),20000);
 assert.equal(classifyMessage("AI 응답을 받지 못했습니다 (시간 초과 또는 연결 오류). 비용이 확인되지 않아 자동 재시도하지 않았습니다.","editor"),"unknown");
 assert.equal(planAutoRetry({},"editor","unknown",true),0);
});

test("corrective image scenes never forbid the subject a transport or street topic is about",()=>{
 const transport=recoveryScene("Seoul Transport Comparison: Subway, Bus, or Taxi?",["택시 표시등 글자"]);
 assert.equal(/No [^.]*\bvehicles\b/.test(transport),false);assert.ok(transport.includes("completely blank surfaces"));
 const walk=recoveryScene("How do you plan a local Seoul neighbourhood walk?",[]);
 assert.equal(/No [^.]*\bstreets\b/.test(walk),false);assert.ok(walk.includes("residential streets"));
 const greeting=recoveryScene("Korean greetings and bowing",[]);
 assert.ok(greeting.includes("No unrelated vehicles or streets"));
 assert.equal(recoveryScene("Business etiquette in Seoul",[]).includes("completely blank surfaces"),false);
});

test("an empty image answer counts as one candidate, the batch continues and the provider reason is kept",async()=>{
 const {env,d}=environment();Object.assign(env,{AI_ENABLED:"true",AI_PROVIDER:"gemini",GEMINI_IMAGES_ENABLED:"true",GEMINI_API_KEY:"test",NATIVE_BLOG_SUPABASE_URL:"https://test.supabase.co",NATIVE_BLOG_SUPABASE_KEY:"test",MEDIA_GENERATION_REVISION:4,MEDIA_RECOVERY_REASONS:["택시 표시등에 글자"]});
 const topic="Seoul Transport Comparison: Subway, Bus, or Taxi?";const pixels=new Uint8Array([137,80,78,71,13,10,26,10]);
 const old=globalThis.fetch;const prompts:string[]=[];let audits=0;
 globalThis.fetch=async(url,init)=>{
  if(String(url).includes("gemini-3.1-flash-image:")){prompts.push(JSON.parse(String(init?.body)).contents[0].parts[0].text);
   return prompts.length===1?Response.json({candidates:[{finishReason:"IMAGE_OTHER",content:{parts:[]}}],usageMetadata:{promptTokenCount:535}}):Response.json({candidates:[{content:{parts:[{inlineData:{mimeType:"image/png",data:btoa(String.fromCharCode(...pixels))}}]}}],usageMetadata:{promptTokenCount:535,candidatesTokensDetails:[{modality:"IMAGE",tokenCount:1120}]}});}
  if(String(url).includes("gemini-3.1-pro-preview:")){audits++;return Response.json({candidates:[{finishReason:"STOP",content:{parts:[{text:JSON.stringify({approved:true,reason:"글자 없는 교통 삽화"})}]}}],usageMetadata:{promptTokenCount:100,candidatesTokenCount:20}});}
  if(init?.method==="POST")return new Response("",{status:200});
  return new Response(pixels,{headers:{"Content-Type":"image/png"}});
 };
 try{
  const photo=await generatedPhoto(env,"koreadecode","transport",topic,0);
  assert.ok(photo.id.endsWith("-v4-0-1"));assert.equal(photo.visual_review?.approved,true);assert.equal(prompts.length,2);assert.equal(audits,1);
  const empty=d.sqlite.prepare("SELECT status,error FROM creative_requests WHERE id='koreadecode-transport-gemini-image-v4-0-0'").get() as any;
  assert.equal(empty.status,"no_image");assert.ok(empty.error.includes("IMAGE_OTHER"));
  // Recovery preserves real vehicles and photographic quality rather than flattening them.
  assert.ok(prompts[0].includes("photographic realism"));
  // The second slot must still show recognizable transport; an abstract card scene was rejected as off-topic.
  const second=await generatedPhoto(env,"koreadecode","transport",topic,1);
  assert.ok(prompts.at(-1)!.includes("city bus")&&prompts.at(-1)!.includes("taxi"));assert.equal(second.visual_review?.approved,true);
  assert.equal(/No [^.]*\bvehicles\b/.test(prompts[0]),false);assert.ok(prompts[0].includes("photographic editorial image"));
 }finally{globalThis.fetch=old;}
});

test("a legacy empty-image record is skipped without a paid repeat",async()=>{
 const {env,d}=environment();Object.assign(env,{AI_ENABLED:"true",AI_PROVIDER:"gemini",GEMINI_IMAGES_ENABLED:"true",GEMINI_API_KEY:"test",NATIVE_BLOG_SUPABASE_URL:"https://test.supabase.co",NATIVE_BLOG_SUPABASE_KEY:"test",MEDIA_GENERATION_REVISION:4});
 d.sqlite.prepare("INSERT INTO creative_requests(id,site_id,kind,prompt,status,error,created_at,updated_at) VALUES('koreadecode-legacy-gemini-image-v4-0-0','koreadecode','image','old','failed','No image returned','now','now')").run();
 const old=globalThis.fetch;let generates=0;
 globalThis.fetch=async(url,init)=>{
  if(String(url).includes("gemini-3.1-flash-image:")){generates++;return Response.json({candidates:[{finishReason:"NO_IMAGE",content:{parts:[{text:"Cannot draw that."}]}}],usageMetadata:{promptTokenCount:500}});}
  throw Error("unexpected "+url);
 };
 try{
  await assert.rejects(()=>generatedPhoto(env,"koreadecode","legacy","Korean greetings",0),(e:any)=>e instanceof ImageCandidatesRejected&&e.reasons.length===2&&e.reasons.every((r:string)=>r.includes("이미지가 생성되지 않았습니다")));
  assert.equal(generates,1);
  const second=d.sqlite.prepare("SELECT status,error FROM creative_requests WHERE id='koreadecode-legacy-gemini-image-v4-0-1'").get() as any;
  assert.equal(second.status,"no_image");assert.ok(second.error.includes("NO_IMAGE — Cannot draw that."));
  await assert.rejects(()=>generatedPhoto(env,"koreadecode","legacy","Korean greetings",0),ImageCandidatesRejected);assert.equal(generates,1);
  assert.ok(new NoImageReturned("X").message.includes("MEDIA_REVIEW"));
 }finally{globalThis.fetch=old;}
});

test("image recovery preserves photographic quality and a visible transport subject",()=>{const scene=recoveryScene("Seoul subway bus taxi comparison",["택시 문자"]);assert.ok(scene.includes("photographic realism"));assert.ok(scene.includes("actual vehicles"));assert.ok(scene.includes("generic card reader"));assert.equal(scene.includes("Use clean flat shapes"),false);});

test("single-language Claude senior audit uses a bounded output reservation",async()=>{const {env}=environment();env.AI_PROVIDER="anthropic";env.ANTHROPIC_API_KEY="test";const {w,input,research,decision}=supervisorFixture();let maxTokens=0;const before=globalThis.fetch;globalThis.fetch=async(_url,init)=>{maxTokens=JSON.parse(String(init?.body)).max_tokens;return Response.json({stop_reason:"end_turn",content:[{type:"text",text:JSON.stringify(decision)}],usage:{input_tokens:100,output_tokens:100}});};try{const report=await supervise(env,w,{slug:input.slug,input,research});assert.equal(report.action,"approve");assert.equal(maxTokens,6000+4000);}finally{globalThis.fetch=before;}});

test("lean senior audit preserves verified quote windows and the full original evidence",async()=>{const {env}=environment();env.AI_PROVIDER="anthropic";env.ANTHROPIC_API_KEY="test";const {w,input,research,decision}=supervisorFixture();const original="navigation ".repeat(2000)+research.briefs.en.sources[0].evidence;research.briefs.en.sources[0].evidence=original;let sent:any;const before=globalThis.fetch;globalThis.fetch=async(_url,init)=>{sent=JSON.parse(String(init?.body));return Response.json({stop_reason:"end_turn",content:[{type:"text",text:JSON.stringify(decision)}],usage:{input_tokens:100,output_tokens:100}});};try{const report=await supervise(env,w,{slug:input.slug,input,research,compact_audit:true,supervision:[{...decision,round:1}]});const body=JSON.parse(sent.messages[0].content);const evidence=body.research_evidence.en.sources[0].evidence;assert.equal(report.action,"approve");assert.ok(evidence.includes(decision.claims[0].evidence_quote));assert.ok(evidence.length<2000);assert.equal(research.briefs.en.sources[0].evidence,original);}finally{globalThis.fetch=before;}});

test("operator correction permits one new independent audit only against the prior review id",async()=>{const {env}=environment();env.AI_PROVIDER="anthropic";env.ANTHROPIC_API_KEY="test";const {w,input,research,decision}=supervisorFixture();const payload:any={slug:input.slug,input,research,final_repair_attempted:true,supervisor_rounds:4,supervision:[{...decision,run_id:"prior-reviewed"}],operator_review_revision:{prior_run_id:"different",reason:"User approved completing corrected revision"}};let calls=0;const before=globalThis.fetch;globalThis.fetch=async()=>{calls++;return Response.json({stop_reason:"end_turn",content:[{type:"text",text:JSON.stringify(decision)}],usage:{input_tokens:100,output_tokens:100}});};try{await assert.rejects(()=>supervise(env,w,payload));assert.equal(calls,0);payload.operator_review_revision.prior_run_id="prior-reviewed";const report=await supervise(env,w,payload);assert.equal(report.round,5);assert.equal(report.action,"approve");assert.equal(calls,1);payload.supervisor_rounds=5;await assert.rejects(()=>supervise(env,w,payload));assert.equal(calls,1);}finally{globalThis.fetch=before;}});

test("second operator deletion check remains bounded and uses the same senior model",async()=>{const {env}=environment();env.AI_PROVIDER="anthropic";env.ANTHROPIC_API_KEY="test";const {w,input,research,decision}=supervisorFixture();const payload:any={slug:input.slug,input,research,final_repair_attempted:true,supervisor_rounds:5,supervision:[{...decision,run_id:"last-review"}],operator_review_revision:{prior_run_id:"last-review",sequence:2,reason:"Delete the remaining unsupported wording"}};let sent:any;const before=globalThis.fetch;globalThis.fetch=async(_url,init)=>{sent=JSON.parse(String(init?.body));return Response.json({stop_reason:"end_turn",content:[{type:"text",text:JSON.stringify(decision)}],usage:{input_tokens:100,output_tokens:100}});};try{const report=await supervise(env,w,payload);assert.equal(report.round,6);assert.equal(report.model,"claude-sonnet-5-5");assert.equal(sent.output_config.effort,"low");assert.equal(sent.max_tokens,4000+2000);payload.operator_review_revision.sequence=3;payload.supervisor_rounds=6;await assert.rejects(()=>supervise(env,w,payload));}finally{globalThis.fetch=before;}});


test("source-grounded completion requires an explicit scope and cannot exceed round seven", async () => {
  const {env}=environment();env.AI_PROVIDER="anthropic";env.ANTHROPIC_API_KEY="test";
  const {w,input,research,decision}=supervisorFixture();
  const payload:any={slug:input.slug,input,research,final_repair_attempted:true,supervisor_rounds:6,supervision:[{...decision,run_id:"last-review"}],operator_review_revision:{prior_run_id:"last-review",sequence:3,reason:"Rebuild only supported facts"}};
  let calls=0;let sent:any;const before=globalThis.fetch;
  globalThis.fetch=async(_url,init)=>{calls++;sent=JSON.parse(String(init?.body));return Response.json({stop_reason:"end_turn",content:[{type:"text",text:JSON.stringify(decision)}],usage:{input_tokens:100,output_tokens:100}});};
  try {
    await assert.rejects(()=>supervise(env,w,payload));assert.equal(calls,0);
    payload.operator_review_revision.scope="source-grounded-rebuild";
    const report=await supervise(env,w,payload);
    assert.equal(report.round,7);assert.equal(report.action,"approve");
    assert.equal(sent.max_tokens,2500+2000);assert.equal(sent.output_config.effort,"low");
    assert.match(JSON.parse(sent.messages[0].content).today,/^\d{4}-\d{2}-\d{2}$/);
    payload.supervisor_rounds=7;
    await assert.rejects(()=>supervise(env,w,payload));assert.equal(calls,1);
  } finally {globalThis.fetch=before;}
});


test("exhausted image wait reports the latest slot instead of the first batch failure",()=>{
 const payload:any={};
 assert.equal(planMediaRecovery(payload,new ImageCandidatesRejected(0,["old signs"])),true);
 recordMediaResourceWait(payload,new ImageCandidatesRejected(1,["new signs","new labels"]));
 assert.equal(payload.media_recovery.state,"needs_resource");
 assert.equal(payload.media_recovery.slot,1);
 assert.deepEqual(payload.media_recovery.reasons,["new signs","new labels"]);
 assert.equal(payload.media_recovery.attempt,1);
 assert.equal(payload.photo_retry_revision,4);
 assert.equal(planMediaRecovery(payload,new ImageCandidatesRejected(1,["no extra generation"])),false);
});

test("neighborhood recovery avoids text-prone commercial facades without flattening the image",()=>{
 const scene=recoveryScene("Seoul neighbourhood comparison",["fake shop signs"]);
 assert.ok(scene.includes("residential streets"));
 assert.ok(scene.includes("exclude shops, market stalls, storefronts, billboards and signs entirely"));
 assert.ok(scene.includes("photographic realism"));
});


test("targeted media repair is once per slot and forbidden for unknown outcomes",()=>{
 const p:any={photo_retry_revision:4};const e=new ImageCandidatesRejected(0,["fake signs"]);
 assert.equal(planMediaRepair(p,e,false),false);
 assert.equal(planMediaRepair(p,e,true),true);
 assert.equal(planMediaRepair(p,e,true),false);
 assert.equal(planMediaRepair(p,new ImageCandidatesRejected(1,["bad hands"]),true),true);
 assert.equal(planMediaRepair(p,e,true),false);
 assert.equal(planMediaRepair({},e,true),false);
});

test("targeted edit sends the rejected pixels, meters a new receipt and never regenerates an approved slot",async()=>{
 const {env,d}=environment();Object.assign(env,{AI_PROVIDER:"gemini",GEMINI_IMAGES_ENABLED:"true",GEMINI_API_KEY:"test",NATIVE_BLOG_SUPABASE_KEY:"test",MEDIA_REPAIR:{slot:1,reasons:["fake signage"]}});
 const prefix="koreabylocal-edit-image-gemini-image-";const original=globalThis.fetch;
 const photo={id:prefix+"v4-1-1",provider:"Gemini",url:env.NATIVE_BLOG_SUPABASE_URL+"/storage/v1/object/public/workboard-media/gemini/rejected.jpg",visual_review:{approved:false,reason:"fake signage",policy:"korea-topic-photographic-v3"}};
 d.sqlite.prepare("INSERT INTO creative_requests(id,site_id,kind,prompt,status,result_json,created_at,updated_at) VALUES(?,'koreabylocal','image','old','complete',?,'now','now')").run(photo.id,JSON.stringify(photo));
 let edits=0,audits=0;const pixels=new Uint8Array([137,80,78,71,13,10,26,10]);
 globalThis.fetch=async(url,init)=>{
  if(String(url).includes("gemini-3.1-flash-image:")){edits++;const parts=JSON.parse(String(init?.body)).contents[0].parts;assert.match(parts[0].text,/Edit the supplied/);assert.equal(parts[1].inlineData.data,btoa(String.fromCharCode(...pixels)));return Response.json({candidates:[{content:{parts:[{inlineData:{mimeType:"image/png",data:parts[1].inlineData.data}}]}}],usageMetadata:{promptTokenCount:100,candidatesTokensDetails:[{modality:"IMAGE",tokenCount:1120}]}});}
  if(String(url).includes("gemini-3.1-pro-preview:")){audits++;return Response.json({candidates:[{finishReason:"STOP",content:{parts:[{text:JSON.stringify({approved:true,reason:"defects removed"})}]}}],usageMetadata:{promptTokenCount:100,candidatesTokenCount:30}});}
  if(init?.method==="POST")return new Response("",{status:200});
  return new Response(pixels,{headers:{"Content-Type":"image/png"}});
 };
 try{const repaired=await generatedPhoto(env,"koreabylocal","edit-image","Seoul neighborhoods",1);assert.equal(repaired.id,prefix+"v5-1-0");assert.equal(repaired.visual_review?.approved,true);await generatedPhoto(env,"koreabylocal","edit-image","Seoul neighborhoods",1);assert.equal(edits,1);assert.equal(audits,1);assert.equal((d.sqlite.prepare("SELECT count(*) n FROM ai_runs WHERE actual>0").get() as any).n,2);}finally{globalThis.fetch=original;}
});

test("a cancelled job, an archived workspace or a done job never holds the queue at one second",async()=>{
 const {env,d}=environment();const {input,research}=supervisorFixture();
 // The cancelled job keeps a retry_wait row whose provider window already passed.
 stalledJob(d,"cancelled-wait","supervisor","retry_wait",{slug:input.slug,input,research,provider_retry_at:new Date(Date.now()-60000).toISOString()});
 d.sqlite.prepare("UPDATE content_jobs SET status='cancelled' WHERE id='cancelled-wait'").run();
 assert.equal(await nextWake(env),null);
 const idle=await advanceHarness(env) as any;assert.equal(idle.worked,false);assert.equal(idle.waiting,false);
 // An archived workspace keeps a pending row; the registry refuses it, so must the queue.
 stalledJob(d,"archived-pending","writer","pending",{slug:"archived",input,research});
 d.sqlite.prepare("UPDATE workspace_records SET disabled=1 WHERE site_id='koreadecode'").run();
 assert.equal(await nextWake(env),null);
 const archived=await advanceHarness(env) as any;assert.equal(archived.worked,false);assert.equal(archived.waiting,false);
 assert.equal((d.sqlite.prepare("SELECT status FROM agent_workflows WHERE job_id='archived-pending'").get() as any).status,"pending");
 assert.equal((await controlRoom(env)).length,0);
});

test("a retry wait with no readable due time resumes instead of stranding the chain",async()=>{
 const {env,d}=environment();const {input,research}=supervisorFixture();
 stalledJob(d,"broken-wait","supervisor","retry_wait",{slug:input.slug,input,research});
 assert.equal(await nextWake(env),1);
 await recoverWorkflows(env);
 assert.equal((d.sqlite.prepare("SELECT status FROM agent_workflows WHERE job_id='broken-wait'").get() as any).status,"pending");
 d.sqlite.prepare("UPDATE agent_workflows SET status='retry_wait',payload_json=? WHERE job_id='broken-wait'").run(JSON.stringify({slug:input.slug,input,research,provider_retry_at:"not-a-date"}));
 assert.equal(await nextWake(env),1);
 await recoverWorkflows(env);
 assert.equal((d.sqlite.prepare("SELECT status FROM agent_workflows WHERE job_id='broken-wait'").get() as any).status,"pending");
});

test("cancelling a job settles its workflow so nothing wakes for it",async()=>{
 const {env,d}=environment();
 stalledJob(d,"cancel-me","supervisor","failed",{slug:"cancel-me"});
 const res=await request("jobs/cancel",env,{method:"POST",body:JSON.stringify({id:"cancel-me",site_id:"koreadecode"})});
 assert.equal(res.status,200);
 assert.equal((d.sqlite.prepare("SELECT status FROM content_jobs WHERE id='cancel-me'").get() as any).status,"cancelled");
 assert.equal((d.sqlite.prepare("SELECT status FROM agent_workflows WHERE job_id='cancel-me'").get() as any).status,"cancelled");
 assert.equal(await nextWake(env),null);
 assert.equal((await controlRoom(env)).length,0);
 await recoverWorkflows(env);
 assert.equal((d.sqlite.prepare("SELECT status FROM agent_workflows WHERE job_id='cancel-me'").get() as any).status,"cancelled");
 const again=await request("jobs/cancel",env,{method:"POST",body:JSON.stringify({id:"cancel-me",site_id:"koreadecode"})});
 assert.equal(again.status,409);
});

test("queue indexes keep a wake from walking whole tables",async()=>{
 const {d}=environment();
 const names=new Set((d.sqlite.prepare("SELECT indexname AS name FROM pg_indexes WHERE schemaname=current_schema()").all() as any[]).map((r:any)=>r.name));
 for(const name of ["agent_steps_status_started","agent_steps_job_agent_started","agent_workflows_status_updated","agent_workflows_status_lease","ai_runs_article_created","ai_runs_month","ai_runs_week","creative_requests_site_kind_status_created"])assert.ok(names.has(name),name);
 const plan=(sql:string)=>d.sqlite.explain(sql);
 assert.match(plan("SELECT job_id FROM agent_workflows WHERE status='pending'"),/Index (Only )?Scan|Bitmap Index Scan/);
 assert.match(plan("SELECT job_id,site_id,stage,payload_json FROM agent_workflows WHERE status='running' AND lease_until<'x'"),/Index (Only )?Scan|Bitmap Index Scan/);
 assert.match(plan("SELECT started_at FROM agent_steps WHERE job_id='x' AND agent='writer' ORDER BY started_at DESC LIMIT 1"),/Index (Only )?Scan|Bitmap Index Scan/);
 assert.match(plan("SELECT COUNT(*) FROM ai_runs WHERE article_key='a/b' AND created_at>=''"),/Index (Only )?Scan|Bitmap Index Scan/);
 assert.match(plan("SELECT id FROM creative_requests WHERE site_id='x' AND kind='image' AND status='complete' ORDER BY created_at DESC LIMIT 1"),/Index (Only )?Scan|Bitmap Index Scan/);
});

test("provider backoff does not hold other channels and wakes itself without an open browser",async()=>{
 const {env,d}=environment();const {input,research}=supervisorFixture();
 stalledJob(d,"backoff","supervisor","retry_wait",{slug:input.slug,input,research,provider_retry_at:new Date(Date.now()+60000).toISOString()});
 const delay=await nextWake(env);assert.ok(delay!>0 && delay!<=60);
 const idle=await advanceHarness(env) as any;assert.equal(idle.waiting,true);assert.equal(idle.worked,false);
 stalledJob(d,"ready-other","writer","pending",{slug:"other",input,research});
 assert.equal(await nextWake(env),1);
});

test("control room distinguishes automatic waits from budget and unknown-outcome action gates",async()=>{
 assert.match(recoveryAction({status:"budget_wait",stage:"writer",scope:"article"}),/変更|변경/);
 assert.match(recoveryAction({status:"retry_wait",stage:"writer"}),/다른 채널/);
 assert.match(recoveryAction({status:"interrupted",stage:"writer"}),/중복/);
 const {env,d}=environment();const {input,research}=supervisorFixture();
 stalledJob(d,"control-job","editor","pending",{slug:input.slug,input,research});
 const room=await controlRoom(env);assert.equal(room.length,1);assert.match(room[0].next_action,/보완/);
});


test("editorial patches correct every duplicate while keeping images and unaffected text intact",()=>{
 const {input}=supervisorFixture();const a=input.translations.en;
 a.content_md="Supported introduction. Unsupported exact claim.\n\n| Unsupported exact claim | table |\n\n![Seoul](https://example.com/photo.jpg)";
 const fixed=applyEditorialPatch(a,[{find:"Unsupported exact claim",replace:"Supported limited claim"}]);
 assert.equal(fixed.content_md.includes("Unsupported exact claim"),false);
 assert.equal(fixed.content_md.match(/Supported limited claim/g)?.length,2);
 assert.ok(fixed.content_md.includes("![Seoul](https://example.com/photo.jpg)"));
 assert.equal(fixed.images,a.images);assert.ok(fixed.content_md.startsWith("Supported introduction."));
 assert.throws(()=>applyEditorialPatch(a,[{find:"not in the article",replace:"Invented"}]));
 assert.throws(()=>applyEditorialPatch(a,[{find:"![Seoul](https://example.com/photo.jpg)",replace:""}]));
});


test("small factual corrections use exact patches, keep approved media and still require a new senior approval",async()=>{
 const {env}=environment();env.ANTHROPIC_API_KEY="test";
 const {w,input,research,decision}=supervisorFixture();const a=input.translations.en;
 assert.equal(quality(a,w,"en").passed,true);
 const phrase=a.content_md.split("\n").find((line:string)=>line.length>40 && !line.startsWith("#"))!;
 const payload:any={slug:input.slug,input,research,supervision:[{...decision,run_id:"patch-review",action:"edit",target_languages:["en"],claims:[{lang:"en",claim:phrase,status:"unsupported"}]}],supervisor_approval:"old"};
 const before=globalThis.fetch;let max=0;globalThis.fetch=async(_url,init)=>{const body=JSON.parse(String(init?.body));max=body.max_tokens;assert.match(body.system,/exact local text corrections/);return anthropic({replacements:[{find:phrase,replace:phrase+" "}]});};
 try{await editUnderSupervision(env,w,payload);assert.equal(max,3000+4000);assert.deepEqual(payload.input.translations.en.images,a.images);assert.equal(payload.supervisor_approval,undefined);assert.deepEqual(payload.editor_completed["patch-review"],["en"]);}finally{globalThis.fetch=before;}
 assert.equal(classifyMessage("보완 에이전트의 국소 수정 형식을 확인하지 못했습니다.","editor"),"malformed");
});

test("the queue schedules a future wake even when no job is ready during provider backoff",async()=>{
 const scheduler=(await import("../../scheduler/index")).default;const before=globalThis.fetch;
 const sent:any[]=[];let ack=0;globalThis.fetch=async()=>Response.json({worked:false,waiting:true,delay_seconds:37});
 try{await scheduler.queue({messages:[{ack:()=>ack++,retry:()=>assert.fail("unexpected retry")}]} as any,{WORKBOARD_URL:"https://workboard.test",SCHEDULER_TOKEN:"test",AGENT_QUEUE:{send:async(...args:any[])=>sent.push(args)}} as any);assert.equal(ack,1);assert.equal(sent.length,1);assert.equal(sent[0][1].delaySeconds,37);}finally{globalThis.fetch=before;}
});


test("new shared licensed stock wakes an untouched media wait once, with the original checkpoints retained",async()=>{
 const {env,d}=environment();const {input,research}=supervisorFixture();input.translations.en.primary_keyword="Seoul neighborhood comparison";
 const payload:any={slug:input.slug,input,research,photo_retry_revision:4,media_recovery:{state:"needs_resource",reasons:[]},media_repair:{slot:0,state:"complete"}};
 stalledJob(d,"library-wait","photo_editor","media_wait",payload);
 d.sqlite.prepare("UPDATE content_jobs SET request_json=? WHERE id='library-wait'").run(JSON.stringify(input));
 d.sqlite.prepare(`INSERT INTO reusable_media(id,site_id,provider,kind,title,tags_json,url,source_url,license_reference,created_at) VALUES('shared-stock','koreabylocal','Adobe Stock','photo','Seoul neighborhood in South Korea','["neighborhood"]','https://example.com/stock.jpg','https://stock.adobe.com/images/1','licensed owner asset','now')`).run();
 await recoverWorkflows(env);
 let state=d.sqlite.prepare("SELECT status,payload_json FROM agent_workflows WHERE job_id='library-wait'").get() as any;
 assert.equal(state.status,"pending");assert.deepEqual(JSON.parse(state.payload_json).media_library_checked,["shared-stock"]);
 assert.equal(JSON.parse(state.payload_json).photo_retry_revision,4);
 d.sqlite.prepare("UPDATE agent_workflows SET status='media_wait' WHERE job_id='library-wait'").run();
 await recoverWorkflows(env);state=d.sqlite.prepare("SELECT status FROM agent_workflows WHERE job_id='library-wait'").get() as any;
 assert.equal(state.status,"media_wait");
});


test("night walk media direction uses the article purpose and distinct practical rest stops",async()=>{
 const {w,input}=supervisorFixture();const a={...input.translations.en,title:"Seoul Evening Walk Rest Spots: Where Can You Sit Down After Dark?",content_md:"## Quick Answer\nRest during an evening walk.\n## Which parks can you visit?\nAn illuminated modern Han River path.\n## Can I rest at a convenience store?\nA ramyeon cooking station and a table.\n## Where are cafes?\nA warm stop near the walking route."};
 const b=await mediaBrief(a,w);assert.equal(b.time_of_day,"evening / after sunset");assert.ok(b.article_excerpt.includes("ramyeon cooking station"));assert.ok(b.scenes[0].includes("urban park"));assert.ok(b.scenes[1].includes("convenience-store"));assert.notEqual(b.scenes[0],b.scenes[1]);
 const recovery=recoveryScene(a.title,["fake signs"],true);assert.equal(recovery.includes("tiled roofs"),false);assert.ok(recovery.includes("article brief"));
 const changed=await mediaBrief({...a,content_md:"A museum exhibition guide"},w);assert.notEqual(b.key,changed.key);
});

test("title-only visual approval is not reused for a new article brief and slot",async()=>{
 const {env}=environment();env.GEMINI_API_KEY="test";env.AI_PROVIDER="gemini";
 const {w,input}=supervisorFixture();env.MEDIA_EDITORIAL_BRIEF=await mediaBrief({...input.translations.en,title:"Seoul evening walk rest spots",content_md:"A modern night riverside park walk and convenience-store ramyeon stop"},w);env.MEDIA_IMAGE_SLOT=1;
 const photo:any={id:"old-image",provider:"Gemini",url:env.NATIVE_BLOG_SUPABASE_URL+"/storage/v1/object/public/workboard-media/gemini/old.jpg",alt:"Seoul rest",visual_review:{approved:true,policy:"korea-topic-photographic-v3",run_id:"old-title-only"}};
 const before=globalThis.fetch;let reviews=0;
 globalThis.fetch=async(url,init)=>{if(String(url).includes("generateContent")){reviews++;const request=JSON.parse(String(init?.body));const data=JSON.parse(request.contents[0].parts[0].text);assert.ok(data.editorial_brief.article_excerpt.includes("ramyeon"));assert.ok(data.slot_goal.includes("convenience-store"));return Response.json({candidates:[{finishReason:"STOP",content:{parts:[{text:JSON.stringify({approved:false,reason:"Wrong old-alley portrait, not a practical night rest stop"})}]}}],usageMetadata:{promptTokenCount:100,candidatesTokenCount:30}});}return new Response(new Uint8Array([137,80,78,71]),{headers:{"Content-Type":"image/png"}});};
 try{const result=await reviewPhoto(env,w.site_id,"context-test","Seoul evening walk",photo);assert.equal(reviews,1);assert.equal(result.visual_review?.approved,false);assert.equal(result.visual_review?.brief_key,env.MEDIA_EDITORIAL_BRIEF.key);assert.equal(result.visual_review?.slot,1);}finally{globalThis.fetch=before;}
});

test("review preparation is idempotent around photos and preserves fenced-code spacing",()=>{
 const {w,input,research}=supervisorFixture();let a=input.translations.en;
 a.content_md=a.content_md.replace(/\n\n/g,"\n\n\n\n");
 a=prepareForReview(a,research.briefs.en,"en");const first=a.content_md;
 for(let i=0;i<5;i++)a=prepareForReview(a,research.briefs.en,"en");
 assert.equal(a.content_md,first);assert.equal(/\n{3,}/.test(a.content_md),false);
 assert.deepEqual(a.images,input.translations.en.images);assert.equal(quality(a,w,"en").passed,true);
 const code="before\n\n\n```txt\none\n\n\ntwo\n```\n\n\nafter";
 assert.ok(normalizeMarkdownSpacing(code).includes("one\n\n\ntwo"));assert.ok(normalizeMarkdownSpacing(code).endsWith("```\n\nafter"));
});


test("manual image replacement hold preserves original content and makes no paid generation request",async()=>{
 const {env}=environment();Object.assign(env,{MEDIA_MANUAL_ONLY:true,GEMINI_IMAGES_ENABLED:"true",GEMINI_API_KEY:"test",NATIVE_BLOG_SUPABASE_KEY:"test"});
 const {w,input}=supervisorFixture();const a=input.translations.en;a.primary_keyword="unique-manual-context-replacement";a.images=[];const beforeText=a.content_md;
 const before=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;throw Error("No paid request during manual replacement");};
 try{await assert.rejects(()=>illustrate(env,w,"manual-context",{en:a}),/사용자 지정 이미지 교체 대기/);assert.equal(calls,0);assert.equal(a.content_md,beforeText);}finally{globalThis.fetch=before;}
});


test("replacement lookup includes article sections and matches cafe tags despite accent differences",async()=>{
 const {env,d}=environment();const {input}=supervisorFixture();const a={...input.translations.en,title:"Evening walk rest stops",primary_keyword:"Seoul evening walk",content_md:"## Where do cafés fit in?\nA warm stop."};
 d.sqlite.prepare(`INSERT INTO reusable_media(id,site_id,provider,kind,title,tags_json,url,source_url,license_reference,created_at) VALUES('context-cafe','koreadecode','Adobe Stock','photo','Seoul cafe in South Korea','["cafe"]','https://example.com/photo.jpg','https://stock.adobe.com/images/1','licensed owner asset','now')`).run();
 const photos=await stockPhotos(env,mediaSearchQuery(a),0,"koreabylocal");assert.ok(photos.some(p=>p.id==="context-cafe"));
});

test("a manual replacement hold is released by an operator round that keeps excluded images excluded",()=>{
 const payload:any={input:{saved:true},photo_retry_revision:4,media_manual_hold:true,media_excluded_ids:["old-0","old-1"],media_repairs:{0:{state:"rejected"}}};
 assert.equal(planOperatorMediaRound(payload,"2026-10-24T00:00:00.000Z"),true);
 assert.equal(payload.media_manual_hold,undefined);assert.equal(payload.photo_retry_revision,undefined);assert.equal(payload.media_repairs,undefined);
 assert.equal(payload.media_round,1);assert.deepEqual(payload.media_excluded_ids,["old-0","old-1"]);assert.equal(payload.input.saved,true);
 const fresh:any={};assert.equal(planOperatorMediaRound(fresh),true);assert.equal(fresh.photo_retry_revision,4);assert.equal(fresh.media_round,undefined);
});

test("generated candidates in signage-heavy scenes are framed close so no lettering is in shot",()=>{
 const alley="Seoul food alleys Illustrate this actual article section: Euljiro Nogari Alley at night.";
 assert.ok(imageFraming(0,0,alley,false).includes("signboards"));assert.equal(imageFraming(0,0,alley,false).includes("Wide editorial overview"),false);
 assert.equal(imageFraming(0,0,"Korean greetings and bowing",false),"Wide editorial overview.");
 assert.ok(imageFraming(0,1,"Korean greetings and bowing",false).includes("outside the frame"));
 assert.ok(imageFraming(1,0,"Korean greetings and bowing",true).includes("Close-up"));
 const corrected=recoveryScene("Seoul food alleys",["간판에 한글처럼 보이는 글자가 보여 반려합니다."],true);
 assert.ok(corrected.includes("Recompose closer"));assert.ok(corrected.includes("article brief"));
 assert.equal(recoveryScene("Korean greetings and bowing",["손가락 왜곡"]).includes("Recompose closer"),false);
});

test("an operator round generates under new receipts instead of replaying spent rejected ones",async()=>{
 const {env,d}=environment();Object.assign(env,{AI_ENABLED:"true",AI_PROVIDER:"gemini",GEMINI_IMAGES_ENABLED:"true",GEMINI_API_KEY:"test",NATIVE_BLOG_SUPABASE_URL:"https://test.supabase.co",NATIVE_BLOG_SUPABASE_KEY:"test",MEDIA_ROUND:1});
 const insert=d.sqlite.prepare("INSERT INTO creative_requests(id,site_id,kind,prompt,status,result_json,created_at,updated_at) VALUES(?,'koreabylocal','image','old','complete',?,'now','now')");
 for(const variant of [0,1]){const id=imageRequestId("koreabylocal","alley",3,0,variant);insert.run(id,JSON.stringify({id,provider:"Gemini",url:"https://test.supabase.co/storage/v1/object/public/workboard-media/gemini/old.png",alt:"Seoul Korea",visual_review:{approved:false,reason:"간판 글자",policy:"korea-topic-photographic-v3"}}));}
 assert.equal(imageRequestId("koreabylocal","alley",3,0,0,undefined,1),"koreabylocal-alley-gemini-image-r1-v3-0-0");
 const pixels=new Uint8Array([137,80,78,71,13,10,26,10]);const old=globalThis.fetch;const prompts:string[]=[];
 globalThis.fetch=async(url,init)=>{
  if(String(url).includes("gemini-3.1-flash-image:")){prompts.push(JSON.parse(String(init?.body)).contents[0].parts[0].text);return Response.json({candidates:[{content:{parts:[{inlineData:{mimeType:"image/png",data:btoa(String.fromCharCode(...pixels))}}]}}],usageMetadata:{promptTokenCount:500,candidatesTokensDetails:[{modality:"IMAGE",tokenCount:1120}]}});}
  if(String(url).includes("gemini-3.1-pro-preview:"))return Response.json({candidates:[{finishReason:"STOP",content:{parts:[{text:JSON.stringify({approved:true,reason:"글자 없는 골목 음식 장면"})}]}}],usageMetadata:{promptTokenCount:100,candidatesTokenCount:20}});
  if(init?.method==="POST")return new Response("",{status:200});
  return new Response(pixels,{headers:{"Content-Type":"image/png"}});
 };
 try{
  const photo=await generatedPhoto(env,"koreabylocal","alley","Seoul food alleys at night",0);
  assert.equal(photo.id,"koreabylocal-alley-gemini-image-r1-v3-0-0");assert.equal(photo.visual_review?.approved,true);assert.equal(prompts.length,1);
  assert.ok(prompts[0].includes("signboards"));
 }finally{globalThis.fetch=old;}
});

test("library tags match whole subject words, not place names or fragments",()=>{
 assert.equal(tagMatches("seoul neighbourhood restaurants","seoul"),false);
 assert.equal(tagMatches("korean business etiquette","bus"),false);
 assert.equal(tagMatches("seafood market guide","food"),false);
 assert.equal(tagMatches("where do cafes fit in","cafe"),true);
 assert.equal(tagMatches("seoul buses and taxis","bus"),true);
 assert.equal(tagMatches("seoul subway guide","seoul subway"),true);
});

test("the dashboard poll returns photo metadata but not article bodies, and the full draft only on request",async()=>{
 const {env,d}=environment();const {input,decision}=supervisorFixture();input.translations.en.image_direction={time_of_day:"evening",scenes:["scene"]} as any;
 d.sqlite.prepare("INSERT INTO content_jobs(id,site_id,slug,title,category,request_json,article_json,quality_json,status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run("poll-a","koreadecode","poll-a","Poll A","Travel",JSON.stringify(input),JSON.stringify(input.translations),JSON.stringify({verification:{passed:false,reason:"r",claims:[]}}),"media_wait","2026-10-01","2026-10-01");
 d.sqlite.prepare("INSERT INTO content_jobs(id,site_id,slug,title,category,request_json,article_json,status,created_at,updated_at) VALUES('poll-b','koreadecode','poll-b','Poll B','Travel','{}',NULL,'researching','2026-10-02','2026-10-02')").run();
 d.sqlite.prepare("INSERT INTO agent_workflows(job_id,topic_id,site_id,stage,status,payload_json,created_at,updated_at) VALUES('poll-a','t','koreadecode','photo_editor','media_wait',?,'now','now')").run(JSON.stringify({input,media_round:1,supervision:[{...decision,model:"claude-opus-5-5",at:"2026-10-01T00:00:00Z",claims:[{claim:"x".repeat(5000)}]}]}));
 d.sqlite.prepare("INSERT INTO agent_steps(id,job_id,agent,status,output_json,started_at) VALUES('s1','poll-a','supervisor','complete',?,'now')").run(JSON.stringify({model:"claude-opus-5-5",quality:{big:"y".repeat(5000)}}));
 const body=await (await request("automation?site_id=koreadecode",env)).text();const data=JSON.parse(body);
 assert.equal(body.includes("## Quick Answer"),false);assert.equal(body.includes("xxxxx"),false);assert.equal(body.includes("yyyyy"),false);
 const a=data.jobs.find((j:any)=>j.id==="poll-a");const article=JSON.parse(a.article_json).en;
 assert.equal(article.images.length,2);assert.equal(article.images[0].url,input.translations.en.images![0].url);assert.equal(article.image_direction.time_of_day,"evening");assert.equal(a.request_json,null);
 assert.equal(JSON.parse(a.quality_json).verification.passed,false);assert.equal(data.jobs.find((j:any)=>j.id==="poll-b").article_json,null);
 const flow=data.workflows.find((f:any)=>f.job_id==="poll-a");assert.equal(flow.media_round,1);
 const [decisionRow]=JSON.parse(flow.supervision_json);assert.equal(decisionRow.action,"approve");assert.equal(decisionRow.model,"claude-opus-5-5");assert.equal(decisionRow.reason,decision.reason);
 assert.equal(JSON.parse(data.steps[0].output_json).model,"claude-opus-5-5");
 const full=await (await request("automation?site_id=koreadecode&job=poll-a",env)).json() as any;
 assert.equal(JSON.parse(full.jobs.find((j:any)=>j.id==="poll-a").request_json).slug,input.slug);assert.equal(full.jobs.find((j:any)=>j.id==="poll-b").request_json,null);
});

test("released replacement hold never lets operator-excluded images continue to review",async()=>{
 const {env,d}=environment();Object.assign(env,{AI_PROVIDER:"gemini",GEMINI_API_KEY:"test",GEMINI_IMAGES_ENABLED:"true",NATIVE_BLOG_SUPABASE_KEY:"test",MEDIA_POLICY:"adobe-generated"});
 const {w,input}=supervisorFixture();const review={approved:true,reason:"ok",model:"gemini-3.1-pro-preview",run_id:"r",sha256:"a".repeat(64),policy:"korea-topic-photographic-v3"};
 const excluded=[0,1].map(i=>({id:`old-${i}`,provider:"Gemini" as const,url:`https://dhdjuldbdzbeddsggroh.supabase.co/storage/v1/object/public/workboard-media/gemini/old-${i}.png`,page:"https://ai.google.dev",photographer:"Gemini AI",photographer_url:"https://ai.google.dev",alt:"Seoul old alley portrait",license_url:"https://ai.google.dev/gemini-api/terms",visual_review:review}));
 const a=input.translations.en;a.images=[];a.content_md=a.content_md.replace(/!\[[^\]]*\]\([^)]+\)\n*(\*[^\n]*\*\n*)?/g,"");input.translations.en=insertStockPhotos(a,excluded);
 assert.equal(approvedMedia(input.translations.en),true);
 const payload:any={slug:"excluded-hold",title:a.title,input,media_round:1,media_excluded_ids:excluded.map(p=>p.id)};
 d.sqlite.prepare("INSERT INTO content_jobs(id,site_id,slug,title,category,request_json,status,created_at,updated_at) VALUES('excluded-hold',?,?,?,'Travel',?,'agent_pending','now','now')").run(w.site_id,payload.slug,a.title,JSON.stringify(input));
 d.sqlite.prepare("INSERT INTO agent_workflows(job_id,topic_id,site_id,stage,status,payload_json,created_at,updated_at) VALUES('excluded-hold','t',?,'photo_editor','pending',?,'now','now')").run(w.site_id,JSON.stringify(payload));
 const before=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;throw Error("paid request outcome unknown");};
 try{
  const result=await advanceHarness(env) as any;assert.equal(result.media_wait,true);assert.equal(calls,1);
  const row=d.sqlite.prepare("SELECT stage,status FROM agent_workflows WHERE job_id='excluded-hold'").get() as any;assert.equal(row.stage,"photo_editor");assert.equal(row.status,"media_wait");
 }finally{globalThis.fetch=before;}
});

const PNG=new Uint8Array([137,80,78,71,13,10,26,10]);
function commonsPage(pageid:number,extra:Record<string,any>={}){
 return {pageid,title:`File:Nogari alley ${pageid}.jpg`,index:pageid,imageinfo:[{descriptionurl:`https://commons.wikimedia.org/wiki/File:Nogari_alley_${pageid}.jpg`,thumburl:`https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/N${pageid}.jpg/1280px-N${pageid}.jpg`,width:4000,height:3000,mime:"image/jpeg",extmetadata:{License:{value:"cc-by-sa-4.0"},LicenseShortName:{value:"CC BY-SA 4.0"},LicenseUrl:{value:"https://creativecommons.org/licenses/by-sa/4.0"},Artist:{value:"<a href='https://commons.wikimedia.org/wiki/User:Kim'>Kim</a>"},Categories:{value:"Euljiro|Seoul"},ImageDescription:{value:"Dried pollack and beer in an alley in Seoul"},...extra}}]};
}
/** Claude plans and reviews, Commons answers, Supabase stores; counts every paid call by kind. */
function claudeFirstFetch(pages:any[],calls:{plan:number;review:number;image:number;commons:number}){
 return async(url:any,init?:RequestInit)=>{
  const u=String(url);
  if(u.startsWith("https://api.anthropic.com/")){const body=JSON.parse(String(init?.body));
   if(body.system.startsWith("You are the photo editor")){calls.plan++;return Response.json({stop_reason:"end_turn",content:[{type:"text",text:JSON.stringify({scene:"A low plastic table in a narrow Seoul alley at night with a plate of dried pollack, a small dish of gochujang mayonnaise and two glasses of draft beer, shot at table height with a 35mm lens; warm bulbs blur into soft bokeh.",exclude:["signboards","menus"],search_queries:["Euljiro nogari alley"]})}],usage:{input_tokens:900,output_tokens:200}});}
   calls.review++;return Response.json({stop_reason:"end_turn",content:[{type:"text",text:JSON.stringify({approved:true,reason:"섹션 주제와 맞는 실제 사진"})}],usage:{input_tokens:1500,output_tokens:60}});}
  if(u.startsWith("https://commons.wikimedia.org/w/api.php")){calls.commons++;return Response.json({query:{pages}});}
  if(u.includes("generativelanguage.googleapis.com")){calls.image++;throw Error("no image generation expected");}
  if(init?.method==="HEAD")return new Response(null,{status:404});
  if(init?.method==="POST")return new Response("",{status:200});
  return new Response(PNG,{headers:{"Content-Type":"image/jpeg"}});
 };
}
function claudeEnv(env:Env){Object.assign(env,{AI_PROVIDER:"anthropic",ANTHROPIC_API_KEY:"test",AI_WORKER_MODEL:"claude-sonnet-5-5",AI_REVIEW_MODEL:"claude-opus-5-5",NATIVE_BLOG_SUPABASE_KEY:"test",MEDIA_SETTINGS:DEFAULT_MEDIA_SETTINGS});return env;}

test("Claude-first media defaults search real photos before generation and use Nano Banana 2.1, then Pro for corrections",()=>{
 assert.deepEqual(DEFAULT_MEDIA_SETTINGS.sources,["commons","generate"]);assert.equal(DEFAULT_MEDIA_SETTINGS.art_direction,true);
 const env={} as Env;assert.equal(imageModelFor(env,3),"gemini-nano-banana-2.1");assert.equal(imageModelFor(env,4),"gemini-3-pro-image");assert.equal(imageModelFor(env,5),"gemini-3-pro-image");
 const usage={promptTokenCount:1000,candidatesTokensDetails:[{modality:"IMAGE",tokenCount:1120}]};
 assert.ok(Math.abs(imageCost(usage,true,"gemini-nano-banana-2.1")-0.0351)<1e-9);assert.ok(Math.abs(imageCost(usage,true,"gemini-3-pro-image")-0.1364)<1e-9);
 assert.ok(Math.abs(imageCost(usage,true)-0.0677)<1e-9);
});

test("only attributable, freely licensed, landscape Korean Commons photographs become candidates",()=>{
 const korean=(t:string)=>koreanMedia(t);
 const ok=commonsCandidate(commonsPage(1),korean)!;
 assert.equal(ok.photo.provider,"Wikimedia Commons");assert.equal(ok.photo.license,"CC BY-SA 4.0");assert.equal(ok.photo.photographer,"Kim");assert.ok(ok.photo.alt.includes("Seoul, South Korea"));assert.ok(ok.source.startsWith("https://upload.wikimedia.org/"));
 assert.equal(commonsCandidate(commonsPage(2,{License:{value:"cc-by-nc-sa-4.0"}}),korean),null);
 assert.equal(commonsCandidate(commonsPage(3,{Restrictions:{value:"personality"}}),korean),null);
 assert.equal(commonsCandidate(commonsPage(4,{Artist:{value:""}}),korean),null);
 assert.equal(commonsCandidate(commonsPage(5,{Categories:{value:"Tokyo"},ImageDescription:{value:"Izakaya"}}),(t)=>koreanMedia(t.replace(/Nogari alley \d+/,""))),null);
 const portrait=commonsPage(6);portrait.imageinfo[0].width=2000;portrait.imageinfo[0].height=3000;assert.equal(commonsCandidate(portrait,korean),null);
 assert.equal(commonsCandidate(commonsPage(7,{License:{value:"pd"},Artist:{value:""}}),korean)!.photo.license,"Public domain");
 assert.equal(commonsCandidate(commonsPage(8,{Categories:{value:"Pyongyang|Restaurants in North Korea"},ImageDescription:{value:"Dried fish at a beer bar in Korea"}}),korean),null);
});

test("Claude plans each slot, Commons supplies real photos and Claude review approves them without image generation",async()=>{
 const {env}=environment();claudeEnv(env);const {w,input}=supervisorFixture();w.strategy.required_images=2;
 const a=input.translations.en;a.images=[];a.content_md=a.content_md.replace(/!\[[^\]]*\]\([^)]+\)\n*(\*[^\n]*\*\n*)?/g,"");
 const calls={plan:0,review:0,image:0,commons:0};const before=globalThis.fetch;globalThis.fetch=claudeFirstFetch([commonsPage(1001),commonsPage(1002),commonsPage(1003)],calls) as any;
 try{
  const result=await illustrate(env,w,"commons-first",{en:a});const en=result.en;
  assert.deepEqual(en.images!.map(p=>p.id),["commons-1001","commons-1002"]);assert.equal(calls.image,0);assert.equal(calls.plan,2);assert.equal(calls.review,2);
  assert.ok(en.content_md.includes("/ Wikimedia Commons, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0)"));
  assert.ok(en.images!.every(p=>p.url.startsWith("https://dhdjuldbdzbeddsggroh.supabase.co/storage/v1/object/public/workboard-media/commons/")));
  assert.equal(approvedMedia(en),true);assert.equal(quality(en,w,"en").passed,true);
  // A second run reuses the plan, the candidate list and the reviews: no new paid call.
  await illustrate(env,w,"commons-first",{en:a});assert.equal(calls.plan,2);assert.equal(calls.review,2);
 }finally{globalThis.fetch=before;}
});

test("Claude art direction writes the generated scene once per slot and the default model generates it",async()=>{
 const {env,d}=environment();claudeEnv(env);Object.assign(env,{GEMINI_IMAGES_ENABLED:"true",GEMINI_API_KEY:"test",NATIVE_BLOG_SUPABASE_URL:"https://test.supabase.co"});
 const {w,input}=supervisorFixture();env.MEDIA_EDITORIAL_BRIEF=await mediaBrief(input.translations.en,w);
 const prompts:string[]=[];const models:string[]=[];let plans=0,reviews=0;const before=globalThis.fetch;
 globalThis.fetch=(async(url:any,init?:RequestInit)=>{const u=String(url);
  if(u.startsWith("https://api.anthropic.com/")){const body=JSON.parse(String(init?.body));
   if(body.system.startsWith("You are the photo editor")){plans++;return Response.json({stop_reason:"end_turn",content:[{type:"text",text:JSON.stringify({scene:"A close view of a Seoul subway platform bench at night, polished granite floor and a train's green stripe blurred behind, shot at seat height with a 35mm lens and soft overhead light.",exclude:["route maps","station signs"],search_queries:["Seoul subway platform"]})}],usage:{input_tokens:800,output_tokens:150}});}
   reviews++;return Response.json({stop_reason:"end_turn",content:[{type:"text",text:JSON.stringify({approved:reviews>1,reason:reviews>1?"승인":"간판 글자"})}],usage:{input_tokens:1500,output_tokens:40}});}
  if(u.includes(":generateContent")){models.push(u.match(/models\/([^:]+):/)![1]);prompts.push(JSON.parse(String(init?.body)).contents[0].parts[0].text);return Response.json({candidates:[{content:{parts:[{inlineData:{mimeType:"image/png",data:btoa(String.fromCharCode(...PNG))}}]}}],usageMetadata:{promptTokenCount:600,candidatesTokensDetails:[{modality:"IMAGE",tokenCount:1120}]}});}
  if(init?.method==="POST")return new Response("",{status:200});
  return new Response(PNG,{headers:{"Content-Type":"image/png"}});}) as any;
 try{
  await assert.rejects(()=>generatedPhoto(env,w.site_id,"art-direction",input.translations.en.title,0),PendingMedia);
  const photo=await generatedPhoto(env,w.site_id,"art-direction",input.translations.en.title,0);
  assert.equal(plans,1);assert.deepEqual(models,["gemini-nano-banana-2.1","gemini-nano-banana-2.1"]);assert.equal(photo.visual_review?.approved,true);
  assert.ok(prompts.every(p=>p.includes("ART DIRECTION")&&p.includes("polished granite floor")&&p.includes("route maps")));assert.equal(prompts[0].includes("EDITORIAL BRIEF"),false);
  const runs=d.sqlite.prepare("SELECT model FROM ai_runs").all() as any[];assert.ok(runs.some(r=>r.model==="claude-sonnet-5-5"));assert.ok(runs.some(r=>r.model==="gemini-nano-banana-2.1"));
 }finally{globalThis.fetch=before;}
});

test("an image model this key cannot use leaves a reusable receipt and continues after another model is selected",async()=>{
 const {env,d}=environment();Object.assign(env,{AI_PROVIDER:"gemini",GEMINI_IMAGES_ENABLED:"true",GEMINI_API_KEY:"test",NATIVE_BLOG_SUPABASE_URL:"https://test.supabase.co",NATIVE_BLOG_SUPABASE_KEY:"test",MEDIA_SETTINGS:{...LEGACY_MEDIA,image_model:"gemini-nano-banana-2.1"}});
 const before=globalThis.fetch;const used:string[]=[];
 globalThis.fetch=(async(url:any,init?:RequestInit)=>{const u=String(url);
  if(u.includes(":generateContent")&&!u.includes("pro-preview")){used.push(u);if(u.includes("nano-banana"))return Response.json({error:{message:"models/gemini-nano-banana-2.1 is not found for API version v1beta"}},{status:404});return Response.json({candidates:[{content:{parts:[{inlineData:{mimeType:"image/png",data:btoa(String.fromCharCode(...PNG))}}]}}],usageMetadata:{promptTokenCount:500,candidatesTokensDetails:[{modality:"IMAGE",tokenCount:1120}]}});}
  if(u.includes("gemini-3.1-pro-preview:"))return Response.json({candidates:[{finishReason:"STOP",content:{parts:[{text:JSON.stringify({approved:true,reason:"승인"})}]}}],usageMetadata:{promptTokenCount:100,candidatesTokenCount:20}});
  if(init?.method==="POST")return new Response("",{status:200});
  return new Response(PNG,{headers:{"Content-Type":"image/png"}});}) as any;
 try{
  await assert.rejects(()=>generatedPhoto(env,"koreabylocal","unavailable","Korean greetings",0),/Nano Banana 2\.1을 이 Gemini API 키에서 사용할 수 없습니다/);
  const receipt=d.sqlite.prepare("SELECT status FROM creative_requests WHERE id='koreabylocal-unavailable-gemini-image-v3-0-0'").get() as any;assert.equal(receipt.status,"retryable");
  assert.equal((d.sqlite.prepare("SELECT SUM(actual) AS s FROM ai_runs").get() as any).s,0);
  env.MEDIA_SETTINGS=LEGACY_MEDIA;const photo=await generatedPhoto(env,"koreabylocal","unavailable","Korean greetings",0);
  assert.equal(photo.id,"koreabylocal-unavailable-gemini-image-v3-0-0");assert.ok(used.at(-1)!.includes("gemini-3.1-flash-image"));
 }finally{globalThis.fetch=before;}
});

test("generate-first falls back to Commons when the generation ladder for a slot is spent",async()=>{
 const {env,d}=environment();claudeEnv(env);Object.assign(env,{GEMINI_IMAGES_ENABLED:"true",GEMINI_API_KEY:"test",MEDIA_SETTINGS:{...DEFAULT_MEDIA_SETTINGS,sources:["generate","commons"]}});
 const {w,input}=supervisorFixture();w.strategy.required_images=2;const a=input.translations.en;a.images=[];a.content_md=a.content_md.replace(/!\[[^\]]*\]\([^)]+\)\n*(\*[^\n]*\*\n*)?/g,"");
 const brief=await mediaBrief(a,w);const insert=d.sqlite.prepare("INSERT INTO creative_requests(id,site_id,kind,prompt,status,result_json,created_at,updated_at) VALUES(?,?,?,'old','complete',?,'now','now')");
 for(const slot of [0,1])for(const variant of [0,1]){const id=imageRequestId(w.site_id,"spent",3,slot,variant,brief);const review={approved:false,reason:"간판 글자",policy:"korea-topic-photographic-v3",brief_key:brief.key,slot};
  insert.run(id,w.site_id,"image",JSON.stringify({id,provider:"Gemini",url:"https://dhdjuldbdzbeddsggroh.supabase.co/storage/v1/object/public/workboard-media/gemini/x.png",alt:"Seoul Korea",visual_review:review}));
  insert.run(`${w.site_id}-spent-visual-v3-${id}-b${brief.key.slice(0,16)}-s${slot}`,w.site_id,"visual_review",JSON.stringify(review));}
 const calls={plan:0,review:0,image:0,commons:0};const before=globalThis.fetch;globalThis.fetch=claudeFirstFetch([commonsPage(2001),commonsPage(2002)],calls) as any;
 try{const result=await illustrate(env,w,"spent",{en:a});assert.deepEqual(result.en.images!.map(p=>p.id),["commons-2001","commons-2002"]);assert.equal(calls.image,0);}finally{globalThis.fetch=before;}
});

test("media settings default to Claude-first, validate choices and check image models only when generation is on",async()=>{
 const {env,d}=environment();
 assert.deepEqual(await mediaSettings(env),LEGACY_MEDIA);
 d.sqlite.exec("DELETE FROM media_settings");assert.deepEqual(await mediaSettings(env),DEFAULT_MEDIA_SETTINGS);
 d.sqlite.exec("DROP TABLE media_settings");assert.deepEqual(await mediaSettings(env),DEFAULT_MEDIA_SETTINGS);
 assert.throws(()=>normalizeMediaSettings({...DEFAULT_MEDIA_SETTINGS,sources:["web"]}),/이미지 수급/);
 assert.throws(()=>normalizeMediaSettings({...DEFAULT_MEDIA_SETTINGS,image_model:"dall-e"}),/이미지 수급/);
 const fresh=environment();
 await assert.rejects(()=>saveMediaSettings(fresh.env,DEFAULT_MEDIA_SETTINGS,null),/Gemini API 연결/);
 await assert.rejects(()=>saveMediaSettings(fresh.env,DEFAULT_MEDIA_SETTINGS,["gemini-3.1-flash-image"]),/Nano Banana 2\.1/);
 const commonsOnly={...DEFAULT_MEDIA_SETTINGS,sources:["commons"]};
 assert.deepEqual(await saveMediaSettings(fresh.env,commonsOnly,null),commonsOnly);assert.deepEqual(await mediaSettings(fresh.env),commonsOnly);
 const before=globalThis.fetch;globalThis.fetch=(async(url:any)=>String(url).includes("generativelanguage")?Response.json({models:[{name:"models/gemini-nano-banana-2.1",supportedGenerationMethods:["generateContent"]},{name:"models/gemini-3-pro-image",supportedGenerationMethods:["generateContent"]}]}):Response.json({data:[{id:"claude-sonnet-5-5"}]})) as any;
 try{
  Object.assign(fresh.env,{GEMINI_API_KEY:"test",ANTHROPIC_API_KEY:"test"});
  const catalog=await (await request("ai-models",fresh.env)).json() as any;
  assert.deepEqual(catalog.image_models.filter((m:any)=>m.available).map((m:any)=>m.id),["gemini-nano-banana-2.1","gemini-3-pro-image"]);assert.deepEqual(catalog.media,commonsOnly);
  const saved=await request("media-settings",fresh.env,{method:"PUT",body:JSON.stringify(DEFAULT_MEDIA_SETTINGS)});assert.equal(saved.status,200);assert.deepEqual(await mediaSettings(fresh.env),DEFAULT_MEDIA_SETTINGS);
 }finally{globalThis.fetch=before;}
});

test("the Supabase adapter inlines values safely and never repeats a write",async()=>{
 assert.equal(inlineParams("SELECT ? AS a, '?' AS b, \"x?\" AS c, ? AS d",["it's",-3]),"SELECT 'it''s' AS a, '?' AS b, \"x?\" AS c, (-3) AS d");
 assert.equal(inlineParams("INSERT INTO t VALUES(?,?,?,?)",[null,true,new Uint8Array([1,255]),"a\\b"]),"INSERT INTO t VALUES(NULL,1,'\\x01ff'::bytea,'a\\b')");
 assert.throws(()=>inlineParams("SELECT ?",[]),/인자가 부족/);assert.throws(()=>inlineParams("SELECT 1",[1]),/인자 수/);
 const calls:any[]=[];let fail=true;
 const db=supabaseDatabase("https://x.supabase.co","sb_secret_test",async(url,init)=>{calls.push({url,init});if(fail){fail=false;throw new Error("socket hang up");}return Response.json({rows:[{n:1}],changes:0});});
 assert.deepEqual(await db.prepare("SELECT ? AS n").bind(1).first(),{n:1});assert.equal(calls.length,2);
 assert.equal(calls[0].url,"https://x.supabase.co/rest/v1/rpc/blogwb_exec");assert.equal(calls[0].init.headers.apikey,"sb_secret_test");assert.equal(calls[0].init.headers.Authorization,undefined);
 assert.deepEqual(JSON.parse(calls[0].init.body),{q:"SELECT 1 AS n",returning_rows:false});
 const writes:any[]=[];const once=supabaseDatabase("https://x.supabase.co","eyJlegacy",async(_u,init)=>{writes.push(init);throw new Error("socket hang up");});
 await assert.rejects(()=>once.prepare("UPDATE t SET a=?").bind(1).run(),/DB 연결에 실패/);assert.equal(writes.length,1);assert.equal(writes[0].headers.Authorization,"Bearer eyJlegacy");
 const guarded=supabaseDatabase("https://x.supabase.co","k",async()=>Response.json({code:"P0001",message:"monthly_budget_exceeded"},{status:400}));
 await assert.rejects(()=>guarded.prepare("INSERT INTO ai_runs(id) VALUES(?) RETURNING id").bind("r").run(),/DB_ERROR 400 P0001: monthly_budget_exceeded/);
});

test("Postgres enforces the per-workspace budget caps and serialises reservations",async()=>{
 const {env,d}=environment();
 d.sqlite.exec("UPDATE workspace_budget_settings SET monthly=1,weekly=1,article=0.5 WHERE site_id='koreabylocal'");
 const insert="INSERT INTO ai_runs(id,article_key,month,week,reserved,status,created_at,model) VALUES(?,?,?,?,?,'running','now','m')";
 await env.WORKBOARD_DB.prepare(insert).bind("a","koreabylocal/x","2026-11","1","0.4").run();
 await assert.rejects(()=>env.WORKBOARD_DB.prepare(insert).bind("b","koreabylocal/x","2026-11","1",0.2).run(),/article_budget_exceeded/);
 await env.WORKBOARD_DB.prepare(insert).bind("c","koreabylocal/y","2026-11","1",0.5).run();
 await assert.rejects(()=>env.WORKBOARD_DB.prepare(insert).bind("d","koreabylocal/z","2026-11","1",0.2).run(),/(weekly|monthly)_budget_exceeded/);
 await assert.rejects(()=>env.WORKBOARD_DB.prepare(insert).bind("e","nowhere/z","2026-11","1",0.1).run(),/workspace_budget_missing/);
 assert.equal((d.sqlite.prepare("SELECT COUNT(*) AS n FROM ai_runs").get() as any).n,2);
});
