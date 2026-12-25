import { NANO_PER_USD } from "./pricing.js";

export type CacheOutcome = "hit" | "miss" | "bypass";

/** 지연 시간 구간의 위쪽 경계(초). 캐시 응답(수 ms)부터 긴 답(1분)까지 나눠 본다. */
const LATENCY_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];

/**
 * 이 프로세스가 시작된 뒤의 채팅 요청을 세어 Prometheus 텍스트 형식으로 보여준다.
 * 모델 이름은 호출자가 마음대로 적을 수 있어서, 시계열이 끝없이 늘지 않도록 라벨로 쓰지 않는다.
 */
export function createMetrics() {
  const cache: Record<CacheOutcome, number> = { hit: 0, miss: 0, bypass: 0 };
  const statuses = new Map<string, number>();
  const latency = {
    hit: createHistogram(),
    miss: createHistogram(),
    bypass: createHistogram(),
  } satisfies Record<CacheOutcome, unknown>;
  const tokens = { prompt: 0, completion: 0 };
  let costNanoUsd = 0;

  return {
    recordCache(outcome: CacheOutcome) {
      cache[outcome] += 1;
    },

    /** 응답을 시작하기 전에 호출자가 끊었으면 status는 null이다. */
    recordRequest(status: number | null) {
      const label = status === null ? "canceled" : String(status);
      statuses.set(label, (statuses.get(label) ?? 0) + 1);
    },

    recordLatency(outcome: CacheOutcome, ms: number) {
      latency[outcome].observe(ms / 1000);
    },

    recordUsage(promptTokens: number, completionTokens: number, cost: number) {
      tokens.prompt += promptTokens;
      tokens.completion += completionTokens;
      costNanoUsd += cost;
    },

    render(): string {
      const lookups = cache.hit + cache.miss;
      return [
        ...header("gateway_requests_total", "counter", "Chat requests by response status code."),
        ...[...statuses]
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([status, count]) => `gateway_requests_total{status="${status}"} ${count}`),
        ...header(
          "gateway_request_duration_seconds",
          "histogram",
          "Time to the last byte of successful chat responses, by cache outcome.",
        ),
        ...Object.entries(latency).flatMap(([outcome, histogram]) =>
          histogram.render("gateway_request_duration_seconds", `cache="${outcome}"`),
        ),
        ...header("gateway_tokens_total", "counter", "Tokens reported by AI providers."),
        ...Object.entries(tokens).map(
          ([type, count]) => `gateway_tokens_total{type="${type}"} ${count}`,
        ),
        ...header("gateway_cost_usd_total", "counter", "Cost of chat requests in US dollars."),
        `gateway_cost_usd_total ${costNanoUsd / NANO_PER_USD}`,
        ...header("gateway_cache_requests_total", "counter", "Chat requests by cache outcome."),
        ...Object.entries(cache).map(
          ([outcome, count]) => `gateway_cache_requests_total{result="${outcome}"} ${count}`,
        ),
        ...header(
          "gateway_cache_hit_ratio",
          "gauge",
          "Hits / (hits + misses) since this process started.",
        ),
        `gateway_cache_hit_ratio ${lookups === 0 ? 0 : cache.hit / lookups}`,
        "",
      ].join("\n");
    },
  };
}

const header = (name: string, type: string, help: string) => [
  `# HELP ${name} ${help}`,
  `# TYPE ${name} ${type}`,
];

function createHistogram() {
  const counts = LATENCY_BUCKETS.map(() => 0);
  let count = 0;
  let sum = 0;
  return {
    observe(value: number) {
      count += 1;
      sum += value;
      const bucket = LATENCY_BUCKETS.findIndex((bound) => value <= bound);
      if (bucket >= 0) counts[bucket]! += 1;
    },
    render(name: string, label: string): string[] {
      let cumulative = 0;
      return [
        ...LATENCY_BUCKETS.map((bound, i) => {
          cumulative += counts[i]!;
          return `${name}_bucket{${label},le="${bound}"} ${cumulative}`;
        }),
        `${name}_bucket{${label},le="+Inf"} ${count}`,
        `${name}_sum{${label}} ${sum}`,
        `${name}_count{${label}} ${count}`,
      ];
    },
  };
}
