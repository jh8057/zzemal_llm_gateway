import { readUsage, type Usage } from "./pricing.js";

/** 스트리밍 답의 토큰 사용량은 이 옵션을 켜야 온다. */
export function requestStreamUsage<T extends object>(payload: T): T {
  const { stream, stream_options: options } = payload as Record<string, unknown>;
  // 형식이 틀린 값은 AI 서버가 거절하도록 그대로 둔다.
  if (stream !== true || (options != null && typeof options !== "object")) return payload;
  return { ...payload, stream_options: { ...options, include_usage: true } };
}

/** 호출자가 직접 사용량을 달라고 했는지. */
export const wantsStreamUsage = (payload: object): boolean =>
  (payload as { stream_options?: { include_usage?: unknown } | null }).stream_options
    ?.include_usage === true;

/**
 * SSE 이벤트를 도착하는 대로 흘려보내면서 사용량을 읽는다.
 * onEnd는 호출자가 [DONE]을 받기 전에 끝난다. 도중에 끊긴 스트림에서는 부르지 않는다.
 */
export function readStreamUsage(
  source: ReadableStream<Uint8Array>,
  options: {
    /** 호출자가 요청하지 않은 사용량 전용 조각을 뺀다. 빈 choices를 예상하지 못하는 코드가 있다. */
    hideUsage: boolean;
    onEnd: (usage: Usage | undefined) => Promise<void>;
  },
): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  let usage: Usage | undefined;
  let ended = false;

  async function end() {
    if (ended) return;
    ended = true;
    await options.onEnd(usage);
  }

  /** 호출자에게 보낼 이벤트면 true. */
  async function inspect(event: string): Promise<boolean> {
    const data = /^data:(.*)$/m.exec(event)?.[1]?.trim();
    if (data === "[DONE]") await end();
    if (!data?.includes('"usage"')) return true;
    let chunk: any;
    try {
      chunk = JSON.parse(data);
    } catch {
      return true;
    }
    const found = readUsage(chunk);
    if (!found) return true;
    usage = found;
    return !(options.hideUsage && Array.isArray(chunk.choices) && chunk.choices.length === 0);
  }

  return source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      async transform(bytes, controller) {
        buffer += decoder.decode(bytes, { stream: true });
        const parts = buffer.split(/(\r?\n\r?\n)/);
        buffer = parts.pop()!;
        let output = "";
        for (let i = 0; i < parts.length; i += 2) {
          if (await inspect(parts[i]!)) output += parts[i]! + parts[i + 1]!;
        }
        if (output) controller.enqueue(encoder.encode(output));
      },
      async flush(controller) {
        buffer += decoder.decode();
        if (buffer && (await inspect(buffer))) controller.enqueue(encoder.encode(buffer));
        await end();
      },
    }),
  );
}
