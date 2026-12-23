# zzemal_llm_gateway

AI 호출 앞에 두는 LLM 게이트웨이. 기존 OpenAI SDK에서 주소와 키만 바꾸면 쓸 수 있다.
남은 작업은 [BACKLOG.md](BACKLOG.md)에 있다.

```
클라이언트 ──(게이트웨이 키)──▶ 게이트웨이 ──(AI 키)──▶ OpenAI 호환 AI 서버
                                  │
                                Redis ──(호출 기록)──▶ 워커 ──▶ PostgreSQL
```

## 로컬에서 실행

Node.js 22 이상과 Docker가 필요하다. 실제 AI 키 없이 가짜 AI 서버로 전부 돌려볼 수 있다.

```bash
npm install
cp .env.example .env
docker compose up -d      # Redis, PostgreSQL
npm run fake-ai           # 터미널 1: 가짜 AI 서버 (9090)
npm run dev               # 터미널 2: 게이트웨이 (8080)
npm run dev:worker        # 터미널 3: 호출 기록을 DB에 저장하는 워커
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
npm test                  # Redis와 PostgreSQL이 떠 있어야 한다 (REDIS_URL, DATABASE_URL로 주소 변경)
```

## 주소

| 주소 | 설명 |
| --- | --- |
| `POST /v1/chat/completions` | OpenAI 호환 채팅. 일반 응답과 스트리밍 |
| `GET /metrics` | 캐시 적중 횟수와 적중률. Prometheus 형식이며 게이트웨이 키가 필요하다 |
| `GET /healthz` | 프로세스가 살아 있는지 |
| `GET /readyz` | Redis까지 연결됐는지 |

응답의 `x-cache` 헤더로 캐시 결과(`HIT`, `MISS`, `BYPASS`)를 알 수 있다. 같은 질문에 새 답을 받으려면 `Cache-Control: no-cache`를, 답을 저장하지 않으려면 `Cache-Control: no-store`를 보낸다.

429에는 세 종류가 있고 `error.code`로 구분한다. `rate_limit_exceeded`는 요청이 너무 잦은 것, `daily_budget_exceeded`는 오늘 비용 한도를 넘는 것, 그 외는 AI 서버가 보낸 것이다.

## 호출 기록

채팅 요청마다 `calls` 테이블에 한 줄이 남는다. 질문과 답의 내용은 저장하지 않는다. 요청 제한에 걸린 요청은 본문을 읽기 전에 거절하므로 남지 않는다.

```sql
-- 오늘(UTC) 키별 비용과 캐시 적중률
SELECT client, count(*) AS calls, sum(cost_usd) AS cost_usd,
       avg((cache = 'hit')::int) FILTER (WHERE cache <> 'bypass') AS hit_ratio
FROM calls
WHERE at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
GROUP BY client;
```

`cost_usd`가 0보다 큰데 토큰 수가 비어 있으면 예상 비용이다(도중에 끊긴 요청 등).

## 설계 메모

