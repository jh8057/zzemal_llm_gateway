import { Redis, type RedisOptions } from "ioredis";

export function createRedis(
  url: string,
  keyPrefix = "gateway:",
  options: RedisOptions = {},
): Redis {
  // Redis가 죽었을 때 요청이 재접속을 기다리며 쌓이지 않고 바로 실패하게 한다.
  return new Redis(url, { keyPrefix, maxRetriesPerRequest: 1, commandTimeout: 1_000, ...options });
}
