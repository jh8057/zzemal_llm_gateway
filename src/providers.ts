import { findPrice, type ModelPrice, type ModelPrices } from "./pricing.js";

/** OpenAI 호환 AI 서버 하나. */
export interface Provider {
  /** /v1까지 포함한 주소. */
  baseUrl: string;
  apiKey: string;
}

/** UPSTREAM_*로 정한 제공자. 경로를 정하지 않은 모델은 모두 여기로 간다. */
export const DEFAULT_PROVIDER = "default";

export interface RouteTarget {
  provider: string;
  /** 제공자에게 보낼 모델 이름. 없으면 요청에 적힌 이름을 그대로 쓴다. */
  model?: string;
}

/** 모델 이름별로 부를 곳. 앞에서부터 시도한다. "*"는 이름이 없는 모델의 경로다. */
export type ModelRoutes = Record<string, RouteTarget[]>;

export type Target = Required<RouteTarget>;

/** 요청한 모델을 부를 곳을 시도할 순서대로 돌려준다. 항상 하나 이상이다. */
export function resolveTargets(routes: ModelRoutes, model: string): [Target, ...Target[]] {
  const route = Object.hasOwn(routes, model) ? routes[model] : routes["*"];
  const [first, ...rest] = (route ?? []).map((target) => ({ model, ...target }));
  return [first ?? { provider: DEFAULT_PROVIDER, model }, ...rest];
}

/** 같은 모델도 제공자마다 가격이 다를 수 있어서 "제공자/모델"로 적은 가격을 먼저 찾는다. */
export function findTargetPrice(prices: ModelPrices, target: Target): ModelPrice | undefined {
  const own = `${target.provider}/${target.model}`;
  return Object.hasOwn(prices, own) ? prices[own] : findPrice(prices, target.model);
}

/** 설정에 이름이 적힌 모델. 특정 제공자의 가격만 적은 항목은 부를 수 있는 이름이 아니라서 뺀다. */
export function listModels(
  providers: Record<string, Provider>,
  routes: ModelRoutes,
  prices: ModelPrices,
): string[] {
  const priced = Object.keys(prices).filter((name) => {
    const slash = name.indexOf("/");
    return slash < 0 || !Object.hasOwn(providers, name.slice(0, slash));
  });
  return [...new Set([...Object.keys(routes), ...priced])].filter((name) => name !== "*").sort();
}