- **키를 분리한다.** 클라이언트는 게이트웨이 키만 알고, AI 키는 서버 환경 변수에만 있다. 로그에는 키 대신 키의 이름을 남긴다.
- **본문은 최소한만 검사한다.** `model`과 `messages`만 확인하고 나머지는 그대로 넘긴다. AI 서버에 새 옵션이 생겨도 게이트웨이를 고칠 필요가 없다.
- **스트리밍은 모으지 않는다.** 조각이 도착하는 대로 내려보내 첫 글자까지의 시간을 지킨다.
- **연결이 끊기면 AI 호출도 취소한다.** 아무도 받지 않을 답에 토큰 비용을 쓰지 않는다.
- **오류의 책임을 구분한다.** AI 서버의 4xx와 5xx는 그대로 전달한다. 단, AI 서버가 게이트웨이의 키를 거절하면(401, 403) 클라이언트의 키 문제로 오해하지 않도록 502로 바꾼다. 연결 실패는 502, 시간 초과는 504다.
- **요청 제한은 키마다 토큰 버킷으로 한다.** 고정 구간 방식은 구간 경계에서 순간적으로 두 배가 통과하지만, 토큰 버킷은 몰리는 양(`RATE_LIMIT_BURST`)과 평균 속도(`RATE_LIMIT_PER_MINUTE`)를 따로 정한다. 토큰 계산은 Redis Lua 스크립트 하나라서, 서버 여러 대에 동시에 들어온 요청도 같은 토큰을 두 번 쓰지 못한다. 시간도 Redis 시계를 써서 서버 간 시계 차이의 영향을 받지 않는다.
- **요청 제한은 본문을 읽기 전에 한다.** 넘치면 `retry-after`와 함께 429를 준다. OpenAI SDK는 이 값을 보고 알아서 다시 시도한다.
- **Redis가 죽으면 제한 없이 통과시킨다.** 보호 장치의 고장이 AI 호출 전체의 장애가 되지 않게 한다. 대신 그동안은 제한이 걸리지 않으며 경고 로그가 남는다.
- **캐시 키는 요청 본문 전체의 해시다.** 모델이나 `temperature` 같은 옵션이 하나라도 다르면 다른 질문으로 보고, JSON 필드 순서만 다르면 같은 질문으로 본다. 캐시는 게이트웨이 키끼리 함께 쓴다. 사용자별로 나누려면 본문에 OpenAI의 `user` 필드를 넣는다.
- **온전한 답만 저장한다.** 스트리밍은 흘려보내면서 사본을 모아 `[DONE]`까지 도착했을 때만 저장한다. 오류, 도중에 끊긴 답, 1MB가 넘는 답은 저장하지 않는다.
- **캐시에서 나온 답도 요청 제한에는 포함된다.** 본문을 읽기 전에 제한을 확인하기 때문이다. 캐시된 답의 `usage`는 처음 호출 때의 값이고, 새로 든 비용은 없다.
- **적중률은 프로세스별로 센다.** 서버가 여러 대면 `gateway_cache_hit_ratio`를 평균 내지 말고 `gateway_cache_requests_total`을 합쳐서 계산한다. 캐시를 건너뛴 요청(`bypass`)은 적중률에서 뺀다.
- **비용은 먼저 예약하고 나중에 정산한다.** 답이 와야 실제 비용을 알 수 있어서, 쓴 비용만 확인하면 동시에 들어온 요청이 모두 같은 잔액을 보고 통과한다. 그래서 부르기 전에 예상 비용(본문 길이와 `max_tokens`, 없으면 1,024토큰)을 Lua 스크립트로 확인하면서 더하고, 답의 `usage`를 받으면 차이만큼 고친다. 실제 비용이 예상보다 크면 그 차이만큼은 한도를 넘을 수 있다.
- **비용을 알 수 없으면 예약을 남긴다.** 호출자가 도중에 끊거나 시간이 초과되면 AI 서버는 이미 토큰을 썼을 수 있다. 돌려주면 끊기를 반복해 한도를 피할 수 있다. AI 서버가 오류로 답했거나 연결하지 못한 요청은 전부 돌려준다.
- **스트리밍에도 사용량을 요청한다.** `stream_options.include_usage`를 켜서 보내고, 호출자가 요청하지 않았으면 사용량 조각은 빼고 내려준다. 이 옵션을 모르는 AI 서버에는 쓸 수 없다.
- **비용은 나노달러 정수로 센다.** 소수를 계속 더하며 생기는 오차를 피한다. AI 제공자의 캐시 할인은 반영하지 않으므로 실제 청구액보다 크게 잡힐 수 있다.
- **캐시에서 나온 답은 비용이 없다.** 한도를 다 써도 저장된 답은 계속 받을 수 있다.
- **Redis가 죽으면 비용 한도도 걸리지 않는다.** 요청 제한과 같은 기준이다. 한도를 반드시 지켜야 한다면 AI 제공자 쪽 한도를 함께 건다.
- **호출 기록은 응답이 끝난 뒤 Redis Streams에 넣는다.** DB가 느리거나 멈춰도 답이 늦어지지 않는다. DB에는 워커가 최대 100개씩 묶어서 저장한다.
- **DB에 저장한 뒤에만 ACK한다.** 워커가 도중에 죽으면 30초 뒤 다른 워커가 `XAUTOCLAIM`으로 넘겨받는다. 같은 기록이 두 번 올 수 있으므로 스트림 ID를 기본 키로 삼아 한 줄만 남긴다.
- **저장할 수 없는 기록은 `calls:dead`로 옮긴다.** PostgreSQL이 받지 않는 문자가 든 모델 이름 하나 때문에 뒤의 기록이 모두 막히지 않게 한다. DB 연결 오류는 옮기지 않고 다시 시도한다.
- **기록보다 응답이 먼저다.** Redis가 죽어 있는 동안의 기록은 남지 않는다. 스트림은 약 10만 개까지만 보관하므로, 워커가 오래 멈추면 오래된 기록부터 사라진다.
