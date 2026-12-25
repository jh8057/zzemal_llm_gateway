import type { Redis } from "ioredis";
import type { CacheOutcome } from "./metrics.js";

export const CALL_STREAM = "calls";

// 워커가 오래 멈춰도 Redis 메모리가 끝없이 늘지 않게 한다. 넘치면 오래된 기록부터 사라진다.
const MAX_STREAM_LENGTH = 100_000;

/** 채팅 요청 하나의 기록. 질문과 답의 내용은 개인정보일 수 있어서 남기지 않는다. */
export interface CallRecord {
  /** 요청이 끝난 시각(ISO 8601). */
  at: string;
  client: string;
  model: string;
  stream: boolean;
  /** 응답을 시작하기 전에 호출자가 끊었으면 null. */
  status: number | null;
  /** 호출자가 응답을 끝까지 받았는지. */
  completed: boolean;
  cache: CacheOutcome;
  /** AI 서버가 사용량을 알려주지 않았으면 null. 이때 비용은 예상 값이다. */
  promptTokens: number | null;
  completionTokens: number | null;
  /** 이번 요청으로 새로 든 비용. 모델의 가격을 모르면 null. */
  costNanoUsd: number | null;
  latencyMs: number;
  /** 답한(모두 실패했으면 마지막으로 부른) 제공자와 그곳에 보낸 모델 이름. 부르지 않았으면 null. */
  provider: string | null;
  upstreamModel: string | null;
  /** 실패해서 다음 곳으로 넘긴 제공자. 시도한 순서다. */
  failedProviders: string[];
}

export function createCallLog(redis: Redis) {
  return {
    async append(record: CallRecord): Promise<void> {
      await redis.xadd(
        CALL_STREAM,
        "MAXLEN",
        "~",
        MAX_STREAM_LENGTH,
        "*",
        "data",
        JSON.stringify(record),
      );
    },
  };
}
