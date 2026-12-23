export type CacheOutcome = "hit" | "miss" | "bypass";

/** 이 프로세스가 시작된 뒤의 캐시 결과를 세어 Prometheus 텍스트 형식으로 보여준다. */
export function createCacheMetrics() {
  const counts: Record<CacheOutcome, number> = { hit: 0, miss: 0, bypass: 0 };

  return {
    record(outcome: CacheOutcome) {
      counts[outcome] += 1;
    },
    render(): string {
      const lookups = counts.hit + counts.miss;
      return [
        "# HELP gateway_cache_requests_total Chat requests by cache outcome.",
        "# TYPE gateway_cache_requests_total counter",
        ...Object.entries(counts).map(
          ([outcome, count]) => `gateway_cache_requests_total{result="${outcome}"} ${count}`,
        ),
        "# HELP gateway_cache_hit_ratio Hits / (hits + misses) since this process started.",
        "# TYPE gateway_cache_hit_ratio gauge",
        `gateway_cache_hit_ratio ${lookups === 0 ? 0 : counts.hit / lookups}`,
        "",
      ].join("\n");
    },
  };
}
