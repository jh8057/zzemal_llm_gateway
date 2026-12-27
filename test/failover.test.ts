import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FAKE_ANSWER, startFakeAi, type FakeAiOptions } from "../fake-ai/server.js";
import type { CallRecord } from "../src/call-log.js";
import type { Config } from "../src/config.js";
import { createRedis } from "../src/redis.js";
import { CLIENT_KEY, question, startGateway } from "./helpers.js";

const BACKUP_KEY = "test-backup-key";
const noCache = {
  "content-type": "application/json",
  authorization: `Bearer ${CLIENT_KEY}`,
  "cache-control": "no-cache",
};
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** 기본 제공자(fakeAi)와 backup, 두 AI 서버를 둔 게이트웨이. */
async function start(overrides: Partial<Config> = {}, backupOptions: FakeAiOptions = {}) {
  const prefix = `test:${randomUUID()}:`;
  const backup = await startFakeAi(backupOptions);
  cleanups.push(() => backup.close());
  const redis = createRedis(process.env.REDIS_URL ?? "redis://127.0.0.1:6379", prefix);
  cleanups.push(async () => redis.disconnect());
  const gateway = await startGateway(
    {
      providers: { backup: { baseUrl: backup.baseUrl, apiKey: BACKUP_KEY } },
      // 이름이 fake-status-500 같은 모델은 기본 제공자에서 실패하고, backup의 fake-model은 성공한다.
      modelRoutes: { "*": [{ provider: "default" }, { provider: "backup", model: "fake-model" }] },
      ...overrides,
    },
    {},
    prefix,
  );
  cleanups.push(() => gateway.close());
  const recorded = async (count = 1): Promise<CallRecord[]> => {
    await vi.waitFor(async () => expect(await redis.xlen("calls")).toBe(count));
    const entries = await redis.xrange("calls", "-", "+");
    return entries.map(([, fields]) => JSON.parse(fields[1]!));
  };
  return { ...gateway, backup, recorded };
}

