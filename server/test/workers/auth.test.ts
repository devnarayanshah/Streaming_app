import { describe, expect, test } from "bun:test";
import { authorizeWorkerRequest } from "../../src/workers/auth";

const expectedSecret = "s".repeat(32);

describe("authorizeWorkerRequest", () => {
  test("requires the exact shared secret", () => {
    expect(
      authorizeWorkerRequest({
        secret: null,
        remoteAddress: "127.0.0.1",
        expectedSecret,
      }),
    ).toBe(false);
    expect(
      authorizeWorkerRequest({
        secret: "wrong",
        remoteAddress: "127.0.0.1",
        expectedSecret,
      }),
    ).toBe(false);
    expect(
      authorizeWorkerRequest({
        secret: expectedSecret,
        remoteAddress: "127.0.0.1",
        expectedSecret,
      }),
    ).toBe(true);
  });

  test("rejects public peers even with a valid secret", () => {
    expect(
      authorizeWorkerRequest({
        secret: expectedSecret,
        remoteAddress: "203.0.113.10",
        expectedSecret,
      }),
    ).toBe(false);
    expect(
      authorizeWorkerRequest({
        secret: expectedSecret,
        remoteAddress: "172.18.0.4",
        expectedSecret,
      }),
    ).toBe(true);
  });

  test("rejects missing socket addresses on real servers, allows in-process tests", () => {
    expect(
      authorizeWorkerRequest({
        secret: expectedSecret,
        remoteAddress: null,
        expectedSecret,
      }),
    ).toBe(false);
    expect(
      authorizeWorkerRequest({
        secret: expectedSecret,
        remoteAddress: undefined,
        expectedSecret,
      }),
    ).toBe(true);
  });
});
