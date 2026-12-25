import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createCallLog, type CallRecord } from "../src/call-log.js";
import { createCallWorker } from "../src/call-worker.js";
import { createRedis } from "../src/redis.js";
import { formatReport, readWeeklyReport } from "../src/weekly-report.js";

let schema: string;
let db: Pool;
let redis: ReturnType<typeof createRedis>;

beforeEach(async () => {
  schema = `test_${randomUUID().replaceAll("-", "")}`;
  db = new Pool({
    connectionString:
      process.env.DATABASE_URL ?? "postgres://gateway:example-password@127.0.0.1:5432/gateway",
    options: `-c search_path=${schema}`,
  });
  await db.query(`CREATE SCHEMA ${schema}`);
  redis = createRedis(process.env.REDIS_URL ?? "redis://127.0.0.1:6379", `test:${randomUUID()}:`);
});

afterEach(async () => {
  redis.disconnect();
  await db.query(`DROP SCHEMA ${schema} CASCADE`);
  await db.end();
});

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

/** 게이트웨이가 남기는 형식 그대로 넣고 워커로 옮긴다. */
async function save(...calls: Partial<CallRecord>[]) {
  for (const call of calls) {
    await createCallLog(redis).append({
      at: daysAgo(1),
      client: "tester",
      model: "small",
      stream: false,
      status: 200,
      completed: true,
      cache: "miss",
      promptTokens: 10,
      completionTokens: 4,
      costNanoUsd: 1_000_000,
      latencyMs: 100,
      provider: "default",
      upstreamModel: "small",
      failedProviders: [],
      ...call,
    });
  }
  const worker = createCallWorker({ redis, db, consumer: "worker" });
  await worker.prepare();
  await worker.runOnce(10);
}

it("지난 7일의 모델별 비용, 평균 지연 시간, 캐시 적중률을 비용이 큰 순서로 보여준다", async () => {
  await save(
    { latencyMs: 300 },
    { cache: "hit", costNanoUsd: 0, latencyMs: 100 },
    { cache: "bypass", latencyMs: 200 },
    { status: 500, costNanoUsd: 0, latencyMs: 9_000 },
    { model: "큰 모델", costNanoUsd: 1_500_000_000 },
    { model: "small", at: daysAgo(8), costNanoUsd: 9_000_000_000 },
    { model: "bad|\u001b[2J", costNanoUsd: null, status: 502 },
  );
  expect(formatReport(await readWeeklyReport(db))).toBe(
    [
      "| 모델      | 요청 | 비용(USD) | 평균 지연(ms) | 캐시 적중률 |",
      "| --------- | ---: | --------: | ------------: | ----------: |",
      "| 큰 모델   |    1 |    1.5000 |           100 |        0.0% |",
      "| small     |    4 |    0.0020 |           200 |       33.3% |",
      "| bad\\|?[2J |    1 |         - |             - |        0.0% |",
      "| 합계      |    6 |    1.5020 |           175 |       20.0% |",
      "",
      "가격을 모르는 요청 1개의 비용은 빠져 있습니다.",
    ].join("\n"),
  );
});

it("기록이 없으면 없다고 알린다", async () => {
  await save();
  expect(formatReport(await readWeeklyReport(db))).toContain("기록이 없습니다");
});
