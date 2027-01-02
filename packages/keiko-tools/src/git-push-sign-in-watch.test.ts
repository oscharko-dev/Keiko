import { describe, expect, it } from "vitest";
import { createSignInWatch, withoutSignInTrace } from "./git-push-sign-in-watch.js";

const ASKED = "23:45:54.982183 http.c:804              <= Recv header: HTTP/1.1 401 Unauthorized\n";
const SENT = "23:45:55.100000 http.c:804              => Send header: Authorization: <redacted>\n";

function watched(...chunks: readonly string[]): boolean {
  const watch = createSignInWatch();
  chunks.forEach(watch.read);
  return watch.waiting();
}

describe("push sign-in watch", () => {
  it("waits after a 401 until a sign-in header is sent, across chunk borders", () => {
    expect(watched()).toBe(false);
    expect(watched(ASKED.slice(0, 40), ASKED.slice(40))).toBe(true);
    expect(watched(ASKED, SENT)).toBe(false);
    expect(watched(ASKED, SENT.replace("Authorization", "authorization"))).toBe(false);
    expect(watched(ASKED.replace("HTTP/1.1", "HTTP/2"))).toBe(true);
  });

  it("does not take other output for the server asking", () => {
    expect(watched("remote: HTTP/1.1 401 in a message\n")).toBe(false);
    expect(watched(ASKED.replace("401", "407"))).toBe(false);
  });

  it("removes trace lines and keeps everything Git says to the person", () => {
    const info = "23:45:54.9 is not a trace line\n";
    const trace = "23:45:54.981597 http.c:804   == Info: Connection refused\n";
    expect(withoutSignInTrace(`a\n${trace}${info}Writing objects: 50%\r${trace}fatal: x\n`)).toBe(
      `a\n${info}Writing objects: 50%\rfatal: x\n`,
    );
  });
});
