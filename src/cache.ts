import { createHash } from "node:crypto";
import type { Redis } from "ioredis";

export interface CachedResponse {
  contentType: string;
  body: string;
}

// 이보다 큰 응답은 Redis 메모리를 아끼려고 저장하지 않는다.
const MAX_BODY_BYTES = 1024 * 1024;

export function createResponseCache(redis: Redis, ttlSeconds: number) {
  return {
    async get(key: string): Promise<CachedResponse | null> {
      const raw = await redis.get(key);
      return raw === null ? null : (JSON.parse(raw) as CachedResponse);
    },

    /** 온전한 정상 응답만 저장한다. */
    async set(key: string, response: CachedResponse): Promise<void> {
      if (Buffer.byteLength(response.body) > MAX_BODY_BYTES || !isComplete(response)) return;
      await redis.set(key, JSON.stringify(response), "EX", ttlSeconds);
    },
  };
}

/**
 * 요청 본문 전체로 키를 만든다. 답에 영향을 주는 옵션이 하나라도 다르면 다른 질문이고,
 * 필드 순서만 다르면 같은 질문이다. AI 서버를 바꾸면 이전 서버의 답은 쓰지 않는다.
 */
export function cacheKey(upstreamBaseUrl: string, payload: unknown): string {
  const canonical = JSON.stringify([upstreamBaseUrl, payload], (_, value) =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)))
      : value,
  );
  return `cache:${createHash("sha256").update(canonical).digest("hex")}`;
}

/** 스트림을 그대로 흘려보내면서 사본을 모아, 끝까지 도착했을 때만 onComplete에 넘긴다. */
export function recordStream(
  source: ReadableStream<Uint8Array>,
  onComplete: (body: string) => Promise<void>,
): ReadableStream<Uint8Array> {
  let chunks: Uint8Array[] = [];
  let size = 0;
  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk);
        size += chunk.byteLength;
        if (size <= MAX_BODY_BYTES) chunks.push(chunk);
        else chunks = [];
      },
      // 도중에 끊기거나 취소되면 호출되지 않는다.
      async flush() {
        if (size <= MAX_BODY_BYTES) await onComplete(Buffer.concat(chunks).toString("utf8"));
      },
    }),
  );
}

/** 상태 코드가 200이어도 본문에 오류를 담거나 [DONE] 없이 끝나는 응답을 걸러낸다. */
function isComplete({ contentType, body }: CachedResponse): boolean {
  try {
    if (!contentType.startsWith("text/event-stream")) return isAnswer(JSON.parse(body));
    const events = body
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim());
    return events.pop() === "[DONE]" && events.every((event) => isAnswer(JSON.parse(event)));
  } catch {
    return false;
  }
}

const isAnswer = (value: any) => Array.isArray(value?.choices) && !value.error;
