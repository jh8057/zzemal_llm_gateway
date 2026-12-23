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
import { createCacheMetrics } from "./metrics.js";
import { costNanoUsd, estimateUsage, findPrice, readUsage, type Usage } from "./pricing.js";
import { createRateLimiter } from "./rate-limit.js";
import { readStreamUsage, requestStreamUsage, wantsStreamUsage } from "./stream-usage.js";
import { callChatCompletions } from "./upstream.js";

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
  const cacheMetrics = createCacheMetrics();

  const callLog = createCallLog(redis);

  app.decorateRequest("clientName", "");

  async function recordCall(request: FastifyRequest, reply: FastifyReply, call: ChatCall) {
    try {
      await callLog.append({
        ...call,
        at: new Date().toISOString(),
        status: reply.raw.headersSent ? reply.statusCode : null,
        completed: reply.raw.writableFinished,
        latencyMs: Math.round(reply.elapsedTime),
      });
    } catch (error) {
      request.log.warn({ err: error }, "could not record the call");
    }
  }
  app.addHook("onClose", () => callLog.flush());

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
    reply: FastifyReply,
    model: string,
    estimate: number | null,
  ) {
    const unlimited = async (_actualCost: number) => {};
    if (config.dailyBudgetNanoUsd === 0) return unlimited;

    if (estimate === null) {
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
      reply.header("retry-after", reservation.retryAfterSeconds);
      // 자정까지 풀리지 않으므로 OpenAI SDK가 바로 다시 시도하지 않게 한다.
      reply.header("x-should-retry", "false");
      throw new GatewayError(
        429,
        "insufficient_quota",
        "daily_budget_exceeded",
        "This request would exceed the daily budget of this API key",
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

  app.setNotFoundHandler((request, reply) => {
    const error = invalidRequest(`Unknown route: ${request.method} ${request.url}`, 404);
    return reply.code(404).send(error.toBody());
  });

  app.setErrorHandler((error: FastifyError | GatewayError, request, reply) => {
    if (error instanceof GatewayError) {
      return reply.code(error.statusCode).send(error.toBody());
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

  app.get(
    "/metrics",
    {
      onRequest: async (request) => {
        request.clientName = authenticate(request.headers.authorization);
      },
    },
    async (_, reply) =>
      reply.header("content-type", "text/plain; version=0.0.4").send(cacheMetrics.render()),
  );

  app.post(
    "/v1/chat/completions",
    {
      // 본문을 읽기 전에 키와 요청 제한부터 확인한다.
      onRequest: async (request, reply) => {
        request.clientName = authenticate(request.headers.authorization);
        await limitRate(request, reply);
      },
    },
    async (request, reply) => {
      const payload = validateChatRequest(request.body);

      const policy = cachePolicy(request.headers["cache-control"], config.cacheTtlSeconds);
      const key = cacheKey(config.upstreamBaseUrl, payload);
      const cached = policy.read ? await readCache(request, key) : null;
      const outcome = cached ? "hit" : policy.read ? "miss" : "bypass";
      cacheMetrics.record(outcome);
      reply.header("x-cache", outcome.toUpperCase());
      const call: ChatCall = {
        client: request.clientName,
        model: payload.model,
        stream: (payload as { stream?: unknown }).stream === true,
        cache: outcome,
        promptTokens: null,
        completionTokens: null,
        costNanoUsd: 0,
      };
      // 응답이 끝난 뒤에 기록하므로 호출자는 기다리지 않는다.
      // Fastify의 onResponse는 호출자가 도중에 끊으면 불리지 않아서 close를 쓴다.
      reply.raw.once("close", () => void recordCall(request, reply, call));
      if (cached) {
        request.log.info({ client: request.clientName, model: payload.model }, "served from cache");
        return reply.header("content-type", cached.contentType).send(cached.body);
      }

      const client = new AbortController();
      reply.raw.once("close", () => {
        if (!reply.raw.writableFinished) client.abort();
      });

      const price = findPrice(config.modelPrices, payload.model);
      const estimate = price ? costNanoUsd(price, estimateUsage(payload)) : null;
      const adjustBudget = await reserveBudget(request, reply, payload.model, estimate);
      call.costNanoUsd = estimate;
      const settle = async (usage: Usage) => {
        call.promptTokens = usage.promptTokens;
        call.completionTokens = usage.completionTokens;
        if (!price) return;
        call.costNanoUsd = costNanoUsd(price, usage);
        await adjustBudget(call.costNanoUsd);
      };

      const startedAt = performance.now();
      const result = await callChatCompletions(
        {
          baseUrl: config.upstreamBaseUrl,
          apiKey: config.upstreamApiKey,
          timeoutMs: config.upstreamTimeoutMs,
        },
        requestStreamUsage(payload),
        client.signal,
      ).catch(async (error) => {
        // 답을 만들던 중에 끊었거나 시간이 넘었으면 비용이 들었을 수 있으므로 예약을 남긴다.
        const mayBeBilled =
          client.signal.aborted ||
          (error instanceof GatewayError && error.code === "upstream_timeout");
        if (!mayBeBilled) await settle(NO_USAGE);
        throw error;
      });
      request.log.info(
        {
          client: request.clientName,
          model: payload.model,
          upstreamStatus: result.status,
          upstreamMs: Math.round(performance.now() - startedAt),
        },
        "upstream responded",
      );

      reply.code(result.status).header("content-type", result.contentType);
      if (result.retryAfter) reply.header("retry-after", result.retryAfter);
      const { contentType } = result;
      const store = policy.write && result.status === 200;
      if (result.status !== 200) await settle(NO_USAGE);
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
