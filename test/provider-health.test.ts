import { beforeEach, expect, it } from "vitest";
import { createProviderHealth } from "../src/provider-health.js";

let time: number;
beforeEach(() => {
  time = 0;
});
const create = (cooldownMs = 1_000) => createProviderHealth(cooldownMs, () => time);
type ProviderHealth = ReturnType<typeof create>;

const fail = (health: ProviderHealth, times: number) => {
  for (let i = 0; i < times; i++) health.recordNoResponse("a");
};

it("세 번 이어서 응답이 없는 제공자만 건너뛴다", () => {
  const health = create();
  fail(health, 2);
  expect(health.tryAcquire("a")).toBe(true);
  fail(health, 1);
  expect(health.tryAcquire("a")).toBe(false);
  expect(health.tryAcquire("b")).toBe(true);
});

it("중간에 답이 오면 처음부터 다시 센다", () => {
  const health = create();
  fail(health, 2);
  health.recordResponse("a");
  fail(health, 2);
  expect(health.tryAcquire("a")).toBe(true);
});

it("쉬는 시간이 끝나면 하나만 보내 보고, 답이 오면 모두 보낸다", () => {
  const health = create();
  fail(health, 3);
  time = 1_000;
  expect([1, 2, 3].map(() => health.tryAcquire("a"))).toEqual([true, false, false]);
  health.recordResponse("a");
  expect([1, 2, 3].map(() => health.tryAcquire("a"))).toEqual([true, true, true]);
});

it("보내 본 요청이 실패하면 바로 다시 쉰다", () => {
  const health = create();
  fail(health, 3);
  time = 1_000;
  expect(health.tryAcquire("a")).toBe(true);
  time = 1_500;
  fail(health, 1);
  time = 2_400;
  expect(health.tryAcquire("a")).toBe(false);
  time = 2_500;
  expect(health.tryAcquire("a")).toBe(true);
});

it("보내 본 요청이 결과 없이 끝나도 다음 쉬는 시간 뒤에 다시 보내 본다", () => {
  const health = create();
  fail(health, 3);
  time = 1_000;
  expect(health.tryAcquire("a")).toBe(true);
  time = 2_000;
  expect(health.tryAcquire("a")).toBe(true);
});

it("시간이 0이면 건너뛰지 않는다", () => {
  const health = create(0);
  fail(health, 10);
  expect(health.tryAcquire("a")).toBe(true);
});
