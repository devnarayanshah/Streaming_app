export type IngestUrls = {
  rtmp: string;
  srt: string;
};

// MediaMTX SRT requires an action prefix in the stream ID: publish:<path>.
export function buildIngestUrls(
  publicIngest: { rtmp: string; srt: string },
  streamKey: string,
): IngestUrls {
  const path = `live/${encodeURIComponent(streamKey)}`;
  return {
    rtmp: `${publicIngest.rtmp}/${path}`,
    srt: `${publicIngest.srt}?streamid=publish:${path}`,
  };
}
