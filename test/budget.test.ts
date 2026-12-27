import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDailyBudget } from "../src/budget.js";
import { estimateUsage, readUsage } from "../src/pricing.js";
import { createRedis } from "../src/redis.js";
import { THINKING_TOKENS } from "../fake-ai/server.js";
import { CLIENT_KEY, question, startGateway } from "./helpers.js";

type Gateway = Awaited<ReturnType<typeof startGateway>>;
const gateways: Gateway[] = [];
afterEach(async () => {
  await Promise.all(gateways.splice(0).map((gateway) => gateway.close()));
});

// 출력 1토큰이 1나노달러가 되는 가격. 입력은 무료라서 비용은 답의 토큰 수와 같다.
// 가짜 AI 서버의 답은 4토큰이므로 한 번에 4나노달러가 든다.
const modelPrices = { "*": { input: 0, output: 0.001 } };
const ACTUAL = 4;

async function start(
  dailyBudgetNanoUsd: number,
  overrides: Parameters<typeof startGateway>[0] = {},
  ...rest: [Parameters<typeof startGateway>[1]?, string?]
) {
  const gateway = await startGateway(
    { dailyBudgetNanoUsd, modelPrices, cacheTtlSeconds: 0, ...overrides },
    ...rest,
  );
  gateways.push(gateway);
  return gateway;
}

async function ask(gateway: Gateway, extra: Record<string, unknown> = {}) {
  const response = await gateway.chat(question(extra));
  return { status: response.status, headers: response.headers, text: await response.text() };
}

describe("하루 비용 한도", () => {
  it.each([false, true])("실제 사용량으로 정산하고, 넘으면 거절한다 (stream: %s)", async (stream) => {
    const gateway = await start(2 * ACTUAL + 10);
    const request = { stream, max_tokens: 10 };
    // 예약(10)이 그대로 남았다면 두 번째부터 거절된다.
    for (let i = 0; i < 3; i++) expect((await ask(gateway, request)).status).toBe(200);

    const rejected = await ask(gateway, request);
    expect(rejected.status).toBe(429);
    expect(JSON.parse(rejected.text).error).toMatchObject({
      type: "insufficient_quota",
      code: "daily_budget_exceeded",
    });
    expect(rejected.headers.get("x-should-retry")).toBe("false");
    const retryAfter = Number(rejected.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(86_400);
    expect(gateway.fakeAi.requests).toHaveLength(3);
  });

  it.each([false, true])("생각 토큰도 비용과 한도에 넣는다 (stream: %s)", async (stream) => {
    const cost = ACTUAL + THINKING_TOKENS;
    const gateway = await start(cost + 9);
    const request = { model: "fake-thinking", stream, max_tokens: 10 };
    expect((await ask(gateway, request)).status).toBe(200);
    const usage = await (await gateway.get("/v1/usage")).json();
    // 비용은 올림하므로 1나노달러쯤 클 수 있다.
    expect(usage.cost_usd).toBeCloseTo(cost / 1e9, 8);
    expect((await ask(gateway, request)).status).toBe(429);
  });

  it("게이트웨이 두 대에 동시에 몰려도 예약한 만큼만 통과한다", async () => {
    const prefix = `test:${randomUUID()}:`;
    const a = await start(100, {}, { latencyMs: 300 }, prefix);
    const b = await start(100, {}, { latencyMs: 300 }, prefix);

    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) => ask(i % 2 ? a : b, { max_tokens: 10 })),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(10);
    expect(results.filter((r) => r.status === 429)).toHaveLength(30);
  });

  it("한 키가 다 써도 다른 키는 영향을 받지 않는다", async () => {
    const gateway = await start(ACTUAL, {
      clientKeys: [
        { name: "tester", key: CLIENT_KEY },
        { name: "other", key: "test-other-key" },
      ],
    });
    await ask(gateway, { max_tokens: 4 });
    expect((await ask(gateway, { max_tokens: 4 })).status).toBe(429);
    const other = await gateway.chat(question({ max_tokens: 4 }), {
      headers: { "content-type": "application/json", authorization: "Bearer test-other-key" },
    });
    expect(other.status).toBe(200);
  });

  it("한도를 다 써도 캐시된 답은 준다", async () => {
    const gateway = await start(ACTUAL, { cacheTtlSeconds: 60 });
    await ask(gateway, { max_tokens: 4 });
    expect((await ask(gateway, { max_tokens: 4, user: "new" })).status).toBe(429);
    expect((await ask(gateway, { max_tokens: 4 })).status).toBe(200);
  });

  it("AI 서버가 오류로 답하거나 연결되지 않으면 비용을 돌려준다", async () => {
    const gateway = await start(10);
    for (const model of ["fake-status-500", "fake-status-401"]) {
      await ask(gateway, { model, max_tokens: 10 });
    }
    expect((await ask(gateway, { max_tokens: 10 })).status).toBe(200);

    const down = await start(10);
    await down.fakeAi.close();
    expect((await ask(down, { max_tokens: 10 })).status).toBe(502);
    expect((await ask(down, { max_tokens: 10 })).status).toBe(502);
  });

  it("도중에 끊거나 시간이 넘은 요청은 예약한 비용을 남긴다", async () => {
    const slow = await start(10, { upstreamTimeoutMs: 100 });
    expect((await ask(slow, { model: "fake-hang", max_tokens: 10 })).status).toBe(504);
    expect((await ask(slow, { max_tokens: 10 })).status).toBe(429);

    const gateway = await start(10, {}, { chunkDelayMs: 50 });
    const client = new AbortController();
    const response = await gateway.chat(question({ stream: true, max_tokens: 10 }), {
      signal: client.signal,
    });
    await response.body!.getReader().read();
    client.abort();
    await vi.waitFor(() => expect(gateway.fakeAi.requests[0]!.aborted).toBe(true));
    expect((await ask(gateway, { max_tokens: 10 })).status).toBe(429);
  });

  it("가격을 모르는 모델은 거절한다", async () => {
    const gateway = await start(100, { modelPrices: { known: { input: 1, output: 1 } } });
    expect((await ask(gateway, { model: "unknown" })).status).toBe(400);
    expect((await ask(gateway, { model: "constructor" })).status).toBe(400);
    expect(gateway.fakeAi.requests).toHaveLength(0);
  });

  it("Redis가 없으면 제한 없이 통과시킨다", async () => {
    const gateway = await start(1, { redisUrl: "redis://127.0.0.1:1" });
    expect((await ask(gateway)).status).toBe(200);
  });

  it("날이 바뀌면 처음부터 세고, 어제 예약은 오늘 비용을 바꾸지 않는다", async () => {
    const prefix = `test:${randomUUID()}:`;
    const redis = createRedis(process.env.REDIS_URL ?? "redis://127.0.0.1:6379", prefix);
    try {
      const budget = createDailyBudget(redis, 10);
      const today = await budget.reserve("tester", 10);
      if (!today.allowed) throw new Error("first reservation must pass");
      expect((await budget.reserve("tester", 1)).allowed).toBe(false);

      await redis.hset("budget:tester", "day", today.day - 1);
      expect((await budget.reserve("tester", 10)).allowed).toBe(true);
      await budget.adjust("tester", today.day - 1, -10);
      expect((await budget.reserve("tester", 1)).allowed).toBe(false);
    } finally {
      redis.disconnect();
    }
  });
});

