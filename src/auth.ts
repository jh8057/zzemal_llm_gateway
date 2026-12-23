import { createHash } from "node:crypto";
import type { ClientKey } from "./config.js";
import { GatewayError } from "./errors.js";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

/** Authorization 헤더를 확인해 키의 이름을 돌려주는 함수를 만든다. */
export function createAuthenticator(clientKeys: ClientKey[]) {
  // 해시로 찾으므로 비교 시간으로 키를 추측할 수 없다.
  const nameByDigest = new Map(clientKeys.map(({ name, key }) => [digest(key), name]));

  return (authorization: string | undefined): string => {
    const key = /^Bearer\s+(\S+)$/i.exec(authorization ?? "")?.[1];
    const name = key && nameByDigest.get(digest(key));
    if (!name) {
      throw new GatewayError(
        401,
        "authentication_error",
        "invalid_api_key",
        "Missing or invalid gateway API key",
      );
    }
    return name;
  };
}
