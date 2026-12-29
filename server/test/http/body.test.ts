import { describe, expect, test } from "bun:test";
import { checkContentLength, readTextBody } from "../../src/http/body";

describe("request body helpers", () => {
  test("accepts missing, whitespace-padded, and exact-limit Content-Length values", () => {
    expect(checkContentLength(null, 16)).toEqual({ ok: true });
    expect(checkContentLength(" 16 ", 16)).toEqual({ ok: true });
    expect(checkContentLength("0", 16)).toEqual({ ok: true });
  });

  test("rejects malformed and oversized Content-Length values", () => {
    for (const value of ["", "abc", "-1", "1.5", "+2", "1e3", "1, 2"]) {
      expect(checkContentLength(value, 16)).toEqual({
        ok: false,
        code: "invalid_request",
      });
    }
    expect(checkContentLength("17", 16)).toEqual({
      ok: false,
      code: "payload_too_large",
    });
    expect(checkContentLength("9".repeat(400), 16)).toEqual({
      ok: false,
      code: "payload_too_large",
    });
  });

  test("reads exact text within the byte limit", async () => {
    const request = new Request("http://localhost/body", {
      method: "POST",
      body: JSON.stringify({ ok: true }),
    });
    expect(await readTextBody(request, 64)).toEqual({
      ok: true,
      text: '{"ok":true}',
    });
  });

  test("rejects invalid UTF-8 and malformed Content-Length before routing", async () => {
    const invalidUtf8 = new Request("http://localhost/body", {
      method: "POST",
      body: new Uint8Array([0xc3, 0x28]),
    });
    expect(await readTextBody(invalidUtf8, 64)).toEqual({
      ok: false,
      code: "invalid_request",
    });

    const malformedHeader = new Request("http://localhost/body", {
      method: "POST",
      headers: { "content-length": "not-a-number" },
      body: "{}",
    });
    expect(await readTextBody(malformedHeader, 64)).toEqual({
      ok: false,
      code: "invalid_request",
    });
  });

  test("rejects bodies over the limit even without a usable Content-Length", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(8));
        controller.enqueue(new Uint8Array(8));
        controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    });
    const request = new Request("http://localhost/body", {
      method: "POST",
      body: stream,
    });
    expect(await readTextBody(request, 16)).toEqual({
      ok: false,
      code: "payload_too_large",
    });
  });
});
