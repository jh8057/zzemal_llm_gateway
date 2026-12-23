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
import { cacheKey, createResponseCache, recordStream, type CachedResponse } from "./cache.js";
import type { Config } from "./config.js";
import { GatewayError, invalidRequest } from "./errors.js";
import { createCacheMetrics } from "./metrics.js";
import { createRateLimiter } from "./rate-limit.js";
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

export function buildApp({ config, redis, logger = false }: AppDeps) {
  const app = Fastify({ logger, bodyLimit: BODY_LIMIT_BYTES });
  const authenticate = createAuthenticator(config.clientKeys);
  const takeToken = createRateLimiter(redis, config.rateLimit);
  const cache = createResponseCache(redis, config.cacheTtlSeconds);
  const cacheMetrics = createCacheMetrics();

  app.decorateRequest("clientName", "");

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
      if (cached) {
        request.log.info({ client: request.clientName, model: payload.model }, "served from cache");
        return reply.header("content-type", cached.contentType).send(cached.body);
      }

      const client = new AbortController();
      reply.raw.once("close", () => {
        if (!reply.raw.writableFinished) client.abort();
      });

      const startedAt = performance.now();
      const result = await callChatCompletions(
        {
          baseUrl: config.upstreamBaseUrl,
          apiKey: config.upstreamApiKey,
          timeoutMs: config.upstreamTimeoutMs,
        },
        payload,
        client.signal,
      );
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
      if (typeof result.body === "string") {
        if (store) await writeCache(request, key, { contentType, body: result.body });
        return reply.send(result.body);
      }

      reply.header("cache-control", "no-cache");
      const stream = store
        ? recordStream(result.body, (body) => writeCache(request, key, { contentType, body }))
        : result.body;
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
function validateChatRequest(body: unknown): { model: string; messages: unknown[] } {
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
  return body as { model: string; messages: unknown[] };
}
