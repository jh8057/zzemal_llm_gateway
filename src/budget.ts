import type { Redis } from "ioredis";

export type Reservation =
  | { allowed: true; day: number }
  /** 하루가 바뀌어 다시 쓸 수 있을 때까지 남은 시간. */
  | { allowed: false; retryAfterSeconds: number };

export interface DailyUsage {
  /** 오늘의 시작과 끝. */
  startsAt: Date;
  resetsAt: Date;
  /** 진행 중인 요청의 예상 비용도 들어 있다. */
  spentNanoUsd: number;
  requests: number;
  cacheHits: number;
}

const DAY_SECONDS = 86_400;

/**
 * 모든 스크립트의 앞부분. 하루의 경계는 Redis 시계의 UTC 자정이며, 어제의 값은 지우고 시작한다.
 * 비용과 횟수가 해시 하나에 있어서 함께 초기화된다.
 */
const TODAY = `
local now = tonumber(redis.call('TIME')[1])
local day = math.floor(now / ${DAY_SECONDS})
local reset_in = (day + 1) * ${DAY_SECONDS} - now
if tonumber(redis.call('HGET', KEYS[1], 'day')) ~= day then redis.call('DEL', KEYS[1]) end
`;

/**
 * 오늘 쓴 비용에 예상 비용을 더해도 한도 안일 때만 더한다. 확인과 더하기가 스크립트 하나라서
 * 동시 요청이 같은 잔액을 보고 함께 통과하지 못한다. 한도가 0이면 확인 없이 더하기만 한다.
 */
const RESERVE = `${TODAY}
local estimate, limit = tonumber(ARGV[1]), tonumber(ARGV[2])
local spent = tonumber(redis.call('HGET', KEYS[1], 'spent')) or 0
if limit > 0 and spent + estimate > limit then return { 0, reset_in } end

redis.call('HSET', KEYS[1], 'day', day, 'spent', string.format('%.0f', spent + estimate))
redis.call('EXPIRE', KEYS[1], reset_in)
return { 1, day }
`;

/** 예약한 날이 이미 지났으면 오늘 비용을 건드리지 않는다. */
const ADJUST = `
if redis.call('HGET', KEYS[1], 'day') == ARGV[1] then
  redis.call('HINCRBY', KEYS[1], 'spent', ARGV[2])
end
`;

const COUNT = `${TODAY}
redis.call('HSET', KEYS[1], 'day', day)
redis.call('HINCRBY', KEYS[1], 'requests', 1)
redis.call('HINCRBY', KEYS[1], 'cache_hits', ARGV[1])
redis.call('EXPIRE', KEYS[1], reset_in)
`;

const READ = `${TODAY}
local saved = redis.call('HMGET', KEYS[1], 'spent', 'requests', 'cache_hits')
return { day, tonumber(saved[1]) or 0, tonumber(saved[2]) or 0, tonumber(saved[3]) or 0 }
`;

/** 게이트웨이 키마다 하루에 쓴 비용과 요청 수를 센다. 금액의 단위는 모두 나노달러. */
export function createDailyBudget(redis: Redis, limit: number) {
  const keyOf = (clientName: string) => `budget:${clientName}`;
  return {
    async reserve(clientName: string, estimate: number): Promise<Reservation> {
      const [allowed, value] = (await redis.eval(
        RESERVE,
        1,
        keyOf(clientName),
        estimate,
        limit,
      )) as [number, number];
      return allowed === 1
        ? { allowed: true, day: value }
        : { allowed: false, retryAfterSeconds: value };
    },

    /** 예약한 금액과 실제 금액의 차이를 반영한다. */
    async adjust(clientName: string, day: number, difference: number): Promise<void> {
      await redis.eval(ADJUST, 1, keyOf(clientName), day, difference);
    },

    async count(clientName: string, cacheHit: boolean): Promise<void> {
      await redis.eval(COUNT, 1, keyOf(clientName), cacheHit ? 1 : 0);
    },

    async read(clientName: string): Promise<DailyUsage> {
      const [day, spentNanoUsd, requests, cacheHits] = (await redis.eval(
        READ,
        1,
        keyOf(clientName),
      )) as [number, number, number, number];
      return {
        startsAt: new Date(day * DAY_SECONDS * 1000),
        resetsAt: new Date((day + 1) * DAY_SECONDS * 1000),
        spentNanoUsd,
        requests,
        cacheHits,
      };
    },
  };
}
