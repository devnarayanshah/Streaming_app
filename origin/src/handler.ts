import {
  cacheControlFor,
  contentTypeFor,
  extractMasterRuns,
  parseHlsRequest,
  parseRangeHeader,
  resolveHlsFilePath,
  resolveWorkerHlsFilePath,
  validateMediaPath,
  validateWorkerOutputPath,
  workerRunFromFilePath,
} from "./hls";
import {
  buildPlaybackCookie,
  isRequestAuthorized,
  parsePlaybackTokenPath,
  verifyPlaybackToken,
  type PlaybackAuthOptions,
} from "./playback-auth";

const MAX_TOKEN_BODY_BYTES = 4096;

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
} as const;

export type HandlerOptions = {
  hlsRoot: string;
  corsOrigins: string[];
  getMediaPath: (sessionId: string) => Promise<string | null>;
  getOutputPath?: (sessionId: string) => Promise<string | null>;
  playbackAuth?: PlaybackAuthOptions;
};

function baseResponseHeaders(
  origin: string | null,
  allowedOrigins: string[],
): Record<string, string> {
  // CORS headers depend on the request Origin, so every response (including
  // disallowed/no-Origin responses and cacheable segments) must Vary: Origin
  // to keep shared caches from serving one origin's headers to another.
  const base: Record<string, string> = { ...SECURITY_HEADERS, vary: "Origin" };
  if (!origin || !allowedOrigins.includes(origin)) return base;
  return {
    ...base,
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
    "access-control-expose-headers": "Content-Length, Content-Range, Accept-Ranges",
  };
}

function noStoreResponse(
  status: number,
  body: string | null,
  cors: Record<string, string>,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: { ...cors, ...extraHeaders, "cache-control": "no-store" },
  });
}

type LimitedBodyResult =
  | { ok: true; text: string }
  | { ok: false; tooLarge?: boolean };

async function readBodyLimited(
  request: Request,
  maxBytes: number,
): Promise<LimitedBodyResult> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const trimmed = contentLength.trim();
    if (!/^\d+$/.test(trimmed)) return { ok: false };
    const length = Number(trimmed);
    if (!Number.isSafeInteger(length)) return { ok: false };
    if (length > maxBytes) return { ok: false, tooLarge: true };
  }
  if (!request.body) return { ok: true, text: "" };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, tooLarge: true };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false };
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return {
      ok: true,
      text: new TextDecoder("utf-8", { fatal: true }).decode(merged),
    };
  } catch {
    return { ok: false };
  }
}

async function handlePlaybackTokenExchange({
  request,
  sessionId,
  options,
  cors,
}: {
  request: Request;
  sessionId: string;
  options: HandlerOptions;
  cors: Record<string, string>;
}): Promise<Response> {
  const auth = options.playbackAuth;
  if (!auth) {
    return noStoreResponse(404, "Not found", cors);
  }

  // A token is bearer proof, but still do not hand cookies to a disallowed
  // browser origin if one is supplied.
  const origin = request.headers.get("origin");
  if (origin && !options.corsOrigins.includes(origin)) {
    return noStoreResponse(403, "Forbidden", cors);
  }

  const body = await readBodyLimited(request, MAX_TOKEN_BODY_BYTES);
  if (!body.ok) {
    return body.tooLarge
      ? noStoreResponse(413, "Payload too large", cors)
      : noStoreResponse(400, "Bad request", cors);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body.text);
  } catch {
    return noStoreResponse(400, "Bad request", cors);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return noStoreResponse(400, "Bad request", cors);
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 1 || keys[0] !== "token" || typeof record.token !== "string") {
    return noStoreResponse(400, "Bad request", cors);
  }

  const nowMs = (auth.now ?? Date.now)();
  const verified = verifyPlaybackToken({
    token: record.token,
    secret: auth.secret,
    sessionId,
    nowMs,
  });
  if (!verified.ok) {
    return noStoreResponse(403, "Forbidden", cors);
  }

  const maxAgeSeconds = verified.expiresAtSeconds - Math.floor(nowMs / 1000);
  if (maxAgeSeconds <= 0) {
    return noStoreResponse(403, "Forbidden", cors);
  }

  const cookie = buildPlaybackCookie({
    sessionId,
    token: record.token,
    maxAgeSeconds,
    sameSite: auth.cookieSameSite,
    secure: auth.cookieSecure,
  });
  return new Response(null, {
    status: 204,
    headers: {
      ...cors,
      "cache-control": "no-store",
      "set-cookie": cookie,
    },
  });
}

