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

export type HandlerOptions = {
  hlsRoot: string;
  corsOrigins: string[];
  getMediaPath: (sessionId: string) => Promise<string | null>;
  getOutputPath?: (sessionId: string) => Promise<string | null>;
};

function corsHeaders(origin: string | null, allowedOrigins: string[]): Record<string, string> {
  // CORS headers depend on the request Origin, so every response (including
  // disallowed/no-Origin responses and cacheable segments) must Vary: Origin
  // to keep shared caches from serving one origin's headers to another.
  if (!origin || !allowedOrigins.includes(origin)) return { vary: "Origin" };
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-credentials": "true",
    "access-control-expose-headers": "Content-Length, Content-Range, Accept-Ranges",
    vary: "Origin",
  };
}

function noStoreResponse(
  status: number,
  body: string | null,
  cors: Record<string, string>,
): Response {
  return new Response(body, {
    status,
    headers: { ...cors, "cache-control": "no-store" },
  });
}

export function createHandler(
  options: HandlerOptions,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url);
    const cors = corsHeaders(request.headers.get("origin"), options.corsOrigins);

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          ...(cors["access-control-allow-origin"]
            ? {
                "access-control-allow-methods": "GET, HEAD, OPTIONS",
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
      "cache-control": cacheControlFor(parsed.file, { workerOutput }),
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
