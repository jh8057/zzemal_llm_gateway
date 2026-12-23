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
- **요청 제한은 키마다 토큰 버킷으로 한다.** 고정 구간 방식은 구간 경계에서 순간적으로 두 배가 통과하지만, 토큰 버킷은 몰리는 양(`RATE_LIMIT_BURST`)과 평균 속도(`RATE_LIMIT_PER_MINUTE`)를 따로 정한다. 토큰 계산은 Redis Lua 스크립트 하나라서, 서버 여러 대에 동시에 들어온 요청도 같은 토큰을 두 번 쓰지 못한다. 시간도 Redis 시계를 써서 서버 간 시계 차이의 영향을 받지 않는다.
- **요청 제한은 본문을 읽기 전에 한다.** 넘치면 `retry-after`와 함께 429를 준다. OpenAI SDK는 이 값을 보고 알아서 다시 시도한다.
- **Redis가 죽으면 제한 없이 통과시킨다.** 보호 장치의 고장이 AI 호출 전체의 장애가 되지 않게 한다. 대신 그동안은 제한이 걸리지 않으며 경고 로그가 남는다.
