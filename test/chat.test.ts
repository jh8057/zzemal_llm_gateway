import { afterEach, describe, expect, it, vi } from "vitest";
import { FAKE_ANSWER } from "../fake-ai/server.js";
import { question, startGateway, UPSTREAM_KEY } from "./helpers.js";

let gateway: Awaited<ReturnType<typeof startGateway>>;
afterEach(() => gateway.close());

describe("POST /v1/chat/completions", () => {
  it("AI 서버의 응답을 그대로 돌려준다", async () => {
    gateway = await startGateway();
    const response = await gateway.chat(question());

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.object).toBe("chat.completion");
    expect(body.choices[0].message.content).toBe(FAKE_ANSWER);
    expect(body.usage.total_tokens).toBe(14);
  });

  it("모르는 필드까지 넘기고, 호출자 키 대신 게이트웨이의 AI 키를 쓴다", async () => {
    gateway = await startGateway();
    const sent = question({ temperature: 0.3, tools: [{ type: "function" }] });
    await gateway.chat(sent);

    expect(gateway.fakeAi.requests).toHaveLength(1);
    expect(gateway.fakeAi.requests[0]).toMatchObject({
      authorization: `Bearer ${UPSTREAM_KEY}`,
      body: sent,
    });
  });

  it("도구 호출의 모르는 필드도 양방향으로 그대로 넘긴다", async () => {
    // Gemini 3은 도구 호출에 붙인 서명을 돌려받지 못하면 다음 요청을 거절한다.
    gateway = await startGateway();
    const base = question({
      model: "fake-tool-call",
      tools: [{ type: "function", function: { name: "get_overview" } }],
    });
    const first = await (await gateway.chat(base)).json();
    const { message } = first.choices[0];
    expect(message.tool_calls[0]).toMatchObject({
      function: { name: "get_overview" },
      extra_content: { google: { thought_signature: "fake-signature" } },
    });

    const messages = [
      ...base.messages,
      message,
      { role: "tool", tool_call_id: message.tool_calls[0].id, content: "{}" },
    ];
    const second = await (await gateway.chat({ ...base, messages })).json();
    expect(second.choices[0].message.content).toBe(FAKE_ANSWER);
    expect(gateway.fakeAi.requests[1]?.body.messages).toEqual(messages);
  });

  it("스트리밍 응답을 모으지 않고 도착하는 대로 내려준다", async () => {
    gateway = await startGateway({}, { chunkDelayMs: 100 });
    const response = await gateway.chat(question({ stream: true }));
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    let raw = "";
    const arrivals: number[] = [];
    const decoder = new TextDecoder();
    for await (const chunk of response.body!) {
      arrivals.push(performance.now());
      raw += decoder.decode(chunk, { stream: true });
    }

    // 조각 4개를 100ms 간격으로 보내므로, 한꺼번에 모아 보냈다면 간격이 거의 0이 된다.
    expect(arrivals.at(-1)! - arrivals[0]!).toBeGreaterThan(200);
    const events = raw.trim().split("\n\n").map((line) => line.replace(/^data: /, ""));
    expect(events.at(-1)).toBe("[DONE]");
    const text = events
      .slice(0, -1)
      .map((event) => JSON.parse(event).choices[0].delta.content ?? "")
      .join("");
    expect(text).toBe(FAKE_ANSWER);
  });

  it("호출자가 연결을 끊으면 AI 서버 호출도 취소한다", async () => {
    gateway = await startGateway();
    const client = new AbortController();
    const pending = gateway.chat(question({ model: "fake-hang" }), { signal: client.signal });
    await vi.waitFor(() => expect(gateway.fakeAi.requests).toHaveLength(1));
    expect(gateway.fakeAi.requests[0]!.aborted).toBe(false);

    client.abort();
    await expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(gateway.fakeAi.requests[0]!.aborted).toBe(true));
  });

  it("스트리밍 도중 AI 서버가 끊기면 정상 종료로 보이지 않게 한다", async () => {
    gateway = await startGateway({}, { chunkDelayMs: 20 });
    const response = await gateway.chat(question({ model: "fake-cut", stream: true }));
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow();
  });

  it("스트리밍 도중 AI 서버가 멈추면 제한 시간 뒤에 양쪽 연결을 끊는다", async () => {
    gateway = await startGateway({ upstreamTimeoutMs: 200 });
    const response = await gateway.chat(question({ model: "fake-stall", stream: true }));
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow();
    await vi.waitFor(() => expect(gateway.fakeAi.requests[0]!.aborted).toBe(true));
  });

  it("조각이 계속 오면 전체 시간이 제한 시간을 넘어도 끊지 않는다", async () => {
    gateway = await startGateway({ upstreamTimeoutMs: 300 }, { chunkDelayMs: 120 });
    const startedAt = performance.now();
    const response = await gateway.chat(question({ stream: true }));
    expect(await response.text()).toContain("data: [DONE]");
    expect(performance.now() - startedAt).toBeGreaterThan(300);
  });
});

