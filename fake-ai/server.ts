import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

/**
 * 테스트와 부하 측정에 쓰는 가짜 AI 서버. 항상 같은 답을 돌려주며 비용이 들지 않는다.
 *
 * model 이름으로 상황을 고른다.
 * - fake-status-429 : 해당 상태 코드의 OpenAI 형식 오류
 * - fake-hang       : 응답하지 않음 (타임아웃, 연결 끊김 테스트)
 * - fake-cut        : 스트리밍 도중 연결을 끊음
 * - fake-stall      : 스트리밍 도중 연결은 둔 채 더 보내지 않음
 * - fake-error-200  : 상태 코드는 200인데 본문은 오류
 * - fake-no-done    : 스트리밍이 [DONE] 없이 끝남
 * - fake-tool-call  : 첫 번째 도구를 부르고, 도구 결과를 받으면 정상 응답 (스트리밍 제외)
 * - fake-thinking   : 정상 응답인데 생각 토큰을 Gemini처럼 total_tokens에만 넣음
 * - 그 외           : 정상 응답
 */
export interface FakeAiOptions {
  port?: number;
  /** 정상 응답을 보내기 전에 기다리는 시간. */
  latencyMs?: number;
  /** 스트리밍 조각 사이의 간격. */
  chunkDelayMs?: number;
}

export interface ReceivedRequest {
  authorization: string | undefined;
  body: Record<string, any>;
  /** 호출한 쪽이 응답을 다 받기 전에 연결을 끊었는지. */
  aborted: boolean;
}

const WORDS = ["Hello", " from", " fake", " AI"];
export const FAKE_ANSWER = WORDS.join("");
const USAGE = { prompt_tokens: 10, completion_tokens: WORDS.length, total_tokens: 10 + WORDS.length };
export const THINKING_TOKENS = 100;

export async function startFakeAi(options: FakeAiOptions = {}) {
  const { port = 0, latencyMs = 0, chunkDelayMs = 0 } = options;
  const requests: ReceivedRequest[] = [];

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
      return sendJson(res, 404, errorBody("not found"));
    }
    let raw = "";
    for await (const chunk of req.setEncoding("utf8")) raw += chunk;
    const body = JSON.parse(raw);
    const received: ReceivedRequest = {
      authorization: req.headers.authorization,
      body,
      aborted: false,
    };
    requests.push(received);
    res.once("close", () => (received.aborted = !res.writableFinished));

    const model = String(body.model);
    if (model === "fake-hang") return;

    const status = /^fake-status-(\d{3})$/.exec(model)?.[1];
    if (status) {
      if (status === "429") res.setHeader("retry-after", "7");
      return sendJson(res, Number(status), errorBody(`fake ${status}`));
    }

    if (model === "fake-error-200") return sendJson(res, 200, errorBody("fake error"));

    if (latencyMs) await sleep(latencyMs);
    const usage =
      model === "fake-thinking"
        ? { ...USAGE, total_tokens: USAGE.total_tokens + THINKING_TOKENS }
        : USAGE;
    const base = { id: "chatcmpl-fake", created: 1_700_000_000, model };

    if (model === "fake-tool-call" && body.messages.at(-1)?.role !== "tool") {
      return sendJson(res, 200, {
        ...base,
        object: "chat.completion",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: null, tool_calls: [fakeToolCall(body)] },
            finish_reason: "tool_calls",
          },
        ],
        usage,
      });
    }

    if (!body.stream) {
      return sendJson(res, 200, {
        ...base,
        object: "chat.completion",
        choices: [
          { index: 0, message: { role: "assistant", content: FAKE_ANSWER }, finish_reason: "stop" },
        ],
        usage,
      });
    }

    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (choices: unknown[], extra = {}) =>
      res.write(
        `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices, ...extra })}\n\n`,
      );
    for (const content of WORDS) {
      if (res.destroyed) return;
      send([{ index: 0, delta: { content }, finish_reason: null }]);
      if (chunkDelayMs) await sleep(chunkDelayMs);
      if (model === "fake-cut") return void res.destroy();
      if (model === "fake-stall") return;
    }
    send([{ index: 0, delta: {}, finish_reason: "stop" }]);
    if (body.stream_options?.include_usage) send([], { usage });
    res.end(model === "fake-no-done" ? "" : "data: [DONE]\n\n");
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => res.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });

  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** Gemini처럼 OpenAI 형식에 없는 필드(extra_content)도 붙인다. */
const fakeToolCall = (body: Record<string, any>) => ({
  id: "call_fake",
  type: "function",
  function: { name: body.tools?.[0]?.function?.name ?? "fake_tool", arguments: "{}" },
  extra_content: { google: { thought_signature: "fake-signature" } },
});

const errorBody = (message: string) => ({
  error: { message, type: "fake_error", param: null, code: null },
});

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
