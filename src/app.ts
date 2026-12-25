import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import Fastify, {
  type FastifyError,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from "fastify";
import type { Redis } from "ioredis";
import { createAuthenticator } from "./auth.js";
import { createDailyBudget, type Reservation } from "./budget.js";
import { createCallLog, type CallRecord } from "./call-log.js";
import { cacheKey, createResponseCache, recordStream, type CachedResponse } from "./cache.js";
import type { Config } from "./config.js";
import { GatewayError, invalidRequest } from "./errors.js";
import { createMetrics } from "./metrics.js";
import { costNanoUsd, estimateUsage, NANO_PER_USD, readUsage, type Usage } from "./pricing.js";
import { createProviderHealth } from "./provider-health.js";
import { findTargetPrice, listModels, resolveTargets, type Target } from "./providers.js";
import { createRateLimiter } from "./rate-limit.js";
import { readStreamUsage, requestStreamUsage, wantsStreamUsage } from "./stream-usage.js";
import { callChatCompletions, upstreamUnavailable, type UpstreamResult } from "./upstream.js";

declare module "fastify" {
  interface FastifyRequest {
    clientName: string;
  }
}

export interface AppDeps {
  config: Config;
  redis: Redis;
  logger?: FastifyServerOptions["logger"];
}

// 이미지를 base64로 넣는 요청도 받을 수 있는 크기.
const BODY_LIMIT_BYTES = 10 * 1024 * 1024;

type ChatCall = Omit<CallRecord, "at" | "status" | "completed" | "latencyMs">;

/** 예약한 비용을 실제 사용량의 비용으로 바꾼다. */
type Settle = (usage: Usage) => Promise<void>;

const NO_USAGE: Usage = { promptTokens: 0, completionTokens: 0 };

interface ChatRequest {
  model: string;
  messages: unknown[];
}

export function buildApp({ config, redis, logger = false }: AppDeps) {
  const app = Fastify({ logger, bodyLimit: BODY_LIMIT_BYTES });
  const authenticate = createAuthenticator(config.clientKeys);
  const takeToken = createRateLimiter(redis, config.rateLimit);
  const cache = createResponseCache(redis, config.cacheTtlSeconds);
  const budget = createDailyBudget(redis, config.dailyBudgetNanoUsd);
  const providerHealth = createProviderHealth(config.providerCooldownMs);
  const metrics = createMetrics();
  const callLog = createCallLog(redis);
  const recording = new Set<Promise<void>>();

  app.decorateRequest("clientName", "");

  /** 응답이 끝난 뒤에 부른다. 지표는 바로 세고, Redis에는 호출자를 기다리게 하지 않고 남긴다. */
  function recordCall(request: FastifyRequest, reply: FastifyReply, call: ChatCall) {
    const status = responseStatus(reply);
    const completed = reply.raw.writableFinished;
    const latencyMs = reply.elapsedTime;

    if (status === 200 && completed) metrics.recordLatency(call.cache, latencyMs);
    metrics.recordUsage(
      call.promptTokens ?? 0,
      call.completionTokens ?? 0,
      call.costNanoUsd ?? 0,
    );

    const saved = Promise.all([
      callLog.append({
        ...call,
        at: new Date().toISOString(),
        status,
        completed,
        latencyMs: Math.round(latencyMs),
      }),
      budget.count(call.client, call.cache === "hit"),
    ])
      .then(() => {})
      .catch((error) => request.log.warn({ err: error }, "could not record the call"))
      .finally(() => recording.delete(saved));
    recording.add(saved);
  }
  app.addHook("onClose", () => Promise.all(recording));

  async function limitRate(request: FastifyRequest, reply: FastifyReply) {
    let result;
    try {
      result = await takeToken(request.clientName);
    } catch (error) {
      // 제한 장치가 고장 났다고 AI 호출까지 모두 막지는 않는다.
      request.log.warn({ err: error }, "rate limiter unavailable, letting the request through");
      return;
    }
    reply.header("x-ratelimit-limit-requests", config.rateLimit.burst);
    reply.header("x-ratelimit-remaining-requests", result.remaining);
    if (result.allowed) return;
    reply.header("retry-after", Math.ceil(result.retryAfterMs / 1000));
    throw new GatewayError(
      429,
      "rate_limit_error",
      "rate_limit_exceeded",
      "Gateway rate limit exceeded for this API key",
    );
  }

  // 캐시는 없어도 답할 수 있으므로, Redis 오류는 기록만 하고 AI 서버로 넘어간다.
  async function readCache(request: FastifyRequest, key: string) {
    try {
      return await cache.get(key);
    } catch (error) {
      request.log.warn({ err: error }, "cache read failed");
      return null;
    }
  }

  async function writeCache(request: FastifyRequest, key: string, response: CachedResponse) {
    try {
      await cache.set(key, response);
    } catch (error) {
      request.log.warn({ err: error }, "cache write failed");
    }
  }

  /**
   * 예상 비용을 미리 잡아 두고, 실제 비용으로 바꾸는 함수를 돌려준다.
   * 그 함수를 부르지 않으면 예상 비용이 그대로 쓴 비용으로 남는다.
   */
  async function reserveBudget(
    request: FastifyRequest,
    model: string,
    estimate: number | null,
  ) {
    const unlimited = async (_actualCost: number) => {};
    if (estimate === null) {
      if (config.dailyBudgetNanoUsd === 0) return unlimited;
      throw invalidRequest(`No price is configured for model '${model}'`);
    }
    let reservation: Reservation;
    try {
      reservation = await budget.reserve(request.clientName, estimate);
    } catch (error) {
      // 요청 제한과 같은 기준: Redis 장애가 AI 호출 전체의 장애가 되지 않게 한다.
      request.log.warn({ err: error }, "budget unavailable, letting the request through");
      return unlimited;
    }
    if (!reservation.allowed) {
      throw new GatewayError(
        429,
        "insufficient_quota",
        "daily_budget_exceeded",
        "This request would exceed the daily budget of this API key",
        {
          "retry-after": reservation.retryAfterSeconds,
          // 자정까지 풀리지 않으므로 OpenAI SDK가 바로 다시 시도하지 않게 한다.
          "x-should-retry": "false",
        },
      );
    }

    const { day } = reservation;
    return async (actualCost: number) => {
      try {
        await budget.adjust(request.clientName, day, actualCost - estimate);
      } catch (error) {
        request.log.warn({ err: error }, "could not settle the cost, keeping the estimate");
      }
    };
  }

  /**
   * 정해 둔 순서대로 AI 서버를 부르고, 실패하면 다음 곳으로 넘긴다. 모두 실패하면 마지막 실패를 돌려준다.
   * 부를 때마다 그곳의 가격으로 비용을 따로 예약한다. 응답이 없던 곳은 뒤에 넘길 곳이 있으면 건너뛴다.
   */
  async function callProviders(
    request: FastifyRequest,
    payload: ChatRequest,
    targets: Target[],
    call: ChatCall,
    clientSignal: AbortSignal,
  ) {
    const estimatedUsage = estimateUsage(payload);
    /** 앞서 실패한 곳에서 들었을 수 있는 비용. */
    let earlierCost: number | null = 0;
    let last: { result: UpstreamResult; settle: Settle } | { error: unknown } | undefined;

    /** 다음 곳으로 옮긴다. 앞서 시도한 곳이 있으면 실패한 것으로 남긴다. */
    async function moveTo(target: Target) {
      if (last) {
        if ("result" in last && typeof last.result.body !== "string") {
          await last.result.body.cancel();
        }
        call.failedProviders.push(call.provider!);
      }
      call.provider = target.provider;
      call.upstreamModel = target.model;
      call.promptTokens = null;
      call.completionTokens = null;
      call.costNanoUsd = earlierCost;
    }

    for (const [i, target] of targets.entries()) {
      const isLast = i === targets.length - 1;
      if (!isLast && !providerHealth.tryAcquire(target.provider)) {
        request.log.warn({ provider: target.provider }, "skipping an unresponsive provider");
        await moveTo(target);
        last = { error: upstreamUnavailable() };
        continue;
      }

      const price = findTargetPrice(config.modelPrices, target);
      const estimate = price ? costNanoUsd(price, estimatedUsage) : null;
      let adjustBudget: (actualCost: number) => Promise<void>;
      try {
        adjustBudget = await reserveBudget(request, target.model, estimate);
      } catch (error) {
        if (!last) throw error;
        // 넘길 곳을 부를 예산이 없다. 호출자에게는 원래의 실패를 알린다.
        request.log.warn({ err: error, provider: target.provider }, "cannot afford the fallback");
        break;
      }

      await moveTo(target);
      const costBefore: number | null = earlierCost;
      call.costNanoUsd = addCost(costBefore, estimate);
      const settle: Settle = async (usage) => {
        call.promptTokens = usage.promptTokens;
        call.completionTokens = usage.completionTokens;
        if (!price) return;
        const cost = costNanoUsd(price, usage);
        call.costNanoUsd = addCost(costBefore, cost);
        await adjustBudget(cost);
      };

      const startedAt = performance.now();
      const log = {
        client: request.clientName,
        model: payload.model,
        provider: target.provider,
        upstreamModel: target.model,
      };
      try {
        const result = await callChatCompletions(
          { ...config.providers[target.provider]!, timeoutMs: config.upstreamTimeoutMs },
          requestStreamUsage({ ...payload, model: target.model }),
          clientSignal,
        );
        providerHealth.recordResponse(target.provider);
        request.log.info(
          {
            ...log,
            upstreamStatus: result.status,
            upstreamMs: Math.round(performance.now() - startedAt),
          },
          "upstream responded",
        );
        if (result.status !== 200) await settle(NO_USAGE);
        last = { result, settle };
        if (!isProviderFailure(result.status)) break;
      } catch (error) {
        request.log.warn({ ...log, err: error }, "upstream failed");
        last = { error };
        // 답을 만들던 중에 끊었거나 시간이 넘었으면 비용이 들었을 수 있으므로 예약을 남긴다.
        if (clientSignal.aborted) break;
        if (error instanceof GatewayError && error.code === "upstream_auth_failed") {
          providerHealth.recordResponse(target.provider);
        } else {
          providerHealth.recordNoResponse(target.provider);
        }
        if (error instanceof GatewayError && error.code === "upstream_timeout") {
          earlierCost = call.costNanoUsd;
        } else {
          await settle(NO_USAGE);
        }
      }
      if (clientSignal.aborted) break;
    }

    if (!last || "error" in last) throw last?.error;
    return last;
  }

  app.setNotFoundHandler((request, reply) => {
    const error = invalidRequest(`Unknown route: ${request.method} ${request.url}`, 404);
    return reply.code(404).send(error.toBody());
  });

  app.setErrorHandler((error: FastifyError | GatewayError, request, reply) => {
    if (error instanceof GatewayError) {
      return reply.code(error.statusCode).headers(error.headers).send(error.toBody());
    }
    // 잘못된 JSON, 본문 크기 초과처럼 Fastify가 만든 4xx 오류.
    if (error.statusCode && error.statusCode < 500) {
      return reply
        .code(error.statusCode)
        .send(invalidRequest(error.message, error.statusCode).toBody());
    }
    request.log.error(error);
    const internal = new GatewayError(500, "server_error", "internal_error", "Internal error");
    return reply.code(500).send(internal.toBody());
  });

  app.get("/healthz", async () => ({ status: "ok" }));

  app.get("/readyz", async (request, reply) => {
    try {
      await redis.ping();
      return { status: "ok" };
    } catch (error) {
      request.log.warn({ err: error }, "redis is not reachable");
      return reply.code(503).send({ status: "unavailable" });
    }
  });

  const authenticated = {
    onRequest: async (request: FastifyRequest) => {
      request.clientName = authenticate(request.headers.authorization);
    },
  };

  app.get("/metrics", authenticated, async (_, reply) =>
    reply.header("content-type", "text/plain; version=0.0.4").send(metrics.render()),
  );

  app.get("/v1/models", authenticated, async () => ({
    object: "list",
    data: listModels(config.providers, config.modelRoutes, config.modelPrices).map((id) => ({
      id,
      object: "model",
      created: 0, // OpenAI 형식에 꼭 있어야 하는 값이지만 게이트웨이는 알 수 없다.
      owned_by: resolveTargets(config.modelRoutes, id)[0].provider,
    })),
  }));

  app.get("/v1/usage", authenticated, async (request) => {
    let usage;
    try {
      usage = await budget.read(request.clientName);
    } catch (error) {
      request.log.warn({ err: error }, "could not read the usage");
      throw new GatewayError(
        503,
        "server_error",
        "usage_unavailable",
        "Usage is temporarily unavailable",
      );
    }
    const limit = config.dailyBudgetNanoUsd;
    return {
      object: "usage",
      client: request.clientName,
      starts_at: usage.startsAt.toISOString(),
      resets_at: usage.resetsAt.toISOString(),
      cost_usd: usage.spentNanoUsd / NANO_PER_USD,
      daily_budget_usd: limit === 0 ? null : limit / NANO_PER_USD,
      remaining_usd: limit === 0 ? null : Math.max(0, limit - usage.spentNanoUsd) / NANO_PER_USD,
      requests: usage.requests,
      cache_hits: usage.cacheHits,
    };
  });

  app.post(
    "/v1/chat/completions",
    {
      // 본문을 읽기 전에 키와 요청 제한부터 확인한다.
      onRequest: async (request, reply) => {
        // Fastify의 onResponse는 호출자가 도중에 끊으면 불리지 않아서 close를 쓴다.
        reply.raw.once("close", () => metrics.recordRequest(responseStatus(reply)));
        request.clientName = authenticate(request.headers.authorization);
        await limitRate(request, reply);
      },
    },
    async (request, reply) => {
      const payload = validateChatRequest(request.body);

      const targets = resolveTargets(config.modelRoutes, payload.model);
      const policy = cachePolicy(request.headers["cache-control"], config.cacheTtlSeconds);
      const key = cacheKey(config.providers[targets[0].provider]!.baseUrl, {
        ...payload,
        model: targets[0].model,
      });
      const cached = policy.read ? await readCache(request, key) : null;
      const outcome = cached ? "hit" : policy.read ? "miss" : "bypass";
      metrics.recordCache(outcome);
      reply.header("x-cache", outcome.toUpperCase());
      const call: ChatCall = {
        client: request.clientName,
        model: payload.model,
        stream: (payload as { stream?: unknown }).stream === true,
        cache: outcome,
        promptTokens: null,
        completionTokens: null,
        costNanoUsd: 0,
        provider: null,
        upstreamModel: null,
        failedProviders: [],
      };
      reply.raw.once("close", () => recordCall(request, reply, call));
      if (cached) {
        request.log.info({ client: request.clientName, model: payload.model }, "served from cache");
        return reply.header("content-type", cached.contentType).send(cached.body);
      }

      const client = new AbortController();
      reply.raw.once("close", () => {
        if (!reply.raw.writableFinished) client.abort();
      });

      const { result, settle } = await callProviders(
        request,
        payload,
        targets,
        call,
        client.signal,
      );

      reply.header("x-provider", call.provider);
      reply.code(result.status).header("content-type", result.contentType);
      if (result.retryAfter) reply.header("retry-after", result.retryAfter);
      const { contentType } = result;
      // 넘겨받은 곳의 답은 저장하지 않는다. 원래 제공자가 살아난 뒤에도 계속 나가기 때문이다.
      const store = policy.write && result.status === 200 && call.failedProviders.length === 0;
      if (typeof result.body === "string") {
        const usage = result.status === 200 ? parseUsage(result.body) : undefined;
        if (usage) await settle(usage);
        if (store) await writeCache(request, key, { contentType, body: result.body });
        return reply.send(result.body);
      }

      reply.header("cache-control", "no-cache");
      const answer = readStreamUsage(result.body, {
        hideUsage: !wantsStreamUsage(payload),
        onEnd: async (usage) => {
          if (usage) await settle(usage);
        },
      });
      const stream = store
        ? recordStream(answer, (body) => writeCache(request, key, { contentType, body }))
        : answer;
      return reply.send(Readable.fromWeb(stream as NodeReadableStream<Uint8Array>));
    },
  );

  return app;
}

/** 응답을 시작하기 전에 호출자가 끊었으면 null. */
const responseStatus = (reply: FastifyReply) =>
  reply.raw.headersSent ? reply.raw.statusCode : null;

/** 다른 곳에 보내면 성공할 수 있는 실패인지. 나머지 4xx는 요청이 잘못된 것이라 넘기지 않는다. */
const isProviderFailure = (status: number) => status === 408 || status === 429 || status >= 500;

/** 하나라도 모르면 합계도 모른다. */
const addCost = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);

/** no-cache는 저장된 답을 쓰지 않고 새로 받아 저장하고, no-store는 저장도 하지 않는다. */
function cachePolicy(cacheControl: string | undefined, ttlSeconds: number) {
  const directives = (cacheControl ?? "").toLowerCase().split(",").map((part) => part.trim());
  const write = ttlSeconds > 0 && !directives.includes("no-store");
  return { write, read: write && !directives.includes("no-cache") };
}

/** 게이트웨이가 쓰는 필드만 확인하고, 나머지 필드는 AI 서버가 판단하도록 그대로 넘긴다. */
function validateChatRequest(body: unknown): ChatRequest {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw invalidRequest("Request body must be a JSON object");
  }
  const { model, messages } = body as Record<string, unknown>;
  if (typeof model !== "string" || !model) {
    throw invalidRequest("'model' must be a non-empty string");
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    throw invalidRequest("'messages' must be a non-empty array");
  }
  return body as ChatRequest;
}

function parseUsage(body: string): Usage | undefined {
  try {
    return readUsage(JSON.parse(body));
  } catch {
    return undefined;
  }
}
