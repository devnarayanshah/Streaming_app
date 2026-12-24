import { isPrivateIp } from "../ingest/auth";
import { secretsEqual } from "../http/secret";

export type WorkerRequestAuth = {
  secret: string | null;
  remoteAddress: string | null | undefined;
  expectedSecret: string;
};

// Worker hooks require both the shared secret header and a private-network
// peer. `remoteAddress === undefined` only happens for in-process app.handle()
// calls in tests; a real Bun request without a socket address is rejected.
export function authorizeWorkerRequest({
  secret,
  remoteAddress,
  expectedSecret,
}: WorkerRequestAuth): boolean {
  if (!secretsEqual(secret, expectedSecret)) return false;
  if (remoteAddress === undefined) return true;
  if (!remoteAddress) return false;
  return isPrivateIp(remoteAddress);
}
