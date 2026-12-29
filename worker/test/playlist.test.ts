import { describe, expect, test } from "bun:test";
import type { Rendition } from "../src/media/ladder";
import {
  buildMasterPlaylist,
  extractReferencedRuns,
  isSafeVariantMediaFile,
  isVariantPlaylistPlayable,
  parseVariantPlaylist,
} from "../src/media/playlist";

function rendition(index: number, overrides: Partial<Rendition> = {}): Rendition {
  const widths = [1280, 854, 640];
  const heights = [720, 480, 360];
  return {
    index,
    name: `v${index}`,
    width: widths[index] ?? 640,
    height: heights[index] ?? 360,
    fps: index === 0 ? 60 : 30,
    videoBitrateKbps: 3000 / (index + 1),
    audioBitrateKbps: 128,
    maxRateKbps: 3300 / (index + 1),
    bufferSizeKbps: 6000 / (index + 1),
    gopFrames: 120,
    level: 40,
    avcCodec: "avc1.640028",
    audioCodec: "mp4a.40.2",
    codecs: "avc1.640028,mp4a.40.2",
    bandwidth: 3_428_000,
    averageBandwidth: 3_128_000,
    resolution: "1280x720",
    ...overrides,
  };
}

describe("parseVariantPlaylist", () => {
  const playlist = [
    "#EXTM3U",
    "#EXT-X-VERSION:7",
    "#EXT-X-TARGETDURATION:2",
    "#EXT-X-MEDIA-SEQUENCE:12",
    "#EXT-X-INDEPENDENT-SEGMENTS",
    '#EXT-X-MAP:URI="init_0.mp4"',
    "#EXTINF:2.000000,",
    "seg_000012.m4s",
    "#EXTINF:1.500000,",
    "seg_000013.m4s",
  ].join("\r\n");

  test("parses live variant playlists with init map and media sequence", () => {
    expect(parseVariantPlaylist(playlist)).toEqual({
      mediaSequence: 12,
      targetDurationSeconds: 2,
      mapUri: "init_0.mp4",
      segments: [
        { uri: "seg_000012.m4s", durationSeconds: 2 },
        { uri: "seg_000013.m4s", durationSeconds: 1.5 },
      ],
      hasEndList: false,
    });

    const ended = parseVariantPlaylist(`${playlist}\n#EXT-X-ENDLIST\n`);
    expect(ended?.hasEndList).toBe(true);
  });

  test("accepts quoted and unquoted EXT-X-MAP URIs", () => {
    expect(
      parseVariantPlaylist(
        "#EXTM3U\n#EXT-X-MAP:URI=init.mp4\n#EXTINF:2,\nseg_000000.m4s\n",
      )?.mapUri,
    ).toBe("init.mp4");
    expect(
      parseVariantPlaylist(
        '#EXTM3U\n#EXT-X-MAP:BYTERANGE="1@0",URI="init.mp4"\n#EXTINF:2,\nseg_000000.m4s\n',
      )?.mapUri,
    ).toBe("init.mp4");
  });

  test("rejects invalid playlists, paths, and map URIs", () => {
    expect(parseVariantPlaylist("not a playlist")).toBeNull();
    expect(
      parseVariantPlaylist(
        "#EXTM3U\n#EXT-X-MAP:URI=\"../init.mp4\"\n#EXTINF:2,\nseg_000000.m4s\n",
      ),
    ).toBeNull();
    expect(
      parseVariantPlaylist(
        "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:2,\n../seg_000000.m4s\n",
      ),
    ).toBeNull();
    expect(
      parseVariantPlaylist(
        "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:abc\n#EXTINF:2,\nseg_000000.m4s\n",
      ),
    ).toBeNull();
    expect(
      parseVariantPlaylist(
        "#EXTM3U\n#EXT-X-TARGETDURATION:0\n#EXTINF:2,\nseg_000000.m4s\n",
      ),
    ).toBeNull();
  });

  test("rejects media segments without one matching EXTINF and malformed target durations", () => {
    const invalidPlaylists = [
      // Segment without a preceding EXTINF.
      "#EXTM3U\n#EXTINF:2,\nseg_000000.m4s\nseg_000001.m4s\n",
      "#EXTM3U\nseg_000000.m4s\n",
      // Dangling EXTINF without a segment.
      "#EXTM3U\n#EXTINF:2,\n",
      // Duplicate EXTINF before one segment.
      "#EXTM3U\n#EXTINF:2,\n#EXTINF:2,\nseg_000000.m4s\n",
      // Missing comma or empty duration.
      "#EXTM3U\n#EXTINF:2\nseg_000000.m4s\n",
      "#EXTM3U\n#EXTINF:,\nseg_000000.m4s\n",
      // Non-numeric, non-positive, and non-finite durations.
      "#EXTM3U\n#EXTINF:abc,\nseg_000000.m4s\n",
      "#EXTM3U\n#EXTINF:-1,\nseg_000000.m4s\n",
      "#EXTM3U\n#EXTINF:0,\nseg_000000.m4s\n",
      "#EXTM3U\n#EXTINF:1e3,\nseg_000000.m4s\n",
      // Target duration must be a positive decimal integer.
      "#EXTM3U\n#EXT-X-TARGETDURATION:2.5\n#EXTINF:2,\nseg_000000.m4s\n",
      "#EXTM3U\n#EXT-X-TARGETDURATION:2.0\n#EXTINF:2,\nseg_000000.m4s\n",
      "#EXTM3U\n#EXT-X-TARGETDURATION:2s\n#EXTINF:2,\nseg_000000.m4s\n",
    ];
    for (const playlist of invalidPlaylists) {
      expect(parseVariantPlaylist(playlist)).toBeNull();
    }

    expect(
      parseVariantPlaylist(
        "#EXTM3U\n#EXTINF:2,segment title with comma\nseg_000000.m4s\n",
      )?.segments,
    ).toEqual([{ uri: "seg_000000.m4s", durationSeconds: 2 }]);
  });

  test("recognizes safe media filenames", () => {
    expect(isSafeVariantMediaFile("seg_000001.m4s")).toBe(true);
    expect(isSafeVariantMediaFile("init_0.mp4")).toBe(true);
    expect(isSafeVariantMediaFile("part.ts")).toBe(true);
    expect(isSafeVariantMediaFile(".hidden.m4s")).toBe(false);
    expect(isSafeVariantMediaFile("seg..m4s")).toBe(false);
    expect(isSafeVariantMediaFile("index.m3u8")).toBe(false);
    expect(isSafeVariantMediaFile("sub/seg.m4s")).toBe(false);
    expect(isSafeVariantMediaFile("seg.txt")).toBe(false);
  });

  test("requires an init map and all referenced segments to exist", () => {
    const parsed = parseVariantPlaylist(playlist)!;
    const files = new Set(["init_0.mp4", "seg_000012.m4s", "seg_000013.m4s"]);
    expect(isVariantPlaylistPlayable(parsed, (uri) => files.has(uri))).toBe(true);
    expect(
      isVariantPlaylistPlayable(parsed, (uri) =>
        files.has(uri) && uri !== "seg_000013.m4s",
      ),
    ).toBe(false);
    expect(
      isVariantPlaylistPlayable(parsed, (uri) =>
        files.has(uri) && uri !== "init_0.mp4",
      ),
    ).toBe(false);
    expect(
      isVariantPlaylistPlayable(
        { ...parsed, mapUri: null },
        () => true,
      ),
    ).toBe(false);
    expect(
      isVariantPlaylistPlayable(
        { ...parsed, segments: [] },
        () => true,
      ),
    ).toBe(false);
  });
});

