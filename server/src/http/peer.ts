import { isPrivateIp } from "../ingest/auth";

type RequestIpServer = {
  requestIP?: (request: Request) => { address?: string } | null;
};

// `undefined` only occurs for in-process app.handle() calls in tests; a real
// Bun request without a socket address is treated as untrusted.
export function requestRemoteAddress(
  server: unknown,
  request: Request,
): string | null | undefined {
  if (!server) return undefined;
  const ipServer = server as RequestIpServer;
  const address = ipServer.requestIP?.(request)?.address;
  return address ?? null;
}

export function isAllowedPrivatePeer(
  remoteAddress: string | null | undefined,
): boolean {
  if (remoteAddress === undefined) return true;
  if (!remoteAddress) return false;
  return isPrivateIp(remoteAddress);
}
