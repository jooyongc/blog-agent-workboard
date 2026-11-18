import type { Env } from "./env";
import { HttpError } from "./http";
import { requestGemini, parseGemini } from "./gemini";
import { budgetSettings } from "./budget";
export type ModelId =
  | "claude-haiku-4-5"
  | "claude-haiku-5-5"
  | "gemini-3.5-flash-lite"
  | "claude-opus-5-5"
  | "claude-sonnet-5-5"
  | "gemini-2.5-flash"
  | "gemini-3.1-flash-lite"
  | "gemini-3.6-flash"
  | "gemini-3.8-flash"
  | "gemini-3.1-pro-preview";
export const MODEL_RATES = {
  "claude-haiku-4-5": { input: 1, output: 5 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "gemini-3.5-flash-lite": { input: 0.3, output: 2.5 },
  "claude-opus-5-5": { input: 4, output: 20 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "gemini-2.5-flash": { input: 0.3, output: 2.5 },
  "gemini-3.1-flash-lite": { input: 0.25, output: 1.5 },
  "gemini-3.6-flash": { input: 0.75, output: 3.75 },
  "gemini-3.8-flash": { input: 0.75, output: 3.75 },
  "gemini-3.1-pro-preview": { input: 2, output: 12 },
} as const;
/** Claude models whose adaptive thinking cannot be turned off here; thinking is billed inside max_tokens. */
const THINKING_MODELS: readonly ModelId[] = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
/** Extra output room per effort level so thinking cannot crowd out the JSON answer the role was sized for. */
const THINKING_HEADROOM = { low: 2000, medium: 4000, high: 8000 } as const;
export type Effort = keyof typeof THINKING_HEADROOM;
/** Effort is always explicit because the 5.5 models default to different levels; Haiku 4.5 rejects the field. */
export function anthropicEffort(env: Env, model: ModelId): Effort | undefined {
  if (model === "claude-haiku-4-5") return undefined;
  const requested = String(env.AI_ANTHROPIC_EFFORT);
  return Object.hasOwn(THINKING_HEADROOM, requested) ? (requested as Effort) : "medium";
}
export function outputCeiling(model: ModelId, maxTokens: number, effort?: Effort) {
  return effort && THINKING_MODELS.includes(model) ? maxTokens + THINKING_HEADROOM[effort] : maxTokens;
}
export function workerModel(env: Env): ModelId {
  if(env.AI_WORKER_MODEL && Object.hasOwn(MODEL_RATES,env.AI_WORKER_MODEL))return env.AI_WORKER_MODEL as ModelId;
  return env.AI_PROVIDER === "gemini"
    ? "gemini-3.1-flash-lite"
    : "claude-haiku-5-5";
}
export function reviewModel(env: Env): ModelId {
  if(env.AI_REVIEW_MODEL && Object.hasOwn(MODEL_RATES,env.AI_REVIEW_MODEL))return env.AI_REVIEW_MODEL as ModelId;
  return env.AI_PROVIDER === "gemini"
    ? "gemini-3.1-pro-preview"
    : "claude-sonnet-5-5";
}
export function editorModel(env: Env): ModelId {
  return env.AI_WORKER_MODEL ? workerModel(env) : env.AI_PROVIDER === "gemini" ? workerModel(env) : reviewModel(env);
}
function modelRates(model: ModelId, tokens: number) {
  if(model === "claude-haiku-5-5" && tokens > 100000)return {input:0.5,output:2.5};
  if (model === "gemini-3.1-pro-preview" && tokens > 200000)
    return { input: 4, output: 18 };
  if (
    ["gemini-3.6-flash", "gemini-3.8-flash"].includes(model) &&
    Date.now() >= Date.UTC(2027, 0, 1)
  )
    return { input: 1.5, output: 7.5 };
  return MODEL_RATES[model];
}
export class ProviderWait extends HttpError {
  constructor(
    public code: number,
    public retrySeconds: number,
  ) {
    super(
      503,
      `AI 제공자가 일시적으로 요청을 제한했습니다 (HTTP ${code}). 잠시 후 자동 재개합니다.`,
    );
  }
}
export class IncompleteResponse extends HttpError {
  constructor(public reason: string, category?: string | null) {
    // A safety refusal is worded as a rejection so a persisted checkpoint never reclassifies it as recoverable.
    super(
      502,
      reason === "refusal"
        ? `AI 요청이 거절되었습니다 (Claude 안전 정책 검사${category ? ": " + category : ""}). 주제나 지시를 바꿔 다시 시도하세요.`
        : "AI 답변이 완결되지 않았습니다. 출력 복구가 필요합니다.",
    );
  }
  /** Truncation or an empty turn can be recovered with a larger output budget; safety blocks cannot. */
  get recoverable() {
    return /^(max_tokens|MAX_TOKENS|pause_turn|EMPTY|OTHER)$/.test(this.reason);
  }
}
/** The provider answered and billed, but the body was not the JSON the role promised. */
export class MalformedResponse extends HttpError {
  constructor(public detail = "") {
    super(502, "AI 응답 형식을 확인하지 못했습니다.");
  }
}
/** No answer was received, so the charge is unknown and the request must not be repeated automatically. */
export class UnsettledResponse extends HttpError {
  constructor(public detail = "") {
    super(
      502,
      "AI 응답을 받지 못했습니다 (시간 초과 또는 연결 오류). 비용이 확인되지 않아 자동 재시도하지 않았습니다.",
    );
  }
}
/** Output ceiling for the single automatic recovery of a role: twice the normal ceiling, at most 16k, never lower. */
export function boostedTokens(maxTokens: number, level: unknown) {
  return Number(level) >= 1
    ? Math.max(maxTokens, Math.min(16000, maxTokens * 2))
    : maxTokens;
}
export class BudgetWait extends HttpError {
  constructor(
    public scope: "weekly" | "monthly" | "article",
    public retryAt: string,
    message: string,
    public revision = 0,
  ) {
    super(429, message);
  }
}
export function budgetReset(
  scope: "weekly" | "monthly" | "article",
  now = Date.now(),
) {
  const local = new Date(now + 9 * 3600000);
  return scope === "weekly"
    ? new Date(
        (Math.floor((now + 9 * 3600000 - 4 * 86400000) / (7 * 86400000)) + 1) *
          7 *
          86400000 +
          4 * 86400000 -
          9 * 3600000,
      ).toISOString()
    : new Date(
        Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 1) -
          9 * 3600000,
      ).toISOString();
}
export async function modelJson(
  env: Env,
  key: string,
  system: string,
  input: unknown,
  maxTokens = 3500,
  search?: string[],
  model: ModelId = workerModel(env),
  images?: { mimeType: string; data: string }[],
) {

  const gemini = model.startsWith("gemini-");
  const apiKey = gemini ? env.GEMINI_API_KEY : env.ANTHROPIC_API_KEY;
  if (env.AI_ENABLED !== "true" || !apiKey)
    throw new HttpError(503, "AI 연결이 준비되지 않았습니다.");
  // A bounded automatic recovery of a truncated answer repeats the role with a larger output ceiling.
  maxTokens = boostedTokens(maxTokens, env.AI_OUTPUT_BOOST);
  const effort = gemini ? undefined : anthropicEffort(env, model);
  // The reservation covers the same ceiling the request sends, thinking included.
  maxTokens = outputCeiling(model, maxTokens, effort);
  const id = crypto.randomUUID(),
    now = Date.now(),
    month = new Date(now + 9 * 3600000).toISOString().slice(0, 7),
    week = String(
      Math.floor((now + 9 * 3600000 - 4 * 86400000) / (7 * 86400000)),
    );
  const bytes =
    new TextEncoder().encode(system + JSON.stringify(input)).length +
    (images?.length || 0) * 8192;
  const rates = modelRates(model, bytes);
  const reservation =
    (bytes * rates.input) / 1000000 +
    (maxTokens * rates.output) / 1000000 +
    (search?.length ? 0.1 : 0);
  try {
    await env.WORKBOARD_DB.prepare(
      "INSERT INTO ai_runs(id,article_key,month,week,reserved,status,created_at,model) VALUES(?,?,?,?,?,?,?,?)",
    )
      .bind(
        id,
        key,
        month,
        week,
        reservation,
        "running",
        new Date(now).toISOString(),
        model,
      )
      .run();
  } catch (error) {
    const detail = String(error);
    if (detail.includes("budget")) {
      const settings = await budgetSettings(env, key.split("/")[0]);
      const scope = detail.includes("monthly_budget")
        ? "monthly"
        : detail.includes("weekly_budget")
          ? "weekly"
          : "article";
      const label =
        scope === "monthly" ? "월간" : scope === "weekly" ? "주간" : "이 글의";
      throw new BudgetWait(
        scope,
        budgetReset(scope, now),
        `${label} AI 예산 $${settings[scope].toFixed(2)} 한도에 도달했습니다.`,
        settings.revision,
      );
    }
    throw new HttpError(503, "AI 예산 예약을 저장하지 못했습니다.");
  }
  let cost = 0,
    settled = false;
  try {
    const res = gemini
      ? await requestGemini(
          apiKey,
          model,
          system,
          input,
          maxTokens,
          search,
          images,
        )
      : await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          redirect: "manual",
          headers: {
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
            "Content-Type": "application/json",
          },
          signal: AbortSignal.timeout(180000),
          body: JSON.stringify({
            model,
            ...(effort ? { output_config: { effort } } : {}),
            max_tokens: maxTokens,
            system,
            messages: [{ role: "user", content: images?.length ? [{type:"text",text:JSON.stringify(input)},...images.map(image=>({type:"image",source:{type:"base64",media_type:image.mimeType,data:image.data}}))] : JSON.stringify(input) }],
            ...(search?.length
              ? {
                  tools: [
                    {
                      type: "web_search_20250305",
                      name: "web_search",
                      max_uses: 3,
                      allowed_domains: search,
                    },
                  ],
                }
              : {}),
          }),
        });
    if (!res.ok) {
      settled = true;
      if ([429, 500, 502, 503, 529].includes(res.status))
        throw new ProviderWait(
          res.status,
          Math.max(
            30,
            Math.min(300, Number(res.headers.get("Retry-After")) || 60),
          ),
        );
      const detail = (await res.json().catch(() => null)) as {
        error?: { message?: string };
      } | null;
      const hint =
        typeof detail?.error?.message === "string"
          ? detail.error.message
              .replaceAll(apiKey, "[credential]")
              .replace(/sk-[a-zA-Z0-9_-]+/g, "[credential]")
              .slice(0, 240)
          : "연결·모델 설정을 확인하세요.";
      throw new HttpError(
        502,
        "AI 요청이 거절되었습니다 (HTTP " + res.status + "): " + hint,
      );
    }
    const raw = (await res.json()) as any;
    const g = gemini ? await parseGemini(raw, search) : null;
    const d = gemini
      ? {
          stop_reason:
            g!.finish_reason === "STOP" ? "end_turn" : g!.finish_reason,
          content: [{ type: "text", text: g!.text }],
          usage: {
            input_tokens: g!.input_tokens,
            output_tokens: g!.output_tokens,
            server_tool_use: { web_search_requests: 0 },
          },
        }
      : (raw as {
          stop_reason: string;
          stop_details?: { category?: string | null } | null;
          content: { type: string; text?: string; content?: unknown }[];
          usage: {
            input_tokens: number;
            output_tokens: number;
            server_tool_use?: { web_search_requests: number };
          };
        });
    const actualRates = modelRates(model, d.usage.input_tokens);
    cost =
      ((d.usage.input_tokens - (g?.cached_tokens || 0)) * actualRates.input +
        ((g?.cached_tokens || 0) * actualRates.input) / 10 +
        d.usage.output_tokens * actualRates.output) /
        1000000 +
      (d.usage.server_tool_use?.web_search_requests ?? 0) * 0.01 +
      (model === "gemini-2.5-flash"
        ? (g?.searches || 0) > 0
          ? 0.035
          : 0
        : (g?.searches || 0) * 0.014);
    settled = true;
    await env.WORKBOARD_DB.prepare(
      "UPDATE ai_runs SET actual=?,reserved=?,status='complete' WHERE id=?",
    )
      .bind(cost, cost, id)
      .run();
    if (d.stop_reason !== "end_turn")
      throw new IncompleteResponse(
        d.stop_reason,
        "stop_details" in d ? d.stop_details?.category : undefined,
      );
    const text = d.content
      .filter((c) => c.type === "text")
      .map((c) => c.text ?? "")
      .join("\n")
      .trim()
      .replace(/^```(?:json)?\s*/, "")
      .replace(/\s*```$/, "");
    const start = text.indexOf("{"),
      end = text.lastIndexOf("}");
    const urls = new Set<string>();
    function collect(value: unknown) {
      if (!value || typeof value !== "object") return;
      if (Array.isArray(value)) {
        value.forEach(collect);
        return;
      }
      const item = value as Record<string, unknown>;
      if (typeof item.url === "string") urls.add(item.url);
      Object.values(item).forEach(collect);
    }
    collect(d.content);
    return {
      data: g?.data || JSON.parse(text.slice(start, end + 1)),
      cost_usd: cost,
      run_id: id,
      evidence_urls: g?.evidence_urls || Array.from(urls),
    };
  } catch (e) {
    await env.WORKBOARD_DB.prepare(
      "UPDATE ai_runs SET actual=?,reserved=CASE WHEN ?=1 THEN ? ELSE reserved END,status='failed' WHERE id=?",
    )
      .bind(settled ? cost : null, settled ? 1 : 0, cost, id)
      .run();
    if (e instanceof HttpError) throw e;
    // Timeouts keep actual=NULL, so the unknown charge stays gated for reconciliation.
    throw settled
      ? new MalformedResponse(String(e).slice(0, 160))
      : new UnsettledResponse(String(e).slice(0, 160));
  }
}
