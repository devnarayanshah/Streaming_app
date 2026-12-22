import {
  cacheControlFor,
  contentTypeFor,
  parseHlsRequest,
  parseRangeHeader,
  resolveHlsFilePath,
  validateMediaPath,
} from "./hls";

export type HandlerOptions = {
  hlsRoot: string;
  corsOrigins: string[];
  getMediaPath: (sessionId: string) => Promise<string | null>;
};

function corsHeaders(origin: string | null, allowedOrigins: string[]): Record<string, string> {
  if (!origin || !allowedOrigins.includes(origin)) return {};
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

    let mediaPath: string | null;
    try {
      mediaPath = validateMediaPath(await options.getMediaPath(parsed.sessionId));
    } catch {
      return noStoreResponse(503, "Service unavailable", cors);
    }
    if (!mediaPath) {
      return noStoreResponse(404, "Not found", cors);
    }

    const filePath = resolveHlsFilePath(options.hlsRoot, mediaPath, parsed.file);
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
      "cache-control": cacheControlFor(parsed.file),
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
