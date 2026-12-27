export type BodyErrorCode = "invalid_request" | "payload_too_large";

export type ReadTextBodyResult =
  | { ok: true; text: string }
  | { ok: false; code: BodyErrorCode };

export type ContentLengthCheck =
  | { ok: true }
  | { ok: false; code: BodyErrorCode };

// Content-Length is a single non-negative decimal integer. Reject malformed
// or oversized values before reading the body so a crafted header cannot turn
// into NaN comparisons or bypass the byte cap.
export function checkContentLength(
  value: string | null,
  maxBytes: number,
): ContentLengthCheck {
  if (value === null) return { ok: true };
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, code: "invalid_request" };
  }
  const declared = Number(trimmed);
  if (!Number.isSafeInteger(declared) || declared > maxBytes) {
    return { ok: false, code: "payload_too_large" };
  }
  return { ok: true };
}

// Read a raw request body with a hard byte limit so chunked requests cannot
// bypass the Content-Length check in app.ts. Returns the exact UTF-8 text for
// HMAC verification and rejects malformed headers or invalid UTF-8.
export async function readTextBody(
  request: Request,
  maxBytes: number,
): Promise<ReadTextBodyResult> {
  const contentLength = checkContentLength(
    request.headers.get("content-length"),
    maxBytes,
  );
  if (!contentLength.ok) {
    return { ok: false, code: contentLength.code };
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
  try {
    return {
      ok: true,
      text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    };
  } catch {
    return { ok: false, code: "invalid_request" };
  }
}
