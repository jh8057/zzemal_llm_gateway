# zzemal_llm_gateway

AI 호출 앞에 두는 LLM 게이트웨이. 기존 OpenAI SDK에서 주소와 키만 바꾸면 쓸 수 있다.
남은 작업은 [BACKLOG.md](BACKLOG.md)에 있다.

```
클라이언트 ──(게이트웨이 키)──▶ 게이트웨이 ──(AI 키)──▶ OpenAI 호환 AI 서버
                                  │
                                Redis
```

## 로컬에서 실행

Node.js 22 이상과 Docker가 필요하다. 실제 AI 키 없이 가짜 AI 서버로 전부 돌려볼 수 있다.

```bash
npm install
cp .env.example .env
docker compose up -d      # Redis
npm run fake-ai           # 터미널 1: 가짜 AI 서버 (9090)
npm run dev               # 터미널 2: 게이트웨이 (8080)
```

```bash
curl http://127.0.0.1:8080/v1/chat/completions \
  -H "Authorization: Bearer example-gateway-key" \
  -H "Content-Type: application/json" \
  -d '{"model":"fake-model","messages":[{"role":"user","content":"안녕?"}]}'
```

`"stream": true`를 넣으면 SSE로 받는다. 설정값은 [.env.example](.env.example)에 있다.

## 테스트

```bash
npm run typecheck
npm test                  # Redis가 떠 있어야 한다 (REDIS_URL로 주소 변경)
```

## 주소

| 주소 | 설명 |
| --- | --- |
| `POST /v1/chat/completions` | OpenAI 호환 채팅. 일반 응답과 스트리밍 |
| `GET /healthz` | 프로세스가 살아 있는지 |
| `GET /readyz` | Redis까지 연결됐는지 |

## 설계 메모

- **키를 분리한다.** 클라이언트는 게이트웨이 키만 알고, AI 키는 서버 환경 변수에만 있다. 로그에는 키 대신 키의 이름을 남긴다.
- **본문은 최소한만 검사한다.** `model`과 `messages`만 확인하고 나머지는 그대로 넘긴다. AI 서버에 새 옵션이 생겨도 게이트웨이를 고칠 필요가 없다.
- **스트리밍은 모으지 않는다.** 조각이 도착하는 대로 내려보내 첫 글자까지의 시간을 지킨다.
- **연결이 끊기면 AI 호출도 취소한다.** 아무도 받지 않을 답에 토큰 비용을 쓰지 않는다.
- **오류의 책임을 구분한다.** AI 서버의 4xx와 5xx는 그대로 전달한다. 단, AI 서버가 게이트웨이의 키를 거절하면(401, 403) 클라이언트의 키 문제로 오해하지 않도록 502로 바꾼다. 연결 실패는 502, 시간 초과는 504다.
