# zzemal_ai_dashboard의 질문 창 연결하기

[질문 창](https://github.com/jh8057/zzemal_ai_dashboard)(`/ask`)이 Gemini를 바로 부르지 않고 게이트웨이를 거치게 하는 방법이다. 대시보드 저장소의 `dd4fae2`(2026-12-23)를 기준으로 썼다.

```
질문 창 ──(게이트웨이 키)──▶ 게이트웨이 ──(Gemini 키)──▶ Gemini의 OpenAI 호환 주소
```

## 무엇이 달라지나

- **Gemini 키가 게이트웨이에만 있다.** 대시보드에는 언제든 바꿀 수 있는 게이트웨이 키만 둔다.
- **하루 비용 한도가 걸린다.** 지금 대시보드의 제한은 메모리로 세는 횟수라 재시작하면 사라진다.
- **질문 하나의 비용과 시간이 남는다.** 질문 하나가 AI를 최대 6번 부르며, `calls` 테이블에 호출마다 한 줄이 생긴다.
- **통계가 그대로면 같은 질문은 캐시로 답한다.** 요청에 도구 결과가 들어가므로 통계가 바뀌면 새로 답한다.

주소만 바꿔서는 연결되지 않는다. 질문 창은 Gemini 전용 형식(`generateContent`)을 쓰고 게이트웨이는 OpenAI 형식을 받기 때문이다. 그래서 대시보드에 형식을 바꾸는 파일 하나를 추가한다. `askVault`와 도구 5개는 그대로 둔다.

## 1. 게이트웨이 설정

게이트웨이의 `.env`에서 아래 값을 바꾼다. 나머지는 [.env.example](../.env.example)과 같다.

```bash
GATEWAY_API_KEYS=dashboard:<openssl rand -hex 32 로 만든 값>
UPSTREAM_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai
UPSTREAM_API_KEY=<Google AI Studio에서 받은 Gemini 키>
DAILY_BUDGET_USD=1
MODEL_PRICES=gemini-3.8-flash=1.5:7.5
```

- 가격은 2027년 1월 1일부터의 값이다. 2026년 12월 31일까지는 `0.75:3.75`다([Gemini 가격표](https://aistudio.google.com/docs/pricing), 2026-12-25 확인).
- `RATE_LIMIT_BURST`는 6보다 작으면 안 된다. 질문 하나가 최대 6번 부른다. 기본값 20은 충분하다.
- 게이트웨이는 모든 네트워크 주소에서 요청을 받는다. 같은 컴퓨터에서만 쓴다면 방화벽으로 8080 포트를 막는다.

## 2. 대시보드 설정

`web/.env.local`에 적는다. `GEMINI_API_KEY`는 지운다.

```bash
ASK_ENABLED=1
LLM_GATEWAY_URL=http://127.0.0.1:8080/v1
LLM_GATEWAY_KEY=<GATEWAY_API_KEYS에 적은 값에서 "dashboard:"를 뺀 것>
```

`LLM_GATEWAY_URL`을 지우고 `GEMINI_API_KEY`를 다시 넣으면 예전처럼 Gemini를 바로 부른다.

## 3. 대시보드 코드

### 새 파일 `web/src/lib/gateway-client.ts`

```ts
/**
 * LLM 게이트웨이(OpenAI 호환)로 질문하는 클라이언트.
 * 질문 창이 쓰는 Gemini 형식을 OpenAI 형식으로 바꿔 보내고, 답은 다시 Gemini 형식으로 돌려줘요.
 */
import {
  createGeminiClient,
  DEFAULT_ASK_MODEL,
  GeminiError,
  type GeminiClient,
  type GeminiPart,
  type GeminiRequest,
  type GeminiResponse,
} from "./ask-agent.ts";
import type { Env } from "./mode.ts";

/** Gemini 3의 서명. 받은 그대로 돌려보내지 않으면 다음 요청이 400으로 실패해요. */
type ExtraContent = { google?: { thought_signature?: string } };
type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  extra_content?: ExtraContent;
};
type ChatResponse = {
  model?: string;
  // 질문이 막히면 message 없이 finish_reason만 올 수 있어요.
  choices?: { message?: { content?: string | null; tool_calls?: ToolCall[] }; finish_reason?: string }[];
};

/** 게이트웨이 주소가 있으면 게이트웨이로, 없으면 지금처럼 Gemini로 바로 보내요. */
export function createAskClient(env: Env = process.env, fetchImpl: typeof fetch = fetch): GeminiClient {
  const baseUrl = env.LLM_GATEWAY_URL?.trim().replace(/\/+$/, "");
  if (!baseUrl) return createGeminiClient(env, fetchImpl);
  const key = env.LLM_GATEWAY_KEY?.trim();
  if (!key) throw new GeminiError(401, "LLM_GATEWAY_KEY 가 없어요.");
  const model = env.GEMINI_MODEL?.trim() || DEFAULT_ASK_MODEL;

  return {
    model,
    async generate(body) {
      let res: Response;
      try {
        res = await fetchImpl(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
          body: JSON.stringify(toChatRequest(model, body)),
        });
      } catch {
        throw new GeminiError(0, "게이트웨이에 연결하지 못했어요.");
      }
      if (!res.ok) {
        const error = (await res.json().catch(() => null))?.error;
        throw new GeminiError(res.status, String(error?.code || error?.message || `HTTP ${res.status}`));
      }
      return toGeminiResponse((await res.json()) as ChatResponse);
    },
  };
}

function toChatRequest(model: string, body: GeminiRequest) {
  return {
    model,
    messages: [
      { role: "system", content: textOf(body.systemInstruction.parts) },
      ...body.contents.flatMap(({ role, parts }) => (role === "model" ? [toAssistant(parts)] : toUserOrTools(parts))),
    ],
    tools: body.tools.flatMap((tool) =>
      tool.functionDeclarations.map((declaration) => ({ type: "function", function: declaration })),
    ),
    tool_choice: "auto",
    max_tokens: body.generationConfig.maxOutputTokens,
  };
}

const textOf = (parts: GeminiPart[]) => parts.flatMap((p) => (p.text && !p.thought ? [p.text] : [])).join("\n");

function toAssistant(parts: GeminiPart[]) {
  const toolCalls = parts.flatMap((part): ToolCall[] => {
    if (!part.functionCall) return [];
    const { id = "", name, args = {} } = part.functionCall;
    return [
      {
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
        ...(part.extraContent ? { extra_content: part.extraContent as ExtraContent } : {}),
      },
    ];
  });
  return {
    role: "assistant",
    content: textOf(parts) || null,
    ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
  };
}

function toUserOrTools(parts: GeminiPart[]) {
  const results = parts.flatMap((p) => (p.functionResponse ? [p.functionResponse] : []));
  if (results.length === 0) return [{ role: "user", content: textOf(parts) }];
  return results.map(({ id = "", response }) => ({
    role: "tool",
    tool_call_id: id,
    content: JSON.stringify(response),
  }));
}

function toGeminiResponse(response: ChatResponse): GeminiResponse {
  const choice = response.choices?.[0];
  const parts: GeminiPart[] = [];
  if (choice?.message?.content) parts.push({ text: choice.message.content });
  for (const call of choice?.message?.tool_calls ?? []) {
    parts.push({
      functionCall: { id: call.id, name: call.function.name, args: parseArgs(call.function.arguments) },
      // askVault가 모델의 답을 그대로 다시 보내므로, 여기 넣어 두면 서명도 함께 돌아가요.
      ...(call.extra_content ? { extraContent: call.extra_content } : {}),
    });
  }
  const reason = choice?.finish_reason ?? "unknown";
  return {
    candidates: [
      { content: { role: "model", parts }, finishReason: reason === "content_filter" ? "SAFETY" : reason.toUpperCase() },
    ],
    modelVersion: response.model,
  };
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    return JSON.parse(raw || "{}");
  } catch {
    throw new GeminiError(502, "도구 입력을 읽지 못했어요.");
  }
}
```

### 기존 파일 두 개

```diff
diff --git a/web/src/app/api/ask/route.ts b/web/src/app/api/ask/route.ts
--- a/web/src/app/api/ask/route.ts
+++ b/web/src/app/api/ask/route.ts
@@ -1,5 +1,6 @@
-import { askVault, createGeminiClient, GeminiError, validateHistory, validateQuestion } from "@/lib/ask-agent";
+import { askVault, GeminiError, validateHistory, validateQuestion } from "@/lib/ask-agent";
 import { askGate, createRateLimiter, isAllowedHost } from "@/lib/ask-guard";
+import { createAskClient } from "@/lib/gateway-client";
 import { loadStats, loadWeekly } from "@/lib/stats";
 
 const allow = createRateLimiter();
@@ -38,10 +39,19 @@ export async function POST(request: Request) {
 
   const { stats, mode } = loadStats();
   try {
-    const result = await askVault(createGeminiClient(), stats, question, loadWeekly()?.report ?? null, history);
+    const result = await askVault(createAskClient(), stats, question, loadWeekly()?.report ?? null, history);
     return Response.json({ ...result, data: mode.kind === "local" ? "local" : "sample" });
   } catch (error) {
     if (!(error instanceof GeminiError)) throw error;
+    if (error.message === "daily_budget_exceeded") {
+      return Response.json({ error: "오늘 쓸 수 있는 AI 비용을 다 썼어요. 오전 9시에 다시 열려요." }, { status: 429 });
+    }
+    if (error.message === "invalid_api_key") {
+      return Response.json(
+        { error: "게이트웨이 키가 올바르지 않아요. web/.env.local 의 LLM_GATEWAY_KEY 를 확인해 주세요." },
+        { status: 503 },
+      );
+    }
     if (error.status === 429) {
       return Response.json({ error: "Gemini API 요청 한도에 걸렸어요. 잠시 뒤 다시 시도해 주세요." }, { status: 429 });
     }
diff --git a/web/src/lib/ask-guard.ts b/web/src/lib/ask-guard.ts
--- a/web/src/lib/ask-guard.ts
+++ b/web/src/lib/ask-guard.ts
@@ -10,8 +10,12 @@ export function askGate(env: Env = process.env): Gate {
   if (env.ASK_ENABLED !== "1") {
     return { ok: false, status: 503, reason: "질문 창이 꺼져 있어요 (ASK_ENABLED=1 필요)." };
   }
-  // 키는 web/.env.local(커밋 제외)의 GEMINI_API_KEY 에서만 읽어요.
-  if (!env.GEMINI_API_KEY?.trim()) {
+  // 게이트웨이를 쓰면 Gemini 키는 게이트웨이에만 있어요.
+  if (env.LLM_GATEWAY_URL?.trim()) {
+    if (!env.LLM_GATEWAY_KEY?.trim()) {
+      return { ok: false, status: 503, reason: "게이트웨이 키가 없어요. web/.env.local 에 LLM_GATEWAY_KEY 를 넣어 주세요." };
+    }
+  } else if (!env.GEMINI_API_KEY?.trim()) {
     return { ok: false, status: 503, reason: "Gemini API 키가 없어요. web/.env.local 에 GEMINI_API_KEY 를 넣어 주세요." };
   }
   // 로컬 모드의 실제 통계를 외부 API로 보내는 건 따로 한 번 더 켜야 해요.
```

평가 세트(`ask:eval`)와 데모 기록(`demo:record`)도 게이트웨이로 보내려면 두 스크립트의 `createGeminiClient`를 `createAskClient`로 바꾼다. 평가는 매번 새 답을 채점해야 하므로 이때는 게이트웨이를 `CACHE_TTL_SECONDS=0`으로 띄운다.

## 4. 실제 키 없이 확인하기

게이트웨이를 `.env.example` 그대로 띄우고(README의 "로컬에서 실행"), 대시보드의 `web/.env.local`에 아래처럼 적는다.

```bash
ASK_ENABLED=1
LLM_GATEWAY_URL=http://127.0.0.1:8080/v1
LLM_GATEWAY_KEY=example-gateway-key
GEMINI_MODEL=fake-tool-call
```

가짜 AI 서버의 `fake-tool-call` 모델은 첫 번째 도구(`get_overview`)를 부르고, 도구 결과를 받으면 `Hello from fake AI`라고 답한다. 질문 창에 이 답과 도구 호출 하나가 보이면 연결된 것이다.

## 알아둘 점

- **서명을 돌려보내야 한다.** Gemini 3은 도구 호출에 `extra_content.google.thought_signature`를 붙인다. 다음 요청에 그대로 넣지 않으면 400으로 실패한다([문서](https://ai.google.dev/gemini-api/docs/generate-content/thought-signatures)). 게이트웨이는 모르는 필드를 양방향으로 그대로 넘기고, 위의 코드는 이 값을 보관했다가 돌려보낸다.
- **생각하는 데 쓴 토큰도 비용에 들어간다.** Gemini의 OpenAI 호환 주소는 이 토큰을 `completion_tokens`에 넣지 않고 `total_tokens`에만 넣는다([Google 개발자 포럼의 답변](https://discuss.ai.google.dev/t/gemini-3-flash-preview-openai-compatible-token-limits-and-billing-usage/214088)). 출력 가격으로 청구되므로 게이트웨이는 `total_tokens - prompt_tokens`를 출력으로 센다. 그래서 게이트웨이의 출력 토큰은 답의 `completion_tokens`보다 크다.
- **통계 숫자가 Redis에도 남는다.** 캐시된 답에는 집계 숫자가 들어 있고 `CACHE_TTL_SECONDS` 뒤에 사라진다. 남기지 않으려면 `gateway-client.ts`의 헤더에 `"cache-control": "no-store"`를 넣는다. `calls` 테이블에는 질문과 답이 남지 않는다.
- **429의 뜻이 둘 이상이다.** 오늘 비용을 다 쓴 경우(`daily_budget_exceeded`)만 따로 안내하고, 게이트웨이의 요청 제한과 Gemini의 한도는 기존 안내를 함께 쓴다.

## 확인한 것

대시보드의 사본에 위 변경을 적용하고, 게이트웨이와 가짜 AI 서버를 띄워 `askVault`가 도구를 부르고 답을 받는 것, 서명이 돌아가는 것, 틀린 게이트웨이 키가 구분되는 것을 확인했다. 대시보드의 기존 에이전트 테스트도 통과했다. 브라우저 화면과 실제 Gemini API로는 확인하지 않았다.
