/**
 * 다음 조각이 timeoutMs 안에 오지 않으면 onTimeout을 부르고 스트림을 오류로 끝낸다.
 * 조각을 기다리는 동안만 재므로, 받는 쪽이 느린 것은 시간 초과로 보지 않는다.
 */
export function limitIdleTime(
  source: ReadableStream<Uint8Array>,
  timeoutMs: number,
  onTimeout: (error: Error) => void,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const timer = setTimeout(() => {
          const error = new Error(`The AI provider sent nothing for ${timeoutMs}ms while streaming`);
          controller.error(error);
          onTimeout(error);
        }, timeoutMs);
        try {
          const { done, value } = await reader.read();
          if (done) controller.close();
          else controller.enqueue(value);
        } finally {
          clearTimeout(timer);
        }
      },
      cancel: (reason) => reader.cancel(reason),
    },
    // 미리 읽어 두지 않는다. 받는 쪽이 원할 때만 읽어야 기다린 시간을 바르게 잰다.
    { highWaterMark: 0 },
  );
}
