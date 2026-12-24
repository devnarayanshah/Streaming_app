export type ReadTextBodyResult =
  | { ok: true; text: string }
  | { ok: false; code: "invalid_request" | "payload_too_large" };

// Read a raw request body with a hard byte limit so chunked requests cannot
// bypass the Content-Length check in app.ts. Returns the exact bytes decoded as
// UTF-8 so an HMAC can be verified over the body as sent.
export async function readTextBody(
  request: Request,
  maxBytes: number,
): Promise<ReadTextBodyResult> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, code: "payload_too_large" };
    }
  }
  if (!request.body) {
    return { ok: true, text: "" };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, code: "payload_too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, code: "invalid_request" };
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(bytes) };
}
