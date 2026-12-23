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
}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
  return {
    port: positiveInt(env, "PORT", 8080),
    redisUrl: env.REDIS_URL || "redis://127.0.0.1:6379",
    clientKeys: parseClientKeys(required(env, "GATEWAY_API_KEYS")),
    upstreamBaseUrl: required(env, "UPSTREAM_BASE_URL").replace(/\/+$/, ""),
    upstreamApiKey: required(env, "UPSTREAM_API_KEY"),
    upstreamTimeoutMs: positiveInt(env, "UPSTREAM_TIMEOUT_MS", 60_000),
    rateLimit: {
      perMinute: positiveInt(env, "RATE_LIMIT_PER_MINUTE", 60),
      burst: positiveInt(env, "RATE_LIMIT_BURST", 20),
    },
    cacheTtlSeconds: integer(env, "CACHE_TTL_SECONDS", 3_600, 0),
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
