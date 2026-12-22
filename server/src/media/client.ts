import { z } from "zod";

export type MediaPathState = {
  name: string;
  ready: boolean;
};

export interface MediaApi {
  listPaths(): Promise<MediaPathState[]>;
}

const mediaPathSchema = z
  .object({
    name: z.string().min(1),
    available: z.boolean().optional(),
    ready: z.boolean().optional(),
    online: z.boolean().optional(),
  })
  .loose();

const mediaPathsResponseSchema = z
  .object({
    items: z.array(mediaPathSchema),
  })
  .loose();

export function parseMediaPathsResponse(value: unknown): MediaPathState[] {
  const parsed = mediaPathsResponseSchema.parse(value);
  return parsed.items.map((item) => ({
    name: item.name,
    ready: item.available ?? item.ready ?? item.online ?? false,
  }));
}

export function createMediaApi(baseUrl: string, fetchImpl: typeof fetch = fetch): MediaApi {
  return {
    async listPaths() {
      const response = await fetchImpl(`${baseUrl}/v3/paths/list?itemsPerPage=1000`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) {
        throw new Error(`MediaMTX API returned ${response.status}`);
      }
      return parseMediaPathsResponse(await response.json());
    },
  };
}