describe("스트리밍 사용량", () => {
  it("호출자가 요청했을 때만 사용량 조각을 내려준다", async () => {
    const gateway = await start(0);
    const hidden = await ask(gateway, { stream: true });
    expect(hidden.text).not.toContain('"usage"');
    expect(hidden.text).toContain("data: [DONE]");

    const shown = await ask(gateway, { stream: true, stream_options: { include_usage: true } });
    expect(shown.text).toContain('"usage"');
    expect(gateway.fakeAi.requests[0]!.body.stream_options).toEqual({ include_usage: true });
  });
});

describe("사용량 읽기", () => {
  const read = (completion_tokens: number, total_tokens?: unknown) =>
    readUsage({ usage: { prompt_tokens: 15, completion_tokens, total_tokens } });

  it("total_tokens에만 있는 생각 토큰을 출력으로 센다", () => {
    expect(read(18, 175)).toEqual({ promptTokens: 15, completionTokens: 160 });
  });

  it("completion_tokens에 이미 들어 있으면 두 번 세지 않는다", () => {
    expect(read(160, 175)).toEqual({ promptTokens: 15, completionTokens: 160 });
  });

  it("total_tokens가 없거나 틀려도 completion_tokens보다 적게 세지 않는다", () => {
    for (const total of [undefined, null, "175", 0, 20]) {
      expect(read(18, total)).toEqual({ promptTokens: 15, completionTokens: 18 });
    }
  });
});

describe("비용 예상", () => {
  it("base64 이미지의 길이를 토큰으로 세지 않는다", () => {
    const image = { image_url: { url: `data:image/png;base64,${"A".repeat(3_000_000)}` } };
    expect(estimateUsage({ messages: [image] }).promptTokens).toBeLessThan(2_000);
  });

  it("음수 max_tokens로 비용을 줄일 수 없다", () => {
    expect(estimateUsage({ max_tokens: -1_000_000 }).completionTokens).toBe(1_024);
    expect(estimateUsage({ max_tokens: 10, n: 3 }).completionTokens).toBe(30);
  });
});
