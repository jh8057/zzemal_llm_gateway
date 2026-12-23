import { expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const env = {
  GATEWAY_API_KEYS: "web:key-a, batch:key-b",
  UPSTREAM_BASE_URL: "http://ai.test/v1/",
  UPSTREAM_API_KEY: "upstream",
};

it("환경 변수를 읽고 기본값을 채운다", () => {
  expect(loadConfig(env)).toEqual({
    port: 8080,
    redisUrl: "redis://127.0.0.1:6379",
    clientKeys: [
      { name: "web", key: "key-a" },
      { name: "batch", key: "key-b" },
    ],
    upstreamBaseUrl: "http://ai.test/v1",
    upstreamApiKey: "upstream",
    upstreamTimeoutMs: 60_000,
    rateLimit: { perMinute: 60, burst: 20 },
    cacheTtlSeconds: 3_600,
    dailyBudgetNanoUsd: 0,
    modelPrices: {},
  });
});

it.each(["GATEWAY_API_KEYS", "UPSTREAM_BASE_URL", "UPSTREAM_API_KEY"])(
  "%s가 없으면 시작하지 않는다",
  (name) => expect(() => loadConfig({ ...env, [name]: "" })).toThrow(name),
);

it("키 형식이 틀려도 오류 메시지에 키를 노출하지 않는다", () => {
  const load = () => loadConfig({ ...env, GATEWAY_API_KEYS: "web:key-a,leaky-secret" });
  expect(load).toThrow("entry 2");
  expect(load).not.toThrow("leaky-secret");
});

it("이름이나 키가 겹치면 거절한다", () => {
  expect(() => loadConfig({ ...env, GATEWAY_API_KEYS: "a:same,b:same" })).toThrow("repeats");
});

it("캐시 시간은 0(끔)을 허용하지만 음수와 숫자가 아닌 값은 거절한다", () => {
  expect(loadConfig({ ...env, CACHE_TTL_SECONDS: "0" }).cacheTtlSeconds).toBe(0);
  expect(() => loadConfig({ ...env, CACHE_TTL_SECONDS: "-1" })).toThrow("CACHE_TTL_SECONDS");
  expect(() => loadConfig({ ...env, CACHE_TTL_SECONDS: "1h" })).toThrow("CACHE_TTL_SECONDS");
});

it("비용 한도와 모델별 가격을 읽는다", () => {
  const config = loadConfig({
    ...env,
    DAILY_BUDGET_USD: "0.5",
    MODEL_PRICES: "llama3:8b=0.1:0.2, *=5:20",
  });
  expect(config.dailyBudgetNanoUsd).toBe(500_000_000);
  expect(config.modelPrices).toEqual({
    "llama3:8b": { input: 0.1, output: 0.2 },
    "*": { input: 5, output: 20 },
  });
});

it("한도만 있고 가격이 없거나 형식이 틀리면 시작하지 않는다", () => {
  expect(() => loadConfig({ ...env, DAILY_BUDGET_USD: "1" })).toThrow("MODEL_PRICES");
  expect(() => loadConfig({ ...env, MODEL_PRICES: "gpt=1" })).toThrow("MODEL_PRICES");
  expect(() => loadConfig({ ...env, MODEL_PRICES: "gpt=1:-2" })).toThrow("MODEL_PRICES");
  expect(() => loadConfig({ ...env, DAILY_BUDGET_USD: "$1" })).toThrow("DAILY_BUDGET_USD");
});
