import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createRedis } from "../src/redis.js";

// src/server.ts와 같은 구성이다. 부하 테스트의 기록이 실제 기록과 섞이지 않도록
// Redis 키의 접두어만 따로 받는다.
const config = loadConfig();
const redis = createRedis(config.redisUrl, process.env.LOADTEST_KEY_PREFIX);
const app = buildApp({ config, redis, logger: true });
await app.listen({ host: "127.0.0.1", port: config.port });
process.send?.("ready");
