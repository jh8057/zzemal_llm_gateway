import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCallLog, type CallRecord } from "../src/call-log.js";
import { createCallWorker, DEAD_STREAM } from "../src/call-worker.js";
import { createRedis } from "../src/redis.js";
import { question, startGateway } from "./helpers.js";

const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://gateway:example-password@127.0.0.1:5432/gateway";

// 테스트마다 Redis 접두사와 PostgreSQL 스키마를 따로 쓴다.
let prefix: string;
let schema: string;
let db: Pool;
let redis: ReturnType<typeof createRedis>;
let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;

beforeEach(async () => {
  prefix = `test:${randomUUID()}:`;
  schema = `test_${randomUUID().replaceAll("-", "")}`;
  db = new Pool({ connectionString: DATABASE_URL, options: `-c search_path=${schema}` });
  await db.query(`CREATE SCHEMA ${schema}`);
  redis = createRedis(REDIS_URL, prefix);
});

afterEach(async () => {
  await gateway?.close();
  gateway = undefined;
  redis.disconnect();
  await db.query(`DROP SCHEMA ${schema} CASCADE`);
  await db.end();
});

const worker = (options: Partial<Parameters<typeof createCallWorker>[0]> = {}) =>
  createCallWorker({ redis, db, consumer: "worker-1", ...options });

const record = (extra: Partial<CallRecord> = {}): CallRecord => ({
  at: "2026-01-02T03:04:05.000Z",
  client: "tester",
  model: "fake-model",
  stream: false,
  status: 200,
  completed: true,
  cache: "miss",
  promptTokens: 10,
  completionTokens: 4,
  costNanoUsd: 26_000,
  latencyMs: 12,
  provider: "default",
  upstreamModel: "fake-model",
  failedProviders: [],
  ...extra,
});

const append = (...records: CallRecord[]) =>
  Promise.all(records.map((r) => createCallLog(redis).append(r)));
const rows = async () => (await db.query("SELECT * FROM calls ORDER BY id")).rows;
const pendingCount = async () => ((await redis.xpending("calls", "db-writer")) as [number])[0];

describe("게이트웨이가 남기는 기록", () => {
  /** 기록이 count개 모일 때까지 기다렸다가 읽는다. */
  async function recorded(count: number): Promise<CallRecord[]> {
    await vi.waitFor(async () => expect(await redis.xlen("calls")).toBe(count));
    const entries = await redis.xrange("calls", "-", "+");
    return entries.map(([, fields]) => JSON.parse(fields[1]!));
  }

  it.each([false, true])("사용량, 비용, 캐시 결과를 남긴다 (stream: %s)", async (stream) => {
    gateway = await startGateway(
      { modelPrices: { "fake-model": { input: 1, output: 4 } } },
      {},
      prefix,
    );
    await (await gateway.chat(question({ stream }))).text();
    await recorded(1);
    await (await gateway.chat(question({ stream }))).text();

    const [miss, hit] = await recorded(2);
    expect(miss).toMatchObject({
      client: "tester",
      model: "fake-model",
      stream,
      status: 200,
      completed: true,
      cache: "miss",
      promptTokens: 10,
      completionTokens: 4,
      costNanoUsd: 26_000,
    });
    expect(hit).toMatchObject({ cache: "hit", costNanoUsd: 0 });
    // 질문 내용은 남기지 않는다.
    expect(JSON.stringify([miss, hit])).not.toContain("안녕");
  });

  it("비용 한도로 거절한 요청과 호출자가 끊은 요청도 남긴다", async () => {
    gateway = await startGateway(
      { modelPrices: { "*": { input: 0, output: 1 } }, dailyBudgetNanoUsd: 10_000 },
      {},
      prefix,
    );
    await gateway.chat(question({ max_tokens: 11 }));
    expect((await recorded(1))[0]).toMatchObject({ status: 429, completed: true, costNanoUsd: 0 });

    const client = new AbortController();
    const pending = gateway.chat(question({ model: "fake-hang", max_tokens: 10 }), {
      signal: client.signal,
    });
    await vi.waitFor(() => expect(gateway!.fakeAi.requests).toHaveLength(1));
    client.abort();
    await expect(pending).rejects.toThrow();
    expect((await recorded(2))[1]).toMatchObject({
      status: null,
      completed: false,
      promptTokens: null,
      costNanoUsd: 10_000,
    });
  });

  it("스트리밍 도중 멈춘 요청은 끝나지 않은 것으로, 예상 비용과 함께 남긴다", async () => {
    gateway = await startGateway(
      { modelPrices: { "*": { input: 0, output: 1 } }, upstreamTimeoutMs: 200 },
      {},
      prefix,
    );
    const body = question({ model: "fake-stall", stream: true, max_tokens: 10 });
    await expect((await gateway.chat(body)).text()).rejects.toThrow();
    expect((await recorded(1))[0]).toMatchObject({
      status: 200,
      completed: false,
      promptTokens: null,
      costNanoUsd: 10_000,
    });
  });
});

