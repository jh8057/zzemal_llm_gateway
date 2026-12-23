import { startFakeAi } from "./server.js";

const fakeAi = await startFakeAi({
  port: Number(process.env.FAKE_AI_PORT ?? 9090),
  latencyMs: Number(process.env.FAKE_AI_LATENCY_MS ?? 200),
  chunkDelayMs: Number(process.env.FAKE_AI_CHUNK_DELAY_MS ?? 50),
});
console.log(`fake AI server listening on ${fakeAi.baseUrl}`);
