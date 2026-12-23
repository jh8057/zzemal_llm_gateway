import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createRedis } from "./redis.js";

const config = loadConfig();
const redis = createRedis(config.redisUrl);
const app = buildApp({ config, redis, logger: true });

redis.on("error", (error) => app.log.warn({ err: error }, "redis connection error"));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    await app.close();
    redis.disconnect();
  });
}

await app.listen({ host: "0.0.0.0", port: config.port });
