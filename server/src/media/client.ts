import { z } from "zod";

export type MediaPathState = {
  name: string;
  ready: boolean;
  inboundBytes: number | null;
};

export interface MediaApi {
  listPaths(): Promise<MediaPathState[]>;
}

export type PublisherKickResult = {
  matched: number;
  kicked: number;
  failed: number;
};

export interface MediaPublisherKicker {
  kickPublishers(mediaPath: string): Promise<PublisherKickResult>;
}

const mediaPathSchema = z
  .object({
    name: z.string().min(1),
    available: z.boolean().optional(),
    ready: z.boolean().optional(),
    online: z.boolean().optional(),
    inboundBytes: z.number().int().nonnegative().nullish(),
    bytesReceived: z.number().int().nonnegative().nullish(),
  })
  .loose();

const mediaPathsResponseSchema = z
  .object({
    items: z.array(mediaPathSchema),
    pageCount: z.number().int().nonnegative().optional(),
  })
  .loose();

function toMediaPathState(
  item: z.infer<typeof mediaPathSchema>,
): MediaPathState {
  return {
    name: item.name,
    ready: item.available ?? item.ready ?? item.online ?? false,
    inboundBytes: item.inboundBytes ?? item.bytesReceived ?? null,
  };
}

export function parseMediaPathsResponse(value: unknown): MediaPathState[] {
  const parsed = mediaPathsResponseSchema.parse(value);
  return parsed.items.map(toMediaPathState);
}

const connectionSchema = z
  .object({
    id: z.string().min(1),
    path: z.string(),
    state: z.string(),
  })
  .loose();

const connectionListSchema = z
  .object({
    items: z.array(connectionSchema),
    pageCount: z.number().int().nonnegative().optional(),
  })
  .loose();

type MediaConnection = z.infer<typeof connectionSchema>;
type PublishProtocol = "rtmp" | "srt";

const CONNECTIONS_PAGE_SIZE = 1000;
const PATHS_PAGE_SIZE = 1000;
const MAX_CONNECTION_PAGES = 100;
const MAX_PATH_PAGES = 100;
const API_TIMEOUT_MS = 3000;

export function createMediaApi(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
): MediaApi & MediaPublisherKicker {
  async function request(url: string, method: "GET" | "POST" = "GET"): Promise<Response> {
    return fetchImpl(url, {
      method,
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
  }

  async function listPublishConnections(protocol: PublishProtocol): Promise<MediaConnection[]> {
    const connections: MediaConnection[] = [];
    for (let page = 0; page < MAX_CONNECTION_PAGES; page += 1) {
      const response = await request(
        `${baseUrl}/v3/${protocol}/conns/list?page=${page}&itemsPerPage=${CONNECTIONS_PAGE_SIZE}`,
      );
      if (!response.ok) {
        throw new Error(`MediaMTX API returned ${response.status}`);
      }

      let parsed: z.infer<typeof connectionListSchema>;
      try {
        parsed = connectionListSchema.parse(await response.json());
      } catch {
        throw new Error("MediaMTX API returned invalid response");
      }

      connections.push(...parsed.items);
      if (parsed.pageCount !== undefined) {
        if (page + 1 >= parsed.pageCount) return connections;
      } else if (parsed.items.length < CONNECTIONS_PAGE_SIZE) {
        return connections;
      }
    }

    throw new Error("MediaMTX API pagination limit exceeded");
  }

  async function kickConnection(
    protocol: PublishProtocol,
    id: string,
  ): Promise<"kicked" | "gone" | "failed"> {
    try {
      const response = await request(
        `${baseUrl}/v3/${protocol}/conns/kick/${encodeURIComponent(id)}`,
        "POST",
      );
      // The connection can disappear between listing and kicking; that is a
      // successful revocation because the publisher is already gone.
      if (response.status === 404) return "gone";
      if (response.ok) return "kicked";
      return "failed";
    } catch {
      return "failed";
    }
  }

  return {
    async listPaths() {
      const paths: MediaPathState[] = [];
      for (let page = 0; page < MAX_PATH_PAGES; page += 1) {
        const response = await request(
          `${baseUrl}/v3/paths/list?page=${page}&itemsPerPage=${PATHS_PAGE_SIZE}`,
        );
        if (!response.ok) {
          throw new Error(`MediaMTX API returned ${response.status}`);
        }

        let parsed: z.infer<typeof mediaPathsResponseSchema>;
        try {
          parsed = mediaPathsResponseSchema.parse(await response.json());
        } catch {
          // Never echo response content: path names include the stream key.
          throw new Error("MediaMTX API returned invalid response");
        }

        paths.push(...parsed.items.map(toMediaPathState));
        if (parsed.pageCount !== undefined) {
          if (page + 1 >= parsed.pageCount) return paths;
        } else if (parsed.items.length < PATHS_PAGE_SIZE) {
          return paths;
        }
      }

      throw new Error("MediaMTX API pagination limit exceeded");
    },

    async kickPublishers(mediaPath: string) {
      const result: PublisherKickResult = { matched: 0, kicked: 0, failed: 0 };
      const seen = new Set<string>();
      let listFailure: Error | null = null;

      for (const protocol of ["rtmp", "srt"] as const) {
        let connections: MediaConnection[];
        try {
          connections = await listPublishConnections(protocol);
        } catch (error) {
          listFailure ??= error instanceof Error
            ? error
            : new Error("MediaMTX API request failed");
          // Still try the other ingest protocol so one listing failure does
          // not leave a publisher connected elsewhere.
          continue;
        }

        for (const connection of connections) {
          if (connection.state !== "publish" || connection.path !== mediaPath) continue;
          const dedupeKey = `${protocol}:${connection.id}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);

          result.matched += 1;
          const outcome = await kickConnection(protocol, connection.id);
          if (outcome === "kicked") {
            result.kicked += 1;
          } else if (outcome === "failed") {
            result.failed += 1;
          }
        }
      }

      if (listFailure) throw listFailure;
      return result;
    },
  };
}
