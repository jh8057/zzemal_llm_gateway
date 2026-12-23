import { hostname } from "node:os";
import { Pool } from "pg";
import { createCallWorker } from "./call-worker.js";
import { loadWorkerConfig } from "./config.js";
import { createRedis } from "./redis.js";

const config = loadWorkerConfig();
const redis = createRedis(config.redisUrl, undefined, {
  // 새 기록을 기다리는 명령은 1초 동안 답이 없는 것이 정상이다.
  commandTimeout: 5_000,
});
const db = new Pool({ connectionString: config.databaseUrl, connectionTimeoutMillis: 5_000 });

const logError = (error: unknown, message: string) => console.error(message, error);
redis.on("error", (error) => logError(error, "redis connection error"));
db.on("error", (error) => logError(error, "database connection error"));

const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());

console.log("call log worker started");
await createCallWorker({
  redis,
  db,
  consumer: `${hostname()}-${process.pid}`,
  onError: logError,
}).run(stop.signal);

redis.disconnect();
await db.end();