export function createHandler(
  options: HandlerOptions,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url);
    const cors = baseResponseHeaders(request.headers.get("origin"), options.corsOrigins);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          ...(cors["access-control-allow-origin"]
            ? {
                "access-control-allow-methods": "GET, HEAD, POST, OPTIONS",
                "access-control-allow-headers": "Range, Content-Type",
                "access-control-max-age": "600",
              }
            : {}),
        },
      });
    }

    if (url.pathname === "/health") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method not allowed", {
          status: 405,
          headers: { ...cors, allow: "GET, HEAD, OPTIONS", "cache-control": "no-store" },
        });
      }
      if (request.method === "HEAD") {
        return new Response(null, { status: 200, headers: cors });
      }
      return Response.json({ status: "ok" }, { headers: cors });
    }

    const tokenSessionId = parsePlaybackTokenPath(url.pathname);
    if (tokenSessionId) {
      if (request.method !== "POST") {
        return noStoreResponse(405, "Method not allowed", cors, {
          allow: "POST, OPTIONS",
        });
      }
      return handlePlaybackTokenExchange({
        request,
        sessionId: tokenSessionId,
        options,
        cors,
      });
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", {
        status: 405,
        headers: { ...cors, allow: "GET, HEAD, OPTIONS", "cache-control": "no-store" },
      });
    }

    const parsed = parseHlsRequest(url.pathname);
    if (!parsed) {
      return noStoreResponse(404, "Not found", cors);
    }

    if (options.playbackAuth) {
      const nowMs = (options.playbackAuth.now ?? Date.now)();
      const authorized = isRequestAuthorized({
        cookies: request.headers.get("cookie"),
        secret: options.playbackAuth.secret,
        sessionId: parsed.sessionId,
        nowMs,
      });
      if (!authorized) {
        return noStoreResponse(403, "Forbidden", cors);
      }
    }

    // Worker output takes precedence once a valid output binding exists. The
    // binding is session-scoped and only contains `worker/<uuid>/<run>`.
    let filePath: string | null = null;
    let workerOutput = false;
    let outputLookupFailed = false;
    if (options.getOutputPath) {
      let outputValue: string | null;
      try {
        outputValue = await options.getOutputPath(parsed.sessionId);
      } catch {
        outputLookupFailed = true;
        outputValue = null;
      }
      const validOutput = validateWorkerOutputPath(parsed.sessionId, outputValue);
      if (validOutput) {
        // Worker runs are immutable once published. Serve nested files only
        // from the bound run, or from the run currently referenced by the
        // atomic master during the brief master-swap/binding-CAS transition.
        if (parsed.file.includes("/")) {
          const requestedRun = workerRunFromFilePath(parsed.file);
          if (requestedRun === null) {
            return noStoreResponse(404, "Not found", cors);
          }
          if (requestedRun !== validOutput.run) {
            const masterPath = resolveWorkerHlsFilePath(
              options.hlsRoot,
              parsed.sessionId,
              "master.m3u8",
            );
            if (!masterPath) {
              return noStoreResponse(404, "Not found", cors);
            }
            const masterFile = Bun.file(masterPath);
            if (!(await masterFile.exists())) {
              return noStoreResponse(404, "Not found", cors);
            }
            const masterText = await masterFile.text().catch(() => null);
            if (!masterText || !extractMasterRuns(masterText).has(requestedRun)) {
              return noStoreResponse(404, "Not found", cors);
            }
          }
        }
        filePath = resolveWorkerHlsFilePath(options.hlsRoot, parsed.sessionId, parsed.file);
        if (!filePath) {
          return noStoreResponse(404, "Not found", cors);
        }
        workerOutput = true;
      }
    }

    if (!workerOutput) {
      let mediaPath: string | null = null;
      let mediaLookupFailed = false;
      try {
        mediaPath = validateMediaPath(await options.getMediaPath(parsed.sessionId));
      } catch {
        mediaLookupFailed = true;
      }
      if (!mediaPath) {
        if (outputLookupFailed || mediaLookupFailed) {
          return noStoreResponse(503, "Service unavailable", cors);
        }
        return noStoreResponse(404, "Not found", cors);
      }
      // Phase 1 MediaMTX output is flat (`/<file>`); reject nested worker
      // paths rather than resolving them inside the ingest directory.
      if (parsed.file.includes("/")) {
        return noStoreResponse(404, "Not found", cors);
      }
      filePath = resolveHlsFilePath(options.hlsRoot, mediaPath, parsed.file);
      if (!filePath) {
        return noStoreResponse(404, "Not found", cors);
      }
    }

    if (!filePath) {
      return noStoreResponse(404, "Not found", cors);
    }

    const file = Bun.file(filePath);
    if (!(await file.exists())) {
      return noStoreResponse(404, "Not found", cors);
    }

    const size = file.size;
    const headers = new Headers({
      ...cors,
      "content-type": contentTypeFor(parsed.file),
      "cache-control": cacheControlFor(parsed.file, {
        workerOutput,
        authenticated: options.playbackAuth !== undefined,
      }),
      "accept-ranges": "bytes",
    });

    if (request.method === "HEAD") {
      headers.set("content-length", String(size));
      return new Response(null, { status: 200, headers });
    }

    const range = parseRangeHeader(request.headers.get("range"), size);
    if (range === "invalid") {
      headers.set("content-range", `bytes */${size}`);
      headers.set("cache-control", "no-store");
      return new Response(null, { status: 416, headers });
    }

    if (range) {
      const body = file.slice(range.start, range.end + 1);
      headers.set("content-length", String(range.end - range.start + 1));
      headers.set("content-range", `bytes ${range.start}-${range.end}/${size}`);
      return new Response(body, { status: 206, headers });
    }

    headers.set("content-length", String(size));
    return new Response(file, { status: 200, headers });
  };
}
