import { expect, it } from "vitest";
import { cacheKey } from "../src/cache.js";
import { question } from "./helpers.js";

it("AI 서버를 바꾸면 이전 서버의 답을 쓰지 않는다", () => {
  expect(cacheKey("http://a/v1", question())).not.toBe(cacheKey("http://b/v1", question()));
});

it("메시지 순서가 다르면 다른 질문이다", () => {
  const [a, b] = [{ role: "user", content: "a" }, { role: "user", content: "b" }];
  expect(cacheKey("http://a/v1", question({ messages: [a, b] }))).not.toBe(
    cacheKey("http://a/v1", question({ messages: [b, a] })),
  );
});
