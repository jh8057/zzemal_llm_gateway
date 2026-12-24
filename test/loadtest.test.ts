import { afterEach, expect, it } from "vitest";
import { runLoad, summarize } from "../loadtest/load.js";
import { CLIENT_KEY, question, startGateway } from "./helpers.js";

let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
});

const load = (url: string, body: () => object) =>
  runLoad({ baseUrl: `${url}/v1`, apiKey: CLIENT_KEY, connections: 4, durationMs: 300, body });

it("백분위수는 순위 방식으로 고른다", () => {
  const values = Array.from({ length: 100 }, (_, i) => 100 - i);
  expect(summarize(values)).toEqual({ p50: 50, p95: 95, p99: 99 });
  expect(summarize([7])).toEqual({ p50: 7, p95: 7, p99: 7 });
});

it("보낸 요청 수, 지연 시간, 캐시 결과를 센다", async () => {
  gateway = await startGateway({}, { latencyMs: 50 });
  let i = 0;
  const result = await load(gateway.url, () => question({ user: `user-${i++}` }));

  expect(result.failures).toBe(0);
  expect(result.requests).toBe(i);
  expect(gateway.fakeAi.requests.length).toBe(i);
  expect(result.cache).toEqual({ MISS: i });
  // 타이머는 1ms 정도 일찍 끝날 수 있다.
  expect(result.latency.p50).toBeGreaterThanOrEqual(49);
});

it("스트리밍은 첫 바이트와 마지막 바이트의 시간을 따로 잰다", async () => {
  gateway = await startGateway({}, { chunkDelayMs: 20 });
  let i = 0;
  const result = await load(gateway.url, () => question({ stream: true, user: `user-${i++}` }));

  expect(result.failures).toBe(0);
  expect(result.latency.p50 - result.firstByte.p50).toBeGreaterThan(40);
});

it("거절되거나 끊긴 요청은 실패로 세고 지연 시간에 넣지 않는다", async () => {
  gateway = await startGateway({ rateLimit: { perMinute: 1, burst: 3 } });
  const limited = await load(gateway.url, () => question());
  expect(limited.requests).toBe(3);
  expect(limited.failures).toBeGreaterThan(0);

  const unreachable = await load("http://127.0.0.1:1", () => question());
  expect(unreachable.requests).toBe(0);
  expect(unreachable.failures).toBeGreaterThan(0);
});
