export interface Env {
  DB: D1Database;
  // secrets
  BOT_TOKEN: string;
  WEBHOOK_SECRET: string;
  ADMIN_PASSWORD_HASH?: string;
  // vars
  ENVIRONMENT?: string;
  BOT_USERNAME?: string;
  ADMIN_TELEGRAM_IDS?: string;
  ADMIN_USERNAME?: string;
  URL_SEND_MAX_BYTES?: string;
  PROXY_MAX_BYTES?: string;
  MAX_JOB_ATTEMPTS?: string;
  RETRY_BASE_DELAY_MS?: string;
  LEASE_MS?: string;
  PROGRESS_INTERVAL_MS?: string;
  JOB_RETENTION_DAYS?: string;
  ALLOW_PRIVATE_NETWORKS?: string;
  PROCESSOR_URL?: string; // optional Render worker, e.g. https://lqta-processor.onrender.com
  PROCESSOR_KEY?: string; // secret shared with the processor
  STREAM_MAX_BYTES?: string; // upper bound for the streamed (no-buffer) upload path
  PUBLIC_URL?: string; // this worker's public URL, used as the processor callback target
  SEPARATOR_URL?: string; // optional audio-separation service (needs ~2GB RAM, so never the free box)
  SEPARATOR_KEY?: string; // secret shared with the separator service
  TELEGRAM_API_BASE?: string; // tests only
  DOH_URL?: string; // tests only
  ACTIONS_TOKEN?: string; // secret: fine-grained PAT, Actions write on the one repo
  ACTIONS_REPO?: string; // "owner/repo" that holds the runner
  ACTIONS_REF?: string; // branch the runner lives on
  ACTIONS_WORKFLOW?: string; // workflow file name, default job.yml
  ACTIONS_ENABLED?: string; // "true" turns the Actions path on; anything else keeps the processor
}

export const TG_URL_LIMIT = 20 * 1024 * 1024; // Telegram: 20 MB max when Telegram fetches a URL
export const TG_UPLOAD_LIMIT = 50 * 1024 * 1024; // Telegram: 50 MB max for bot uploads
export const STREAM_DEFAULT = 45 * 1024 * 1024;   // start below Telegram's 50 MB: the free plan's 10 ms CPU is the real ceiling

export interface Config {
  urlSendMax: number;
  proxyMax: number;
  streamMax: number;
  maxAttempts: number;
  retryDelayMs: number;
  leaseMs: number;
  progressIntervalMs: number;
  retentionDays: number;
  allowPrivate: boolean;
  adminIds: Set<number>;
  tgBase: string;
  processorUrl: string;
  processorMax: number;
  separatorUrl: string;
  tgDownloadLimit: number;
  publicUrl: string;
  dohUrl: string;
  actionsRepo: string;
  actionsRef: string;
  actionsWorkflow: string;
  actionsEnabled: boolean;
}

function num(v: string | undefined, d: number): number {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) ? n : d;
}

export function getConfig(env: Env): Config {
  return {
    urlSendMax: Math.min(num(env.URL_SEND_MAX_BYTES, TG_URL_LIMIT), TG_URL_LIMIT),
    proxyMax: Math.min(num(env.PROXY_MAX_BYTES, TG_URL_LIMIT), TG_UPLOAD_LIMIT),
    streamMax: Math.min(num(env.STREAM_MAX_BYTES, STREAM_DEFAULT), TG_UPLOAD_LIMIT),
    maxAttempts: Math.max(1, num(env.MAX_JOB_ATTEMPTS, 3)),
    retryDelayMs: num(env.RETRY_BASE_DELAY_MS, 30000),
    leaseMs: num(env.LEASE_MS, 120000),
    progressIntervalMs: Math.max(1000, num(env.PROGRESS_INTERVAL_MS, 3000)),
    retentionDays: num(env.JOB_RETENTION_DAYS, 90),
    allowPrivate: env.ALLOW_PRIVATE_NETWORKS === "true",
    adminIds: new Set((env.ADMIN_TELEGRAM_IDS ?? "").split(/[,;\s]+/).filter(Boolean).map(Number).filter(Number.isFinite)),
    processorUrl: (env.PROCESSOR_URL ?? "").replace(/\/$/, ""),
    separatorUrl: (env.SEPARATOR_URL ?? "").replace(/\/$/, ""),
    processorMax: TG_UPLOAD_LIMIT,
    tgDownloadLimit: 20 * 1024 * 1024,
    publicUrl: (env.PUBLIC_URL ?? "").replace(/\/$/, ""),
    tgBase: (env.TELEGRAM_API_BASE || "https://api.telegram.org").replace(/\/$/, ""),
    dohUrl: env.DOH_URL || "https://cloudflare-dns.com/dns-query",
    actionsRepo: (env.ACTIONS_REPO ?? "").trim(),
    actionsRef: (env.ACTIONS_REF ?? "main").trim(),
    actionsWorkflow: (env.ACTIONS_WORKFLOW ?? "job.yml").trim(),
    actionsEnabled: env.ACTIONS_ENABLED === "true",
  };
}
