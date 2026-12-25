"use client";

import Image from "next/image";
import { formatViewers, type LiveStream } from "@/lib/live-streams";

interface RelatedStreamCardProps {
  stream: LiveStream;
  onSelect: (stream: LiveStream) => void;
}

export function RelatedStreamCard({
  stream,
  onSelect,
}: RelatedStreamCardProps) {
  return (
    <article className="stream-card group relative bg-surface-container-lowest border border-outline-variant hover:border-primary rounded overflow-hidden flex flex-col justify-between transition-colors duration-state-change cursor-pointer">
      <div>
        <div className="relative aspect-video bg-surface-container-low overflow-hidden">
          <Image
            src={stream.image}
            alt={stream.imageAlt}
            fill
            sizes="(min-width: 1024px) 33vw, (min-width: 768px) 50vw, 100vw"
            className="object-cover"
          />
          <div className="absolute top-3 left-3 flex items-center gap-gutter-xs">
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-sm bg-live text-on-live font-body text-label-sm uppercase">
              Live
            </span>
            <span className="inline-flex items-center px-2 py-0.5 rounded-sm bg-surface-container-lowest text-on-surface font-mono text-mono-sm tabular-nums">
              {formatViewers(stream.viewers)}
            </span>
          </div>
        </div>
        <div className="p-gutter-md flex flex-col gap-gutter-xs">
          <h3 className="font-headline text-headline-sm text-on-surface group-hover:text-primary transition-colors duration-state-change">
            {stream.title}
          </h3>
          <p className="font-body text-body-md text-on-surface-variant">
            {stream.host} · {stream.category}
          </p>
        </div>
      </div>

      <div className="px-gutter-md pb-gutter-md pt-gutter-xs flex items-center justify-between border-t border-outline-variant/50">
        <span className="font-body text-label-md text-on-surface-variant">
          {stream.note}
        </span>
        <span className="font-body text-label-lg text-primary group-hover:underline">
          Join stage
        </span>
      </div>

      <button
        type="button"
        onClick={() => onSelect(stream)}
        aria-label={`Open ${stream.title} by ${stream.host} as the featured stage`}
        className="absolute inset-0 z-10 rounded cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
      />
    </article>
  );
}
