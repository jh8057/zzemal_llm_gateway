import { startFakeAi } from "../fake-ai/server.js";

const latencyMs = Number(process.env.FAKE_AI_LATENCY_MS);
const chunkDelayMs = Number(process.env.FAKE_AI_CHUNK_DELAY_MS);
await startFakeAi({ port: Number(process.env.FAKE_AI_PORT), latencyMs, chunkDelayMs });
process.send?.("ready");