describe("AI 서버 오류", () => {
  it.each([400, 429, 500])("%i 오류는 상태 코드와 본문을 그대로 전달한다", async (status) => {
    gateway = await startGateway();
    const response = await gateway.chat(question({ model: `fake-status-${status}` }));
    expect(response.status).toBe(status);
    expect((await response.json()).error.message).toBe(`fake ${status}`);
    expect(response.headers.get("retry-after")).toBe(status === 429 ? "7" : null);
  });

  it("AI 서버가 게이트웨이의 키를 거절하면 401이 아니라 502로 알린다", async () => {
    gateway = await startGateway();
    const response = await gateway.chat(question({ model: "fake-status-401" }));
    expect(response.status).toBe(502);
    expect((await response.json()).error.code).toBe("upstream_auth_failed");
  });

  it("제한 시간 안에 응답이 없으면 504", async () => {
    gateway = await startGateway({ upstreamTimeoutMs: 100 });
    const response = await gateway.chat(question({ model: "fake-hang" }));
    expect(response.status).toBe(504);
    expect((await response.json()).error.code).toBe("upstream_timeout");
  });

  it("AI 서버에 연결할 수 없으면 502", async () => {
    gateway = await startGateway();
    await gateway.fakeAi.close();
    const response = await gateway.chat(question());
    expect(response.status).toBe(502);
    expect((await response.json()).error.code).toBe("upstream_unavailable");
  });
});

describe("잘못된 요청은 AI 서버까지 가지 않는다", () => {
  it.each([
    ["키 없음", {}],
    ["틀린 키", { authorization: "Bearer wrong-key" }],
  ])("%s: 401", async (_, headers) => {
    gateway = await startGateway();
    const response = await gateway.chat(question(), {
      headers: { "content-type": "application/json", ...headers } as Record<string, string>,
    });
    expect(response.status).toBe(401);
    expect((await response.json()).error.code).toBe("invalid_api_key");
    expect(gateway.fakeAi.requests).toHaveLength(0);
  });

  it.each([
    ["깨진 JSON", "{"],
    ["배열 본문", []],
    ["model 없음", { messages: question().messages }],
    ["빈 messages", { model: "fake-model", messages: [] }],
  ])("%s: 400", async (_, body) => {
    gateway = await startGateway();
    const response = await gateway.chat(body);
    expect(response.status).toBe(400);
    expect((await response.json()).error.type).toBe("invalid_request_error");
    expect(gateway.fakeAi.requests).toHaveLength(0);
  });

  it("없는 주소는 OpenAI 형식의 404", async () => {
    gateway = await startGateway();
    const response = await fetch(`${gateway.url}/v1/unknown`);
    expect(response.status).toBe(404);
    expect((await response.json()).error.type).toBe("invalid_request_error");
  });
});
