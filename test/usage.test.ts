import { afterEach, describe, expect, it, vi } from "vitest";
import { CLIENT_KEY, question, startGateway } from "./helpers.js";

let gateway: Awaited<ReturnType<typeof startGateway>>;
afterEach(() => gateway.close());

const OTHER_KEY = "test-other-key";
const clientKeys = [
  { name: "tester", key: CLIENT_KEY },
  { name: "other", key: OTHER_KEY },
];
// 출력 1토큰이 1나노달러. 가짜 답은 4토큰이다.
const modelPrices = { "fake-model": { input: 0, output: 0.001 } };

const usage = async (key?: string) => (await gateway.get("/v1/usage", key)).json();
const ask = async (extra = {}) => (await gateway.chat(question(extra))).text();

describe("GET /v1/usage", () => {
  it("오늘 쓴 비용, 남은 한도, 요청 수, 캐시 적중 수를 자기 키 것만 돌려준다", async () => {
    gateway = await startGateway({ clientKeys, modelPrices, dailyBudgetNanoUsd: 2_000 });
    await ask();
    await ask();
    await ask({ user: "someone" });

    // 횟수는 응답이 끝난 뒤에 센다.
    await vi.waitFor(async () => expect((await usage()).requests).toBe(3));
    const mine = await usage();
    expect(mine).toMatchObject({
      object: "usage",
      client: "tester",
      cost_usd: 8e-9,
      daily_budget_usd: 2e-6,
      remaining_usd: 1_992e-9,
      cache_hits: 1,
    });
    expect(Date.parse(mine.resets_at) - Date.parse(mine.starts_at)).toBe(86_400_000);
    expect(Date.parse(mine.resets_at)).toBeGreaterThan(Date.now());

    expect(await usage(OTHER_KEY)).toMatchObject({
      client: "other",
      cost_usd: 0,
      remaining_usd: 2e-6,
      requests: 0,
      cache_hits: 0,
    });
  });

  it("한도가 없어도 비용을 세고, 한도와 남은 금액은 null이다", async () => {
    gateway = await startGateway({ modelPrices });
    await ask();
    expect(await usage()).toMatchObject({
      cost_usd: 4e-9,
      daily_budget_usd: null,
      remaining_usd: null,
    });
  });

  it("키가 없으면 401, Redis가 없으면 503", async () => {
    gateway = await startGateway({ redisUrl: "redis://127.0.0.1:1" });
    expect((await fetch(`${gateway.url}/v1/usage`)).status).toBe(401);
    const response = await gateway.get("/v1/usage");
    expect(response.status).toBe(503);
    expect((await response.json()).error.code).toBe("usage_unavailable");
  });
});

describe("GET /v1/models", () => {
  it("설정에 이름이 있는 모델과 제공자를 OpenAI 형식으로 돌려준다", async () => {
    gateway = await startGateway({
      providers: { backup: { baseUrl: "http://ai.test/v1", apiKey: "k" } },
      modelRoutes: { fast: [{ provider: "backup", model: "m" }], "*": [{ provider: "default" }] },
      modelPrices: {
        "meta/llama": { input: 1, output: 1 },
        "backup/m": { input: 1, output: 1 },
        "*": { input: 1, output: 1 },
      },
    });
    expect(await (await gateway.get("/v1/models")).json()).toEqual({
      object: "list",
      data: [
        { id: "fast", object: "model", created: 0, owned_by: "backup" },
        { id: "meta/llama", object: "model", created: 0, owned_by: "default" },
      ],
    });
    expect((await fetch(`${gateway.url}/v1/models`)).status).toBe(401);
  });
});
