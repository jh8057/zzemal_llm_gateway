import { setTimeout as sleep } from "node:timers/promises";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { CALL_STREAM, type CallRecord } from "./call-log.js";
import { NANO_PER_USD } from "./pricing.js";

const GROUP = "db-writer";
/** 저장할 수 없는 기록을 옮겨 두는 곳. */
export const DEAD_STREAM = "calls:dead";
const MAX_DEAD_LENGTH = 1_000;

const BATCH_SIZE = 100;
const BLOCK_MS = 1_000;
const RETRY_DELAY_MS = 1_000;

// 여러 워커가 동시에 시작해도 테이블을 한 번만 만들도록 잠근다.
// 나중에 추가한 열은 이미 있는 테이블에도 생기도록 ALTER로 더한다.
const CREATE_TABLE = `
  SELECT pg_advisory_xact_lock(hashtext('zzemal_llm_gateway.calls'));
  CREATE TABLE IF NOT EXISTS calls (
    id text PRIMARY KEY,
    at timestamptz NOT NULL,
    client text NOT NULL,
    model text NOT NULL,
    stream boolean NOT NULL,
    status integer,
    completed boolean NOT NULL,
    cache text NOT NULL,
    prompt_tokens bigint,
    completion_tokens bigint,
    cost_usd numeric,
    latency_ms integer NOT NULL
  );
  ALTER TABLE calls
    ADD COLUMN IF NOT EXISTS provider text,
    ADD COLUMN IF NOT EXISTS upstream_model text,
    ADD COLUMN IF NOT EXISTS failed_providers text[];
  CREATE INDEX IF NOT EXISTS calls_client_at ON calls (client, at);
`;

// id는 Redis Streams가 붙인 값이라 같은 기록이 다시 와도 한 줄만 남는다.
const INSERT = `
  INSERT INTO calls (
    id, at, client, model, stream, status, completed, cache, prompt_tokens, completion_tokens,
    cost_usd, latency_ms, provider, upstream_model, failed_providers
  )
  SELECT * FROM json_to_recordset($1) AS row (
    id text, at timestamptz, client text, model text, stream boolean, status integer,
    completed boolean, cache text, prompt_tokens bigint, completion_tokens bigint,
    cost_usd numeric, latency_ms integer, provider text, upstream_model text,
    failed_providers text[]
  )
  ON CONFLICT (id) DO NOTHING
`;

type Entry = [id: string, fields: string[]];

export interface CallWorkerOptions {
  redis: Redis;
  db: Pool;
  /** 워커마다 달라야 한다. */
  consumer: string;
  /** 다른 워커가 가져간 뒤 이 시간 동안 끝내지 못한 기록을 넘겨받는다. */
  reclaimAfterMs?: number;
  onError?: (error: unknown, message: string) => void;
}

/**
 * Redis Streams의 호출 기록을 DB에 옮긴다. DB에 저장한 뒤에만 ACK하므로 도중에 죽어도
 * 기록이 남고, 그래서 두 번 오는 기록은 INSERT가 걸러낸다.
 */
export function createCallWorker({
  redis,
  db,
  consumer,
  reclaimAfterMs = 30_000,
  onError = () => {},
}: CallWorkerOptions) {
  async function prepare() {
    await db.query(CREATE_TABLE);
    try {
      await redis.xgroup("CREATE", CALL_STREAM, GROUP, "0", "MKSTREAM");
    } catch (error) {
      if (!String(error).includes("BUSYGROUP")) throw error;
    }
  }

  /** 기록을 한 묶음씩 처리하고 가져온 개수를 돌려준다. */
  async function runOnce(blockMs = BLOCK_MS): Promise<number> {
    const [, abandoned] = (await redis.xautoclaim(
      CALL_STREAM,
      GROUP,
      consumer,
      reclaimAfterMs,
      "0",
      "COUNT",
      BATCH_SIZE,
    )) as [string, Entry[]];
    await save(abandoned);

    const reply = (await redis.xreadgroup(
      "GROUP",
      GROUP,
      consumer,
      "COUNT",
      BATCH_SIZE,
      "BLOCK",
      blockMs,
      "STREAMS",
      CALL_STREAM,
      ">",
    )) as [string, Entry[]][] | null;
    const fresh = reply?.[0]?.[1] ?? [];
    await save(fresh);
    return abandoned.length + fresh.length;
  }

  async function save(entries: Entry[]) {
    if (entries.length === 0) return;
    try {
      await insert(entries);
      await redis.xack(CALL_STREAM, GROUP, ...entries.map(([id]) => id));
    } catch (error) {
      if (!isBadData(error)) throw error;
      // 기록 하나가 잘못돼도 묶음 전체가 막히지 않도록 하나씩 저장한다.
      for (const entry of entries) await saveOne(entry);
    }
  }

  async function saveOne(entry: Entry) {
    const [id, fields] = entry;
    try {
      await insert([entry]);
    } catch (error) {
      if (!isBadData(error)) throw error;
      onError(error, `moving call ${id} to ${DEAD_STREAM}`);
      await redis.xadd(DEAD_STREAM, "MAXLEN", "~", MAX_DEAD_LENGTH, "*", "id", id, ...fields);
    }
    await redis.xack(CALL_STREAM, GROUP, id);
  }

  async function insert(entries: Entry[]) {
    await db.query(INSERT, [JSON.stringify(entries.map(toRow))]);
  }

  return {
    prepare,
    runOnce,

    /** 멈추라는 신호가 올 때까지 돈다. 처리하던 묶음은 끝내고 멈춘다. */
    async run(signal: AbortSignal): Promise<void> {
      let ready = false;
      while (!signal.aborted) {
        try {
          // 오류 뒤에는 다시 준비한다. Redis가 비워진 채 재시작하면 그룹도 사라지기 때문이다.
          if (!ready) await prepare();
          ready = true;
          await runOnce();
        } catch (error) {
          ready = false;
          onError(error, "could not save calls, retrying");
          await sleep(RETRY_DELAY_MS, undefined, { signal }).catch(() => {});
        }
      }
    },
  };
}

function toRow([id, fields]: Entry) {
  const call = JSON.parse(fields[fields.indexOf("data") + 1] ?? "") as CallRecord;
  return {
    id,
    at: call.at,
    client: call.client,
    model: call.model,
    stream: call.stream,
    status: call.status,
    completed: call.completed,
    cache: call.cache,
    prompt_tokens: call.promptTokens,
    completion_tokens: call.completionTokens,
    cost_usd: call.costNanoUsd === null ? null : call.costNanoUsd / NANO_PER_USD,
    latency_ms: call.latencyMs,
    provider: call.provider,
    upstream_model: call.upstreamModel,
    failed_providers: call.failedProviders,
  };
}

/** 다시 시도해도 똑같이 실패하는 오류인지. DB 연결 오류 등은 나중에 다시 시도한다. */
function isBadData(error: unknown): boolean {
  if (error instanceof SyntaxError) return true;
  // PostgreSQL 오류 분류 22는 잘못된 값, 23은 제약 조건 위반이다.
  return /^2[23]/.test(String((error as { code?: unknown } | null)?.code ?? ""));
}
