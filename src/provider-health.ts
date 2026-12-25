// 우연한 연결 실패 한 번으로 건너뛰지 않도록 연달아 실패할 때만 멈춘다.
const FAILURE_THRESHOLD = 3;

interface Health {
  /** 연달아 응답이 없었던 횟수. */
  failures: number;
  /** 이 시각(performance.now 기준)까지 부르지 않는다. */
  skipUntil: number;
}

/**
 * 응답이 없는 제공자를 기억해 cooldownMs 동안 건너뛰게 하는 회로 차단기.
 * 시간이 지나면 요청 하나만 보내 보고, 답이 오면 다시 모두 보낸다. 0이면 건너뛰지 않는다.
 */
export function createProviderHealth(cooldownMs: number, now = () => performance.now()) {
  const states = new Map<string, Health>();

  return {
    /** 지금 불러도 되는지. 쉬는 시간이 끝난 뒤에는 처음 물어본 요청에만 true를 준다. */
    tryAcquire(provider: string): boolean {
      const state = states.get(provider);
      if (!state || state.failures < FAILURE_THRESHOLD) return true;
      if (now() < state.skipUntil) return false;
      // 확인하러 간 요청이 결과 없이 끝나도(호출자가 끊음) 다음 쉬는 시간 뒤에 다시 확인한다.
      state.skipUntil = now() + cooldownMs;
      return true;
    },

    /** 상태 코드와 상관없이 응답이 왔다. */
    recordResponse(provider: string) {
      states.delete(provider);
    },

    /** 연결하지 못했거나 시간이 넘었다. */
    recordNoResponse(provider: string) {
      if (cooldownMs === 0) return;
      const failures = (states.get(provider)?.failures ?? 0) + 1;
      states.set(provider, { failures, skipUntil: now() + cooldownMs });
    },
  };
}
