import { afterEach, expect, it } from "vitest";
import { startGateway } from "./helpers.js";

let gateway: Awaited<ReturnType<typeof startGateway>>;
afterEach(() => gateway.close());

it("Redis에 연결되면 준비 상태로 응답한다", async () => {
  gateway = await startGateway();
  expect((await fetch(`${gateway.url}/readyz`)).status).toBe(200);
});

it("Redis가 없으면 준비 안 됨(503), 프로세스 자체는 살아 있음(200)", async () => {
  gateway = await startGateway({ redisUrl: "redis://127.0.0.1:1" });
  expect((await fetch(`${gateway.url}/readyz`)).status).toBe(503);
  expect((await fetch(`${gateway.url}/healthz`)).status).toBe(200);
});