describe("DB 저장 워커", () => {
  it("기록을 DB에 저장하고 ACK한다", async () => {
    await append(record());
    const w = worker();
    await w.prepare();
    expect(await w.runOnce(10)).toBe(1);

    const [row] = await rows();
    expect(row).toMatchObject({
      at: new Date("2026-01-02T03:04:05.000Z"),
      client: "tester",
      model: "fake-model",
      status: 200,
      cache: "miss",
      prompt_tokens: "10",
      cost_usd: "0.000026",
      latency_ms: 12,
    });
    expect(await pendingCount()).toBe(0);
  });

  it("열을 추가하기 전에 만든 테이블과 기록도 이어서 쓴다", async () => {
    await worker().prepare();
    await db.query(
      "ALTER TABLE calls DROP COLUMN provider, DROP COLUMN upstream_model, DROP COLUMN failed_providers",
    );
    const { provider, upstreamModel, failedProviders, ...old } = record();
    await redis.xadd("calls", "*", "data", JSON.stringify(old));
    await append(record({ provider: "backup", failedProviders: ["default"] }));

    const w = worker();
    await w.prepare();
    await w.runOnce(10);
    expect(await rows()).toMatchObject([
      { provider: null, upstream_model: null, failed_providers: null },
      { provider: "backup", upstream_model: "fake-model", failed_providers: ["default"] },
    ]);
  });

  it("워커 여러 대가 나눠 저장해도 빠지거나 겹치지 않는다", async () => {
    await append(...Array.from({ length: 450 }, (_, i) => record({ latencyMs: i })));
    const connections = [1, 2, 3].map(() => createRedis(REDIS_URL, prefix));
    try {
      const workers = connections.map((redis, i) => worker({ redis, consumer: `worker-${i}` }));
      await Promise.all(workers.map((w) => w.prepare()));
      await Promise.all(
        workers.map(async (w) => {
          while ((await w.runOnce(10)) > 0);
        }),
      );
    } finally {
      connections.forEach((connection) => connection.disconnect());
    }
    const saved = (await rows()).map((row) => row.latency_ms).sort((a, b) => a - b);
    expect(saved).toEqual(Array.from({ length: 450 }, (_, i) => i));
    expect(await pendingCount()).toBe(0);
  });

  it("DB가 죽어 있던 동안의 기록은 다른 워커가 넘겨받아 저장한다", async () => {
    await append(record(), record());
    await worker().prepare();
    const down = new Pool({ connectionString: "postgres://x:x@127.0.0.1:1/x" });
    await expect(worker({ db: down }).runOnce(10)).rejects.toThrow();
    await down.end();
    expect(await pendingCount()).toBe(2);

    // 아직 처리 중일 수 있는 기록은 가져가지 않는다.
    expect(await worker({ consumer: "worker-2" }).runOnce(10)).toBe(0);
    await worker({ consumer: "worker-2", reclaimAfterMs: 0 }).runOnce(10);
    expect(await rows()).toHaveLength(2);
    expect(await pendingCount()).toBe(0);
  });

  it("저장한 뒤 ACK하지 못해 다시 온 기록은 한 줄만 남긴다", async () => {
    await append(record());
    const w = worker();
    await w.prepare();
    await w.runOnce(10);
    await redis.xgroup("SETID", "calls", "db-writer", "0");
    expect(await w.runOnce(10)).toBe(1);
    expect(await rows()).toHaveLength(1);
  });

  it("저장할 수 없는 기록은 따로 옮기고 나머지는 저장한다", async () => {
    await append(record(), record({ model: "bad\u0000name" }));
    await redis.xadd("calls", "*", "data", "not json");
    await append(record());
    const w = worker();
    await w.prepare();
    await w.runOnce(10);
    expect(await rows()).toHaveLength(2);
    expect(await redis.xlen(DEAD_STREAM)).toBe(2);
    expect(await pendingCount()).toBe(0);
  });

  it("Redis가 비워져 그룹이 사라져도 다시 만들어 계속한다", async () => {
    const stop = new AbortController();
    const errors: unknown[] = [];
    // 새 기록을 기다리는 동안 연결을 차지하므로, 기록을 넣는 쪽과 연결을 나눈다.
    const waiting = createRedis(REDIS_URL, prefix, { commandTimeout: 5_000 });
    const running = worker({ redis: waiting, onError: (error) => errors.push(error) }).run(
      stop.signal,
    );
    try {
      await append(record());
      await vi.waitFor(async () => expect(await rows()).toHaveLength(1), 5_000);
      await redis.del("calls");
      await append(record());
      await vi.waitFor(async () => expect(await rows()).toHaveLength(2), 10_000);
      expect(errors.length).toBeGreaterThan(0);
    } finally {
      stop.abort();
      await running;
      waiting.disconnect();
    }
  }, 20_000);
});
