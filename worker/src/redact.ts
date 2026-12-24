// FFmpeg stderr and argv can contain the ingest URL, which includes the
// stream key. Redact known secret substrings plus common URL/path shapes
// before any diagnostic leaves the worker.
export function redactSecrets(text: string, secrets: string[] = []): string {
  let output = text;

  for (const secret of [...secrets]
    .filter((value) => value.length >= 4)
    .sort((a, b) => b.length - a.length)) {
    output = output.split(secret).join("[redacted]");
  }

  output = output.replace(/live\/[A-Za-z0-9_-]{16,128}/g, "live/[redacted]");
  output = output.replace(/\/hls\/[A-Za-z0-9._/-]+/g, "/hls/[redacted]");
  output = output.replace(/rtsps?:\/\/[^\s"'<>]+/gi, (match) => {
    try {
      const url = new URL(match);
      return `${url.protocol}//${url.host}/[redacted]`;
    } catch {
      return "rtsp://[redacted]";
    }
  });
  output = output.replace(
    /([?&](?:secret|token|key|password|streamkey)=)[^&\s"'<>]+/gi,
    "$1[redacted]",
  );
  return output;
}

export function tailText(text: string, maxChars = 4096): string {
  if (text.length <= maxChars) return text;
  return text.slice(text.length - maxChars);
}
