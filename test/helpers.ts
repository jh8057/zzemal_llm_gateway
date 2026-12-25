import { randomUUID } from "node:crypto";
import { buildApp } from "../src/app.js";
import type { Config } from "../src/config.js";
import { createRedis } from "../src/redis.js";
import { startFakeAi, type FakeAiOptions } from "../fake-ai/server.js";

export const CLIENT_KEY = "test-client-key";
export const UPSTREAM_KEY = "test-upstream-key";

/** 진짜 HTTP 포트로 띄운 게이트웨이와 가짜 AI 서버 한 쌍. */
export async function startGateway(
  overrides: Partial<Config> = {},
  fakeAiOptions: FakeAiOptions = {},
  /** 같은 값을 주면 Redis를 함께 쓰는 게이트웨이 여러 대가 된다. 기본은 테스트마다 분리. */
  keyPrefix = `test:${randomUUID()}:`,
) {
  const fakeAi = await startFakeAi(fakeAiOptions);
  const config: Config = {
    port: 0,
    redisUrl: process.env.REDIS_URL ?? "redis://127.0.0.1:6379",
    clientKeys: [{ name: "tester", key: CLIENT_KEY }],
    modelRoutes: {},
    upstreamTimeoutMs: 5_000,
    providerCooldownMs: 30_000,
    rateLimit: { perMinute: 60_000, burst: 1_000 },
    cacheTtlSeconds: 60,
    dailyBudgetNanoUsd: 0,
    modelPrices: {},
    ...overrides,
    providers: {
      default: { baseUrl: fakeAi.baseUrl, apiKey: UPSTREAM_KEY },
      ...overrides.providers,
    },
  };
  const redis = createRedis(config.redisUrl, keyPrefix);
  redis.on("error", () => {}); // 연결 실패는 각 테스트가 응답으로 확인한다.
  const app = buildApp({ config, redis });
  const url = await app.listen({ host: "127.0.0.1", port: 0 });

  return {
    url,
    fakeAi,
    get: (path: string, key = CLIENT_KEY) =>
      fetch(`${url}${path}`, { headers: { authorization: `Bearer ${key}` } }),
    chat: (body: unknown, init: RequestInit = {}) =>
      fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${CLIENT_KEY}` },
        body: typeof body === "string" ? body : JSON.stringify(body),
        ...init,
      }),
    close: async () => {
      await fakeAi.close();
      // fetch는 요청을 취소하면 빈 연결을 새로 열어 둔다. 이것까지 끊어야 서버가 바로 닫힌다.
      app.server.closeAllConnections();
      await app.close();
      redis.disconnect();
    },
  };
}

export const question = (extra: Record<string, unknown> = {}) => ({
  model: "fake-model",
  messages: [{ role: "user", content: "안녕?" }],
  ...extra,
});
