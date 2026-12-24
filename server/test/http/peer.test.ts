import { describe, expect, test } from "bun:test";
import { isAllowedPrivatePeer, requestRemoteAddress } from "../../src/http/peer";

describe("private peer helpers", () => {
  test("allows private peers and rejects public or missing addresses", () => {
    expect(isAllowedPrivatePeer("127.0.0.1")).toBe(true);
    expect(isAllowedPrivatePeer("172.18.0.4")).toBe(true);
    expect(isAllowedPrivatePeer("::ffff:10.0.0.2")).toBe(true);
    expect(isAllowedPrivatePeer("203.0.113.10")).toBe(false);
    expect(isAllowedPrivatePeer(null)).toBe(false);
    expect(isAllowedPrivatePeer("")).toBe(false);
    expect(isAllowedPrivatePeer("media-dev")).toBe(false);
  });

  test("only treats in-process requests without a server as trusted test calls", () => {
    const request = new Request("http://localhost/internal/hooks/ingest");
    expect(isAllowedPrivatePeer(requestRemoteAddress(undefined, request))).toBe(true);
    expect(requestRemoteAddress({}, request)).toBeNull();
    expect(requestRemoteAddress({ requestIP: () => null }, request)).toBeNull();
    expect(
      requestRemoteAddress({ requestIP: () => ({ address: "172.18.0.2" }) }, request),
    ).toBe("172.18.0.2");
    expect(
      isAllowedPrivatePeer(
        requestRemoteAddress({ requestIP: () => ({ address: "198.51.100.4" }) }, request),
      ),
    ).toBe(false);
  });
});
