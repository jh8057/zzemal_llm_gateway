/** 100만 토큰당 달러. */
export interface ModelPrice {
  input: number;
  output: number;
}

/** 모델 이름별 가격. "*"는 이름이 없는 모델에 쓰는 기본 가격이다. */
export type ModelPrices = Record<string, ModelPrice>;

export interface Usage {
  promptTokens: number;
  /** 출력 가격으로 청구되는 토큰. 답을 만들기 전에 생각한 토큰도 들어 있다. */
  completionTokens: number;
}

/**
 * 비용은 10억분의 1달러(나노달러) 정수로 계산한다.
 * 소수로 더하면 작은 금액이 쌓이면서 오차가 생긴다.
 */
export const NANO_PER_USD = 1_000_000_000;

// max_tokens가 없는 요청의 답 길이를 미리 가정하는 값.
const DEFAULT_OUTPUT_TOKENS = 1_024;
// 이미지나 음성 하나의 토큰 수를 미리 가정하는 값. base64 길이는 토큰 수와 관계가 없다.
const MEDIA_TOKENS = 1_000;
// 한글은 보통 한 글자(3바이트)가 1토큰 안팎이다. 영어는 실제보다 넉넉하게 잡힌다.
const BYTES_PER_TOKEN = 3;

export function findPrice(prices: ModelPrices, model: string): ModelPrice | undefined {
  return Object.hasOwn(prices, model) ? prices[model] : prices["*"];
}

export function costNanoUsd(price: ModelPrice, usage: Usage): number {
  const usdPerMillion = usage.promptTokens * price.input + usage.completionTokens * price.output;
  return Math.min(Math.ceil(usdPerMillion * 1_000), Number.MAX_SAFE_INTEGER);
}

/** 답을 받기 전에 비용을 예약하려고 토큰 수를 어림한다. 답이 오면 실제 값으로 바꾼다. */
export function estimateUsage(payload: object): Usage {
  let mediaCount = 0;
  const text = JSON.stringify(payload, (key, value) => {
    if (typeof value !== "string" || !(value.startsWith("data:") || key === "data")) return value;
    mediaCount += 1;
    return "";
  });
  const { max_completion_tokens, max_tokens, n } = payload as Record<string, unknown>;
  const outputTokens = count(max_completion_tokens) ?? count(max_tokens) ?? DEFAULT_OUTPUT_TOKENS;
  return {
    promptTokens: Math.ceil(Buffer.byteLength(text) / BYTES_PER_TOKEN) + mediaCount * MEDIA_TOKENS,
    completionTokens: outputTokens * Math.max(1, count(n) ?? 1),
  };
}

/**
 * AI 서버 응답에서 토큰 사용량을 읽는다. 없거나 형식이 다르면 undefined.
 * OpenAI는 생각한 토큰을 completion_tokens에 넣지만 Gemini는 total_tokens에만 넣는다.
 * 그래서 전체에서 입력을 뺀 값이 더 크면 그 값을 출력으로 센다.
 */
export function readUsage(response: unknown): Usage | undefined {
  const usage = (response as { usage?: Record<string, unknown> | null } | null)?.usage;
  const promptTokens = count(usage?.prompt_tokens);
  const completionTokens = count(usage?.completion_tokens);
  if (promptTokens === undefined || completionTokens === undefined) return undefined;
  const totalTokens = count(usage?.total_tokens) ?? 0;
  return {
    promptTokens,
    completionTokens: Math.max(completionTokens, totalTokens - promptTokens),
  };
}

const count = (value: unknown): number | undefined =>
  Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined;
