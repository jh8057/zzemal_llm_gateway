import { fork, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { availableParallelism, cpus } from "node:os";
import { fileURLToPath } from "node:url";
import { Redis } from "ioredis";
import { runLoad, type LoadResult } from "./load.js";

/**
 * 가짜 AI 서버와 게이트웨이를 각각 다른 프로세스로 띄우고 지연 시간과 처리량을 잰다.
 * 요청 제한, 캐시, 비용 한도, 호출 기록을 모두 켠 상태다. 한도는 걸리지 않을 만큼 크게 잡는다.
 */
const DURATION_MS = Number(process.env.LOADTEST_SECONDS ?? 5) * 1000;
const WARMUP_MS = Math.min(2_000, DURATION_MS);
const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";
const FAKE_AI_PORT = 19_090;
const GATEWAY_PORT = 18_080;
const CLIENT_KEY = "example-loadtest-key";
const KEY_PREFIX = `loadtest:${randomUUID()}:`;

const DIRECT = `http://127.0.0.1:${FAKE_AI_PORT}/v1`;
const GATEWAY = `http://127.0.0.1:${GATEWAY_PORT}/v1`;

const ask = (content: string, stream = false) => ({
  model: "fake-model",
  messages: [{ role: "user", content }],
  ...(stream && { stream }),
});
const newQuestion = () => ask(randomUUID());
const newStream = () => ask(randomUUID(), true);
const sameQuestion = () => ask("항상 같은 질문");
// 자주 묻는 질문 100개가 전체의 절반이라고 가정한 요청.
const mixedQuestion = () =>
  Math.random() < 0.5 ? ask(`자주 묻는 질문 ${Math.floor(Math.random() * 100)}`) : newQuestion();

const children: ChildProcess[] = [];

async function start(file: string, env: Record<string, string>) {
  const child = fork(fileURLToPath(new URL(file, import.meta.url)), {
    env: { ...process.env, ...env },
    // 로그를 만드는 비용은 포함하되 화면에는 내보내지 않는다.
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  children.push(child);
  await Promise.race([
    once(child, "message"),
    once(child, "exit").then(() => {
      throw new Error(`${file} could not start`);
    }),
  ]);
}

async function stopAll() {
  await Promise.all(
    children.splice(0).map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill();
      await once(child, "exit");
    }),
  );
}

async function startServers(latencyMs: number, chunkDelayMs: number) {
  await start("./fake-ai.ts", {
    FAKE_AI_PORT: String(FAKE_AI_PORT),
    FAKE_AI_LATENCY_MS: String(latencyMs),
    FAKE_AI_CHUNK_DELAY_MS: String(chunkDelayMs),
  });
  await start("./gateway.ts", {
    NODE_ENV: "production",
    PORT: String(GATEWAY_PORT),
    REDIS_URL,
    LOADTEST_KEY_PREFIX: KEY_PREFIX,
    GATEWAY_API_KEYS: `loadtest:${CLIENT_KEY}`,
    UPSTREAM_BASE_URL: DIRECT,
    UPSTREAM_API_KEY: "example-upstream-key",
    RATE_LIMIT_PER_MINUTE: "1000000000",
    RATE_LIMIT_BURST: "1000000000",
    CACHE_TTL_SECONDS: "600",
    DAILY_BUDGET_USD: "1000000",
    MODEL_PRICES: "fake-model=1:4",
  });
}

const rows: string[] = [];

async function measure(name: string, baseUrl: string, connections: number, body: () => object) {
  const options = { baseUrl, apiKey: CLIENT_KEY, connections, body };
  const warmup = await runLoad({ ...options, durationMs: WARMUP_MS });
  const result = await runLoad({ ...options, durationMs: DURATION_MS });
  if (warmup.failures + result.failures > 0 || result.requests === 0) {
    throw new Error(`${name}: ${warmup.failures + result.failures} requests failed`);
  }
  const ms = (value: number) => value.toFixed(1);
  const { latency, firstByte } = result;
  rows.push(
    `| ${[
      name,
      connections,
      Math.round(result.requestsPerSecond).toLocaleString("en-US"),
      ms(firstByte.p50),
      ms(latency.p50),
      ms(latency.p95),
      ms(latency.p99),
      hitRatio(result),
    ].join(" | ")} |`,
  );
  console.error(rows.at(-1));
}

function hitRatio({ cache }: LoadResult) {
  const { HIT = 0, MISS = 0 } = cache;
  return HIT + MISS === 0 ? "-" : `${((HIT / (HIT + MISS)) * 100).toFixed(1)}%`;
}

async function deleteKeys() {
  const redis = new Redis(REDIS_URL);
  for await (const keys of redis.scanStream({ match: `${KEY_PREFIX}*`, count: 1_000 })) {
    if (keys.length > 0) await redis.unlink(...keys);
  }
  await redis.quit();
}

try {
  // AI가 답하는 데 200ms 걸릴 때 게이트웨이가 더하는 시간.
  await startServers(200, 50);
  await measure("AI 200ms, 직접 호출", DIRECT, 50, newQuestion);
  await measure("AI 200ms, 새 질문", GATEWAY, 50, newQuestion);
  await measure("AI 200ms, 같은 질문", GATEWAY, 50, sameQuestion);
  await measure("AI 200ms, 절반이 자주 묻는 질문", GATEWAY, 50, mixedQuestion);
  await measure("AI 200ms, 스트리밍 직접 호출", DIRECT, 50, newStream);
  await measure("AI 200ms, 스트리밍 새 질문", GATEWAY, 50, newStream);
  await stopAll();

  // AI가 바로 답할 때 게이트웨이 프로세스 하나가 버티는 처리량.
  await startServers(0, 0);
  await measure("AI 0ms, 직접 호출", DIRECT, 100, newQuestion);
  await measure("AI 0ms, 새 질문", GATEWAY, 100, newQuestion);
  await measure("AI 0ms, 같은 질문", GATEWAY, 100, sameQuestion);
} finally {
  await stopAll();
  await deleteKeys();
}

console.log(`Node ${process.version}, ${cpus()[0]?.model}, ${availableParallelism()} vCPU`);
console.log(`시나리오마다 ${DURATION_MS / 1000}초 (예열 ${WARMUP_MS / 1000}초 제외)\n`);
console.log("| 시나리오 | 동시 연결 | 초당 요청 | 첫 바이트 p50 | 전체 p50 | p95 | p99 | 적중률 |");
console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
console.log(rows.join("\n"));