describe("buildMasterPlaylist", () => {
  test("includes only ready variants in index order with full metadata", () => {
    const renditions = [rendition(0), rendition(1), rendition(2)];
    const master = buildMasterPlaylist({
      run: 3,
      renditions,
      readyVariants: [2, 0],
    });
    expect(master).toBe(
      [
        "#EXTM3U",
        "#EXT-X-VERSION:7",
        "#EXT-X-INDEPENDENT-SEGMENTS",
        '#EXT-X-STREAM-INF:BANDWIDTH=3428000,AVERAGE-BANDWIDTH=3128000,RESOLUTION=1280x720,FRAME-RATE=60.000,CODECS="avc1.640028,mp4a.40.2"',
        "3/0/index.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=3428000,AVERAGE-BANDWIDTH=3128000,RESOLUTION=640x360,FRAME-RATE=30.000,CODECS="avc1.640028,mp4a.40.2"',
        "3/2/index.m3u8",
        "",
      ].join("\n"),
    );
  });

  test("rejects empty readiness and invalid run numbers", () => {
    expect(() =>
      buildMasterPlaylist({ run: 1, renditions: [rendition(0)], readyVariants: [] }),
    ).toThrow(/no ready renditions/);
    expect(() =>
      buildMasterPlaylist({ run: 0, renditions: [rendition(0)], readyVariants: [0] }),
    ).toThrow(/invalid worker run/);
  });

  test("extracts referenced runs from the master", () => {
    const master = buildMasterPlaylist({
      run: 7,
      renditions: [rendition(0), rendition(1)],
      readyVariants: [0, 1],
    });
    expect([...extractReferencedRuns(master)]).toEqual([7]);
    expect([...extractReferencedRuns("")]).toEqual([]);
    expect([...extractReferencedRuns(`${master}12/0/index.m3u8\n`)]).toEqual([
      7, 12,
    ]);
    expect([...extractReferencedRuns("0/0/index.m3u8\n1/a/index.m3u8\n")]).toEqual(
      [],
    );
  });
});
