export type Env = {
  MEDIA_POLICY?: string;
  GEMINI_IMAGES_ENABLED?: string;
  [name: string]: unknown;
  SCHEDULER_TOKEN?: string;
  CONNECTION_SECRET?: string;
  AI?: Ai;
  PUBLIC_WORKBOARD_URL?: string;
  /** Supabase Postgres (schema blogwb) behind a D1-shaped handle; see db.ts. */
  WORKBOARD_DB: D1Database;
  BLOGWB_SUPABASE_URL?: string;
  BLOGWB_SUPABASE_SERVICE_ROLE_KEY?: string;
  DASHBOARD_PASSWORD: string;
  DASHBOARD_SESSION_SECRET: string;
  NATIVE_BLOG_SUPABASE_URL?: string;
  NATIVE_BLOG_SUPABASE_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  GEMINI_API_KEY?: string;
  AI_WORKER_MODEL?: string;
  AI_REVIEW_MODEL?: string;
  MEDIA_GENERATION_REVISION?: number;
  MEDIA_RECOVERY_REASONS?: string[];
  MEDIA_MANUAL_ONLY?:boolean;
  MEDIA_EXCLUDED_IDS?:string[];
  MEDIA_EDITORIAL_BRIEF?: import("./media-brief").MediaBrief;
  MEDIA_IMAGE_SLOT?:number;
  MEDIA_REPAIR?: {slot:number; reasons:string[]};
  MEDIA_ROUND?: number;
  MEDIA_SETTINGS?: import("../shared/media-policy").MediaSettings;
  AI_ANTHROPIC_EFFORT?: string;
  AI_OUTPUT_BOOST?: number;
  AI_PROVIDER?: string;
  AI_ENABLED?: string;
};
export type Context = {
  request: Request;
  env: Env;
  waitUntil: (promise: Promise<unknown>) => void;
};
