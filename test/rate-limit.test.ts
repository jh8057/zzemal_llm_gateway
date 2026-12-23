import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { CLIENT_KEY, question, startGateway } from "./helpers.js";

type Gateway = Awaited<ReturnType<typeof startGateway>>;
const gateways: Gateway[] = [];
afterEach(async () => {
  await Promise.all(gateways.splice(0).map((gateway) => gateway.close()));
});

async function start(...args: Parameters<typeof startGateway>) {
  const gateway = await startGateway(...args);
  gateways.push(gateway);
  return gateway;
}

it("게이트웨이 두 대에 동시에 몰려도 버킷 크기만큼만 통과한다", async () => {
  const rateLimit = { perMinute: 1, burst: 10 };
  const prefix = `test:${randomUUID()}:`;
  const a = await start({ rateLimit }, {}, prefix);
  const b = await start({ rateLimit }, {}, prefix);

  const responses = await Promise.all(
    Array.from({ length: 60 }, (_, i) => (i % 2 ? a : b).chat(question({ user: `user-${i}` }))),
  );

  const count = (status: number) => responses.filter((r) => r.status === status).length;
  expect(count(200)).toBe(10);
  expect(count(429)).toBe(50);
  expect(a.fakeAi.requests.length + b.fakeAi.requests.length).toBe(10);
});

it("남은 횟수를 알려주고, 넘으면 재시도 시간과 함께 OpenAI 형식의 429를 준다", async () => {
  const gateway = await start({ rateLimit: { perMinute: 6, burst: 2 } });

  const first = await gateway.chat(question());
  expect(first.headers.get("x-ratelimit-limit-requests")).toBe("2");
  expect(first.headers.get("x-ratelimit-remaining-requests")).toBe("1");
  await gateway.chat(question());

  const limited = await gateway.chat(question());
  expect(limited.status).toBe(429);
  expect(limited.headers.get("x-ratelimit-remaining-requests")).toBe("0");
  // 10초에 하나씩 채워진다.
  expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(9);
  expect(Number(limited.headers.get("retry-after"))).toBeLessThanOrEqual(10);
  expect((await limited.json()).error).toMatchObject({
    type: "rate_limit_error",
    code: "rate_limit_exceeded",
  });
});

it("안내한 시간만큼 기다리면 다시 통과한다", async () => {
  const gateway = await start({ rateLimit: { perMinute: 60, burst: 1 } });
  expect((await gateway.chat(question())).status).toBe(200);
  const limited = await gateway.chat(question());
  expect(limited.status).toBe(429);

  await sleep(Number(limited.headers.get("retry-after")) * 1000 + 10);
  expect((await gateway.chat(question())).status).toBe(200);
});

it("한 키가 다 써도 다른 키는 영향을 받지 않는다", async () => {
  const gateway = await start({
    rateLimit: { perMinute: 1, burst: 1 },
    clientKeys: [
      { name: "tester", key: CLIENT_KEY },
      { name: "other", key: "test-other-key" },
    ],
  });
  const asOther = {
    headers: { "content-type": "application/json", authorization: "Bearer test-other-key" },
  };

  expect((await gateway.chat(question())).status).toBe(200);
  expect((await gateway.chat(question())).status).toBe(429);
  expect((await gateway.chat(question(), asOther)).status).toBe(200);
});

it("Redis가 없으면 제한 없이 통과시킨다", async () => {
  const gateway = await start({
    redisUrl: "redis://127.0.0.1:1",
    rateLimit: { perMinute: 1, burst: 1 },
  });
  expect((await gateway.chat(question())).status).toBe(200);
  expect((await gateway.chat(question())).status).toBe(200);
});
