import type { Redis } from "ioredis";

export interface RateLimit {
  /** 1분 동안 다시 채워지는 요청 수. */
  perMinute: number;
  /** 한꺼번에 몰아서 보낼 수 있는 최대 요청 수(버킷 크기). */
  burst: number;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  /** 다음 요청이 허용될 때까지 남은 시간. 허용됐으면 0. */
  retryAfterMs: number;
}

/**
 * 토큰 버킷. 읽기, 계산, 쓰기를 스크립트 하나로 묶어 동시 요청이 같은 토큰을 두 번 쓰지 못한다.
 * 게이트웨이 서버들의 시계가 달라도 결과가 같도록 시간은 Redis의 것을 쓴다.
 */
const TAKE_TOKEN = `
local burst = tonumber(ARGV[1])
local per_ms = tonumber(ARGV[2]) / 60000
local time = redis.call('TIME')
local now = time[1] * 1000 + time[2] / 1000

local bucket = redis.call('HMGET', KEYS[1], 'tokens', 'at')
local tokens = tonumber(bucket[1]) or burst
local at = tonumber(bucket[2]) or now
tokens = math.min(burst, tokens + math.max(0, now - at) * per_ms)

local allowed, retry_ms = 0, 0
if tokens >= 1 then
  allowed = 1
  tokens = tokens - 1
else
  retry_ms = math.ceil((1 - tokens) / per_ms)
end

redis.call('HSET', KEYS[1], 'tokens', tokens, 'at', now)
-- 버킷이 가득 차면 처음 상태와 같으므로 그때 지워지게 한다.
redis.call('PEXPIRE', KEYS[1], math.ceil((burst - tokens) / per_ms))
return { allowed, math.floor(tokens), retry_ms }
`;

export function createRateLimiter(redis: Redis, { perMinute, burst }: RateLimit) {
  return async (clientName: string): Promise<RateLimitResult> => {
    const [allowed, remaining, retryAfterMs] = (await redis.eval(
      TAKE_TOKEN,
      1,
      `ratelimit:${clientName}`,
      burst,
      perMinute,
    )) as [number, number, number];
    return { allowed: allowed === 1, remaining, retryAfterMs };
  };
}
