import type { Redis } from "ioredis";

export type Reservation =
  | { allowed: true; day: number }
  /** 하루가 바뀌어 다시 쓸 수 있을 때까지 남은 시간. */
  | { allowed: false; retryAfterSeconds: number };

/**
 * 오늘 쓴 비용에 예상 비용을 더해도 한도 안일 때만 더한다. 확인과 더하기가 스크립트 하나라서
 * 동시 요청이 같은 잔액을 보고 함께 통과하지 못한다. 하루의 경계는 Redis 시계의 UTC 자정이다.
 */
const RESERVE = `
local estimate, limit = tonumber(ARGV[1]), tonumber(ARGV[2])
local now = tonumber(redis.call('TIME')[1])
local day = math.floor(now / 86400)
local reset_in = (day + 1) * 86400 - now

local saved = redis.call('HMGET', KEYS[1], 'day', 'spent')
local spent = tonumber(saved[1]) == day and tonumber(saved[2]) or 0
if spent + estimate > limit then return { 0, reset_in } end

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

/** 게이트웨이 키마다 하루에 쓴 비용을 센다. 금액의 단위는 모두 나노달러. */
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
  };
}
