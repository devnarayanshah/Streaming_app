"use client";

import { RelatedStreamCard } from "@/components/live/related-stream-card";
import type { LiveStream } from "@/lib/live-streams";

interface RelatedStreamsProps {
  streams: LiveStream[];
  onSelectStream: (stream: LiveStream) => void;
}

export function RelatedStreams({
  streams,
  onSelectStream,
}: RelatedStreamsProps) {
  const count = streams.length;

  return (
    <section aria-label="Related live streams" className="flex flex-col gap-gutter-lg">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-gutter-sm border-b border-outline-variant pb-gutter-md">
        <div>
          <h2 className="font-headline text-headline-lg text-on-surface">
            Related live streams
          </h2>
          <p className="font-body text-body-md text-on-surface-variant">
            Active studio rooms broadcasting right now
          </p>
        </div>
        <span className="font-mono text-mono-sm text-on-surface-variant tabular-nums">
          {count} related {count === 1 ? "room" : "rooms"}
        </span>
      </div>

      {count > 0 ? (
        <div
          id="related-grid"
          className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-gutter-lg items-stretch"
        >
          {streams.map((stream) => (
            <RelatedStreamCard
              key={stream.id}
              stream={stream}
              onSelect={onSelectStream}
            />
          ))}
        </div>
      ) : (
        <p
          id="no-results"
          className="py-gutter-xl text-center font-body text-body-lg text-on-surface-variant"
        >
          No live stages match your search. Try another keyword or reset to All
          rooms.
        </p>
      )}
    </section>
  );
}
