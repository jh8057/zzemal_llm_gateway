import { GatewayError } from "./errors.js";
import { limitIdleTime } from "./idle-timeout.js";
import type { Provider } from "./providers.js";

export interface UpstreamOptions extends Provider {
  /** 응답 헤더(비스트리밍이면 본문까지)를 기다리는 최대 시간. 스트리밍에서는 다음 조각을 기다리는 시간도 된다. */
  timeoutMs: number;
}

export interface UpstreamResult {
  status: number;
  contentType: string;
  retryAfter: string | null;
  body: string | ReadableStream<Uint8Array>;
}

export const upstreamUnavailable = () =>
  new GatewayError(
    502,
    "upstream_error",
    "upstream_unavailable",
    "Could not get a response from the AI provider",
  );

/**
 * 채팅 요청을 AI 서버로 넘긴다. SSE 응답은 스트림 그대로, 나머지는 문자열로 돌려준다.
 * clientSignal이 끊기면 AI 서버 호출도 함께 취소해 불필요한 토큰 비용을 막는다.
 */
export async function callChatCompletions(
  options: UpstreamOptions,
  payload: unknown,
  clientSignal: AbortSignal,
): Promise<UpstreamResult> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), options.timeoutMs);

  try {
    const response = await fetch(`${options.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${options.apiKey}`,
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.any([clientSignal, timeout.signal]),
    });

    // 게이트웨이의 AI 키가 거절된 것이므로 호출자에게 "네 키가 틀렸다"로 보이면 안 된다.
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw new GatewayError(
        502,
        "upstream_error",
        "upstream_auth_failed",
        "The AI provider rejected the gateway's credentials",
      );
    }

    const contentType = response.headers.get("content-type") ?? "application/json";
    const isStream = contentType.startsWith("text/event-stream") && response.body !== null;
    return {
      status: response.status,
      contentType,
      retryAfter: response.headers.get("retry-after"),
      body: isStream
        ? limitIdleTime(response.body!, options.timeoutMs, (error) => timeout.abort(error))
        : await response.text(),
    };
  } catch (error) {
    if (error instanceof GatewayError) throw error;
    if (timeout.signal.aborted) {
      throw new GatewayError(
        504,
        "upstream_error",
        "upstream_timeout",
        "The AI provider did not respond in time",
      );
    }
    throw upstreamUnavailable();
  } finally {
    clearTimeout(timer);
  }
}