describe("제공자 고르기", () => {
  it("모델 이름으로 제공자를 고르고, 그곳의 키와 모델 이름으로 부른다", async () => {
    const gateway = await start({
      modelRoutes: { fast: [{ provider: "backup", model: "fake-model" }] },
    });
    const response = await gateway.chat(question({ model: "fast" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("x-provider")).toBe("backup");
    expect(gateway.fakeAi.requests).toHaveLength(0);
    expect(gateway.backup.requests[0]).toMatchObject({
      authorization: `Bearer ${BACKUP_KEY}`,
      body: { ...question(), model: "fake-model" },
    });
  });

  it("경로가 없는 모델은 기본 제공자로 간다", async () => {
    const gateway = await start({ modelRoutes: { fast: [{ provider: "backup" }] } });
    for (const model of ["fake-model", "constructor"]) {
      const response = await gateway.chat(question({ model }));
      expect(response.headers.get("x-provider")).toBe("default");
    }
  });
});

describe("실패하면 넘기기", () => {
  it.each([
    ["500", { model: "fake-status-500" }],
    ["429", { model: "fake-status-429" }],
    ["키 거절", { model: "fake-status-401" }],
    ["500 (스트리밍)", { model: "fake-status-500", stream: true }],
  ])("%s", async (_, extra) => {
    const gateway = await start();
    const response = await gateway.chat(question(extra));
    expect(response.status).toBe(200);
    expect(response.headers.get("x-provider")).toBe("backup");
    expect(response.headers.get("retry-after")).toBeNull();
    expect(await response.text()).toContain("stream" in extra ? "[DONE]" : FAKE_ANSWER);
    expect(gateway.fakeAi.requests).toHaveLength(1);
  });

  it("연결할 수 없을 때와 시간이 넘었을 때도 넘긴다", async () => {
    const slow = await start({ upstreamTimeoutMs: 200 });
    expect((await slow.chat(question({ model: "fake-hang" }))).status).toBe(200);

    const down = await start();
    await down.fakeAi.close();
    expect((await down.chat(question())).status).toBe(200);
  });

  it("요청이 잘못된 4xx는 넘기지 않는다", async () => {
    const gateway = await start();
    expect((await gateway.chat(question({ model: "fake-status-400" }))).status).toBe(400);
    expect(gateway.backup.requests).toHaveLength(0);
  });

  it("호출자가 끊으면 넘기지 않는다", async () => {
    const gateway = await start();
    const client = new AbortController();
    const pending = gateway.chat(question({ model: "fake-hang" }), { signal: client.signal });
    await vi.waitFor(() => expect(gateway.fakeAi.requests).toHaveLength(1));
    client.abort();
    await expect(pending).rejects.toThrow();
    expect((await gateway.recorded())[0]).toMatchObject({ provider: "default", failedProviders: [] });
    expect(gateway.backup.requests).toHaveLength(0);
  });

  it("모두 실패하면 마지막 실패를 돌려준다", async () => {
    const gateway = await start({
      modelRoutes: {
        "fake-status-500": [
          { provider: "default" },
          { provider: "backup", model: "fake-status-429" },
        ],
      },
    });
    const response = await gateway.chat(question({ model: "fake-status-500" }));
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("7");
    expect((await gateway.recorded())[0]).toMatchObject({
      status: 429,
      provider: "backup",
      failedProviders: ["default"],
    });
  });

  it("넘겨받은 곳의 답은 캐시하지 않는다", async () => {
    const gateway = await start();
    const failing = question({ model: "fake-status-500" });
    await (await gateway.chat(failing)).text();
    expect((await gateway.chat(failing)).headers.get("x-cache")).toBe("MISS");
    expect(gateway.fakeAi.requests).toHaveLength(2);
  });
});

describe("응답이 없는 제공자 건너뛰기", () => {
  const hang = question({ model: "fake-hang" });

  it("세 번 이어서 응답이 없으면 기다리지 않고 바로 넘긴다", async () => {
    const gateway = await start({ upstreamTimeoutMs: 200 });
    for (let i = 0; i < 5; i++) {
      const response = await gateway.chat(hang);
      expect(response.status).toBe(200);
      expect(response.headers.get("x-provider")).toBe("backup");
      await response.text();
    }
    expect(gateway.fakeAi.requests).toHaveLength(3);
    // 건너뛴 요청도 넘긴 것으로 남고, 그 답은 캐시하지 않는다.
    const calls = await gateway.recorded(5);
    expect(calls.map((call) => call.failedProviders)).toEqual(Array(5).fill(["default"]));
    expect(calls.map((call) => call.cache)).toEqual(Array(5).fill("miss"));
  });

  it("쉬는 시간이 끝난 뒤 답이 오면 원래 제공자로 돌아간다", async () => {
    const gateway = await start({ upstreamTimeoutMs: 100, providerCooldownMs: 500 });
    for (let i = 0; i < 3; i++) await gateway.chat(hang);
    const provider = async () =>
      (await gateway.chat(question(), { headers: noCache })).headers.get("x-provider");
    expect(await provider()).toBe("backup");
    await sleep(550);
    expect(await provider()).toBe("default");
    expect(await provider()).toBe("default");
  });

  it("오류로라도 답하는 제공자는 계속 부른다", async () => {
    const gateway = await start();
    for (const status of [500, 429, 401, 500, 500]) {
      await gateway.chat(question({ model: `fake-status-${status}` }));
    }
    expect(gateway.fakeAi.requests).toHaveLength(5);
  });

  it("넘길 곳이 없으면 건너뛰지 않는다", async () => {
    const gateway = await start({ upstreamTimeoutMs: 100, modelRoutes: {} });
    for (let i = 0; i < 4; i++) expect((await gateway.chat(hang)).status).toBe(504);
    expect(gateway.fakeAi.requests).toHaveLength(4);
  });

  it("건너뛴 뒤 넘길 곳의 비용이 한도를 넘으면 한도 오류가 아니라 502를 준다", async () => {
    const gateway = await start({
      upstreamTimeoutMs: 100,
      dailyBudgetNanoUsd: 100,
      modelPrices: {
        "*": { input: 0, output: 0 },
        "backup/fake-model": { input: 0, output: 1 },
      },
    });
    for (let i = 0; i < 3; i++) expect((await gateway.chat(hang)).status).toBe(504);
    const response = await gateway.chat(hang);
    expect(response.status).toBe(502);
    expect((await response.json()).error.code).toBe("upstream_unavailable");
    expect((await gateway.recorded(4))[3]).toMatchObject({
      provider: "default",
      failedProviders: [],
      costNanoUsd: 0,
    });
  });
});

describe("넘긴 요청의 비용과 기록", () => {
  // 가짜 답은 4토큰이다. 출력 1토큰이 기본 제공자는 1, backup은 3나노달러.
  const modelPrices = {
    "*": { input: 0, output: 0.001 },
    "backup/fake-model": { input: 0, output: 0.003 },
  };

  it.each([false, true])("넘긴 곳의 가격으로 센다 (stream: %s)", async (stream) => {
    const gateway = await start({ modelPrices, dailyBudgetNanoUsd: 10_000 });
    await (await gateway.chat(question({ model: "fake-status-500", stream }))).text();
    expect((await gateway.recorded())[0]).toMatchObject({
      model: "fake-status-500",
      provider: "backup",
      upstreamModel: "fake-model",
      failedProviders: ["default"],
      status: 200,
      completionTokens: 4,
      costNanoUsd: 12,
    });
    expect((await (await gateway.get("/v1/usage")).json()).cost_usd).toBe(12e-9);
  });

  it("시간이 넘어 넘긴 요청은 앞선 곳의 예상 비용도 더한다", async () => {
    const gateway = await start({ modelPrices, upstreamTimeoutMs: 200 });
    await (await gateway.chat(question({ model: "fake-hang", max_tokens: 10 }))).text();
    expect((await gateway.recorded())[0]).toMatchObject({ completionTokens: 4, costNanoUsd: 10 + 12 });
    expect((await (await gateway.get("/v1/usage")).json()).cost_usd).toBe(22e-9);
  });

  it("넘길 곳의 비용이 한도를 넘으면 원래 실패를 돌려준다", async () => {
    const gateway = await start({ modelPrices, dailyBudgetNanoUsd: 20 });
    const response = await gateway.chat(question({ model: "fake-status-500", max_tokens: 10 }));
    expect(response.status).toBe(500);
    expect((await response.json()).error.message).toBe("fake 500");
    expect(response.headers.get("x-should-retry")).toBeNull();
    expect(gateway.backup.requests).toHaveLength(0);
    expect((await gateway.recorded())[0]).toMatchObject({ provider: "default", costNanoUsd: 0 });
  });
});
