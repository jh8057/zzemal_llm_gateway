import { afterEach, expect, it, vi } from "vitest";
import { createMetrics } from "../src/metrics.js";
import { question, startGateway } from "./helpers.js";

let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
});

it("상태 코드별 요청 수, 지연 시간, 토큰, 비용을 센다", async () => {
  gateway = await startGateway({
    modelPrices: { "*": { input: 1, output: 4 } },
    rateLimit: { perMinute: 1, burst: 4 },
  });
  const { chat, get, url, fakeAi } = gateway;
  await (await chat(question())).text();
  await (await chat(question())).text(); // 캐시
  await (await chat(question({ model: "fake-status-500" }))).text();

  const client = new AbortController();
  const pending = chat(question({ model: "fake-hang", max_tokens: 0 }), { signal: client.signal });
  await vi.waitFor(() => expect(fakeAi.requests).toHaveLength(3));
  client.abort();
  await expect(pending).rejects.toThrow();

  await (await chat(question())).text(); // 요청 제한
  await (await fetch(`${url}/v1/chat/completions`, { method: "POST" })).text(); // 키 없음

  await vi.waitFor(async () => {
    const text = await (await get("/metrics")).text();
    expect(text).toContain('gateway_requests_total{status="200"} 2\n');
    expect(text).toContain('gateway_requests_total{status="401"} 1\n');
    expect(text).toContain('gateway_requests_total{status="429"} 1\n');
    expect(text).toContain('gateway_requests_total{status="500"} 1\n');
    expect(text).toContain('gateway_requests_total{status="canceled"} 1\n');
    expect(text).toContain('gateway_request_duration_seconds_count{cache="hit"} 1\n');
    // 실패한 요청의 시간은 넣지 않는다.
    expect(text).toContain('gateway_request_duration_seconds_count{cache="miss"} 1\n');
    expect(text).toContain('gateway_tokens_total{type="prompt"} 10\n');
    expect(text).toContain('gateway_tokens_total{type="completion"} 4\n');
    // 답을 받은 요청의 26,000나노달러에 끊긴 요청의 예상 입력 비용이 더해진다.
    const cost = Number(/^gateway_cost_usd_total (.+)$/m.exec(text)?.[1]);
    expect(cost).toBeGreaterThan(0.000026);
    expect(cost).toBeLessThan(0.0001);
  });
});

it("지연 시간 구간은 누적으로 센다", () => {
  const metrics = createMetrics();
  for (const ms of [5, 7, 300, 90_000]) metrics.recordLatency("miss", ms);
  const text = metrics.render();
  const bucket = (le: string) =>
    Number(new RegExp(`_bucket{cache="miss",le="${le.replace("+", "\\+")}"} (\\d+)`).exec(text)?.[1]);
  expect([bucket("0.005"), bucket("0.01"), bucket("0.25"), bucket("0.5")]).toEqual([1, 2, 2, 3]);
  expect([bucket("60"), bucket("+Inf")]).toEqual([3, 4]);
  expect(text).toContain('gateway_request_duration_seconds_sum{cache="miss"} 90.312\n');
});
