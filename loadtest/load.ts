import { Agent, request } from "node:http";

export interface LoadOptions {
  /** /v1까지 포함한 주소. 게이트웨이나 AI 서버 어느 쪽이든 된다. */
  baseUrl: string;
  apiKey: string;
  /** 동시에 열어 두는 연결 수. 연결마다 답을 받으면 바로 다음 요청을 보낸다. */
  connections: number;
  durationMs: number;
  /** 요청마다 불러 본문을 만든다. */
  body: () => object;
}

export interface LoadResult {
  requests: number;
  requestsPerSecond: number;
  /** 요청을 보낸 뒤 답의 마지막 바이트까지(ms). */
  latency: Summary;
  /** 요청을 보낸 뒤 답의 첫 바이트까지(ms). */
  firstByte: Summary;
  /** x-cache 헤더별 횟수. 게이트웨이를 거치지 않으면 비어 있다. */
  cache: Record<string, number>;
  /** 200이 아니거나 도중에 끊긴 요청. 지연 시간에는 넣지 않는다. */
  failures: number;
}

export interface Summary {
  p50: number;
  p95: number;
  p99: number;
}

/** 정해진 시간 동안 부하를 건다. 시간이 끝나면 새 요청은 보내지 않고, 보낸 요청은 끝까지 받는다. */
export async function runLoad(options: LoadOptions): Promise<LoadResult> {
  const agent = new Agent({ keepAlive: true, maxSockets: options.connections });
  const latencies: number[] = [];
  const firstBytes: number[] = [];
  const cache: Record<string, number> = {};
  let failures = 0;

  const startedAt = performance.now();
  const deadline = startedAt + options.durationMs;
  await Promise.all(
    Array.from({ length: options.connections }, async () => {
      while (performance.now() < deadline) {
        try {
          const answer = await send(agent, options);
          if (answer.status !== 200) {
            failures += 1;
            continue;
          }
          latencies.push(answer.latencyMs);
          firstBytes.push(answer.firstByteMs);
          if (answer.cache) cache[answer.cache] = (cache[answer.cache] ?? 0) + 1;
        } catch {
          failures += 1;
        }
      }
    }),
  );
  const elapsedMs = performance.now() - startedAt;
  agent.destroy();

  return {
    requests: latencies.length,
    requestsPerSecond: latencies.length / (elapsedMs / 1000),
    latency: summarize(latencies),
    firstByte: summarize(firstBytes),
    cache,
    failures,
  };
}

/** fetch보다 가벼운 node:http를 써서, 재려는 서버보다 부하를 거는 쪽이 먼저 막히지 않게 한다. */
function send(agent: Agent, { baseUrl, apiKey, body }: LoadOptions) {
  return new Promise<{ status: number; cache?: string; latencyMs: number; firstByteMs: number }>(
    (resolve, reject) => {
      const payload = JSON.stringify(body());
      const startedAt = performance.now();
      const req = request(
        `${baseUrl}/chat/completions`,
        {
          method: "POST",
          agent,
          headers: {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(payload),
            authorization: `Bearer ${apiKey}`,
          },
        },
        (res) => {
          let firstByteMs = 0;
          res.on("data", () => (firstByteMs ||= performance.now() - startedAt));
          res.once("error", reject);
          res.once("end", () =>
            resolve({
              status: res.statusCode ?? 0,
              cache: res.headers["x-cache"] as string | undefined,
              latencyMs: performance.now() - startedAt,
              firstByteMs,
            }),
          );
        },
      );
      req.once("error", reject);
      req.end(payload);
    },
  );
}

export function summarize(values: number[]): Summary {
  const sorted = values.toSorted((a, b) => a - b);
  // 순위 방식: p95는 전체의 95% 이상이 이 값 이하인 가장 작은 측정값이다.
  const percentile = (p: number) => sorted[Math.ceil((p / 100) * sorted.length) - 1] ?? NaN;
  return { p50: percentile(50), p95: percentile(95), p99: percentile(99) };
}
