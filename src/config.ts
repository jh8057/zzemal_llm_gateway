import { NANO_PER_USD, type ModelPrices } from "./pricing.js";
import type { RateLimit } from "./rate-limit.js";

export interface ClientKey {
  /** 로그와 지표에 남기는 이름. 키 값 자체는 어디에도 남기지 않는다. */
  name: string;
  key: string;
}

export interface Config {
  port: number;
  redisUrl: string;
  clientKeys: ClientKey[];
  upstreamBaseUrl: string;
  upstreamApiKey: string;
  upstreamTimeoutMs: number;
  /** 키마다 따로 적용한다. */
  rateLimit: RateLimit;
  /** 0이면 캐시를 쓰지 않는다. */
  cacheTtlSeconds: number;
  /** 키마다 하루에 쓸 수 있는 비용(나노달러). 0이면 제한하지 않는다. */
  dailyBudgetNanoUsd: number;
  modelPrices: ModelPrices;
}

export interface WorkerConfig {
  redisUrl: string;
  databaseUrl: string;
}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
  const dailyBudgetUsd = amount(env.DAILY_BUDGET_USD || "0", "DAILY_BUDGET_USD");
  const dailyBudgetNanoUsd = Math.round(dailyBudgetUsd * NANO_PER_USD);
  const modelPrices = parseModelPrices(env.MODEL_PRICES);
  if (dailyBudgetUsd > 0 && Object.keys(modelPrices).length === 0) {
    throw new Error("MODEL_PRICES is required when DAILY_BUDGET_USD is set");
  }
  return {
    port: positiveInt(env, "PORT", 8080),
    redisUrl: redisUrl(env),
    clientKeys: parseClientKeys(required(env, "GATEWAY_API_KEYS")),
    upstreamBaseUrl: required(env, "UPSTREAM_BASE_URL").replace(/\/+$/, ""),
    upstreamApiKey: required(env, "UPSTREAM_API_KEY"),
    upstreamTimeoutMs: positiveInt(env, "UPSTREAM_TIMEOUT_MS", 60_000),
    rateLimit: {
      perMinute: positiveInt(env, "RATE_LIMIT_PER_MINUTE", 60),
      burst: positiveInt(env, "RATE_LIMIT_BURST", 20),
    },
    cacheTtlSeconds: integer(env, "CACHE_TTL_SECONDS", 3_600, 0),
    dailyBudgetNanoUsd,
    modelPrices,
  };
}

// 오류 메시지에는 비밀값이 섞이지 않도록 항목의 순번만 적는다.
function parseClientKeys(raw: string): ClientKey[] {
  const names = new Set<string>();
  const keys = new Set<string>();
  return raw.split(",").map((entry, i) => {
    const separator = entry.indexOf(":");
    const name = entry.slice(0, separator).trim();
    const key = entry.slice(separator + 1).trim();
    if (separator < 0 || !name || !key) {
      throw new Error(`GATEWAY_API_KEYS entry ${i + 1} must look like "name:key"`);
    }
    if (names.has(name) || keys.has(key)) {
      throw new Error(`GATEWAY_API_KEYS entry ${i + 1} repeats a name or key`);
    }
    names.add(name);
    keys.add(key);
    return { name, key };
  });
}

export function loadWorkerConfig(env: Env = process.env): WorkerConfig {
  return { redisUrl: redisUrl(env), databaseUrl: required(env, "DATABASE_URL") };
}

const redisUrl = (env: Env) => env.REDIS_URL || "redis://127.0.0.1:6379";

/** "모델=입력:출력"을 쉼표로 구분한다. 모델 이름에는 ":"이 들어갈 수 있다. */
function parseModelPrices(raw: string | undefined): ModelPrices {
  if (!raw) return {};
  return Object.fromEntries(
    raw.split(",").map((entry) => {
      const match = /^(.+)=([^=:]+):([^=:]+)$/.exec(entry.trim());
      if (!match) throw new Error(`MODEL_PRICES entry "${entry}" must look like "model=input:output"`);
      const [, model, input, output] = match as unknown as [string, string, string, string];
      return [
        model.trim(),
        { input: amount(input, "MODEL_PRICES"), output: amount(output, "MODEL_PRICES") },
      ];
    }),
  );
}

function amount(raw: string, name: string): number {
  const value = Number(raw);
  if (!raw.trim() || !Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must contain dollar amounts of at least 0`);
  }
  return value;
}

function required(env: Env, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const positiveInt = (env: Env, name: string, fallback: number) => integer(env, name, fallback, 1);

function integer(env: Env, name: string, fallback: number, min: number): number {
  const raw = env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be an integer of at least ${min}`);
  }
  return value;
}
