/** OpenAI SDK가 그대로 해석할 수 있는 형태로 내려가는 오류. */
export class GatewayError extends Error {
  constructor(
    readonly statusCode: number,
    readonly type: string,
    readonly code: string,
    message: string,
    /** 응답에 함께 보낼 헤더. */
    readonly headers: Record<string, string | number> = {},
  ) {
    super(message);
  }

  toBody() {
    return {
      error: { message: this.message, type: this.type, param: null, code: this.code },
    };
  }
}

export const invalidRequest = (message: string, statusCode = 400) =>
  new GatewayError(statusCode, "invalid_request_error", "invalid_request", message);
