import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLIENT_KEY, question, startGateway } from "./helpers.js";

let gateway: Awaited<ReturnType<typeof startGateway>>;
afterEach(() => gateway.close());

/** 응답을 끝까지 받고 캐시 결과와 본문을 돌려준다. */
async function ask(body: unknown, cacheControl?: string) {
  const response = await gateway.chat(body, {
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${CLIENT_KEY}`,
      ...(cacheControl && { "cache-control": cacheControl }),
    },
  });
  return {
    status: response.status,
    cache: response.headers.get("x-cache"),
    contentType: response.headers.get("content-type"),
    text: await response.text(),
  };
}

async function metrics() {
  const response = await fetch(`${gateway.url}/metrics`, {
    headers: { authorization: `Bearer ${CLIENT_KEY}` },
  });
  return response.text();
}

describe("응답 캐시", () => {
  it.each([false, true])("같은 질문은 AI 서버를 다시 부르지 않는다 (stream: %s)", async (stream) => {
    gateway = await startGateway();
    const first = await ask(question({ stream }));
    const second = await ask(question({ stream }));

    expect(first.cache).toBe("MISS");
    expect(second).toEqual({ ...first, cache: "HIT" });
    expect(gateway.fakeAi.requests).toHaveLength(1);
  });

  it("옵션이 하나라도 다르면 다른 질문이다", async () => {
    gateway = await startGateway();
    await ask(question());
    expect((await ask(question({ temperature: 0.3 }))).cache).toBe("MISS");
    expect((await ask(question({ model: "other-model" }))).cache).toBe("MISS");
    expect((await ask(question({ stream: true }))).cache).toBe("MISS");
    expect(gateway.fakeAi.requests).toHaveLength(4);
  });

  it("필드 순서만 다르면 같은 질문이다", async () => {
    gateway = await startGateway();
    await ask('{"model":"m","messages":[{"role":"user","content":"hi"}]}');
    const reordered = await ask('{"messages":[{"content":"hi","role":"user"}],"model":"m"}');
    expect(reordered.cache).toBe("HIT");
  });

  it("보관 시간이 지나면 다시 묻는다", async () => {
    gateway = await startGateway({ cacheTtlSeconds: 1 });
    await ask(question());
    await sleep(1_100);
    expect((await ask(question())).cache).toBe("MISS");
  });

  it("no-cache는 새 답을 받아 저장하고, no-store는 저장하지 않는다", async () => {
    gateway = await startGateway();
    expect((await ask(question(), "no-store")).cache).toBe("BYPASS");
    expect((await ask(question())).cache).toBe("MISS");
    expect((await ask(question(), "no-cache")).cache).toBe("BYPASS");
    expect((await ask(question())).cache).toBe("HIT");
    expect(gateway.fakeAi.requests).toHaveLength(3);
  });

  it("CACHE_TTL_SECONDS가 0이면 쓰지 않는다", async () => {
    gateway = await startGateway({ cacheTtlSeconds: 0 });
    await ask(question());
    expect((await ask(question())).cache).toBe("BYPASS");
    expect(gateway.fakeAi.requests).toHaveLength(2);
  });

  it("Redis가 없어도 답한다", async () => {
    gateway = await startGateway({ redisUrl: "redis://127.0.0.1:1" });
    expect(await ask(question())).toMatchObject({ status: 200, cache: "MISS" });
  });
});

describe("온전하지 않은 응답은 저장하지 않는다", () => {
  it.each([
    ["오류 상태 코드", { model: "fake-status-500" }],
    ["본문이 오류인 200", { model: "fake-error-200" }],
    ["[DONE] 없이 끝난 스트림", { model: "fake-no-done", stream: true }],
  ])("%s", async (_, extra) => {
    gateway = await startGateway();
    await ask(question(extra));
    expect((await ask(question(extra))).cache).toBe("MISS");
    expect(gateway.fakeAi.requests).toHaveLength(2);
  });

  it("AI 서버가 도중에 끊은 스트림", async () => {
    gateway = await startGateway({}, { chunkDelayMs: 10 });
    const cut = question({ model: "fake-cut", stream: true });
    await expect(ask(cut)).rejects.toThrow();
    await expect(ask(cut)).rejects.toThrow();
    expect(gateway.fakeAi.requests).toHaveLength(2);
  });

  it("호출자가 도중에 끊은 스트림", async () => {
    gateway = await startGateway({}, { chunkDelayMs: 50 });
    const client = new AbortController();
    const response = await gateway.chat(question({ stream: true }), { signal: client.signal });
    await response.body!.getReader().read();
    client.abort();

    await vi.waitFor(() => expect(gateway.fakeAi.requests[0]!.aborted).toBe(true));
    expect((await ask(question({ stream: true }))).cache).toBe("MISS");
  });
});

describe("GET /metrics", () => {
  it("캐시 결과별 횟수와 적중률을 보여준다", async () => {
    gateway = await startGateway();
    expect(await metrics()).toContain("gateway_cache_hit_ratio 0\n");

    for (let i = 0; i < 4; i++) await ask(question());
    await ask(question(), "no-store");

    const text = await metrics();
    expect(text).toContain('gateway_cache_requests_total{result="hit"} 3\n');
    expect(text).toContain('gateway_cache_requests_total{result="miss"} 1\n');
    expect(text).toContain('gateway_cache_requests_total{result="bypass"} 1\n');
    expect(text).toContain("gateway_cache_hit_ratio 0.75\n");
  });

  it("게이트웨이 키가 있어야 볼 수 있다", async () => {
    gateway = await startGateway();
    expect((await fetch(`${gateway.url}/metrics`)).status).toBe(401);
  });
});
