"use client";

import Image from "next/image";
import { useState } from "react";
import { formatViewers, type LiveStream } from "@/lib/live-streams";

interface FeaturedStageProps {
  stream: LiveStream;
}

export function FeaturedStage({ stream }: FeaturedStageProps) {
  const [following, setFollowing] = useState(false);
  const [joined, setJoined] = useState(false);

  return (
    <div className="lg:col-span-8 flex flex-col gap-gutter-md">
      <div className="relative aspect-video rounded-lg overflow-hidden border border-outline-variant bg-inverse-surface">
        <Image
          src={stream.image}
          alt={stream.imageAlt}
          fill
          priority
          sizes="(min-width: 1024px) 66vw, 100vw"
          className="object-cover"
        />
        <div className="absolute inset-x-0 top-0 p-gutter-md flex items-center justify-between gap-gutter-sm bg-gradient-to-b from-on-surface/60 to-transparent">
          <div className="flex items-center gap-gutter-sm">
            <span
              role="status"
              className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-sm bg-live text-on-live"
            >
              <span
                className="w-1.5 h-1.5 rounded-full bg-on-live"
                aria-hidden="true"
              />
              <span className="font-body text-label-sm uppercase tracking-wider">
                Live
              </span>
            </span>
            <span
              role="status"
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-sm bg-surface-container-lowest text-on-surface tabular-nums"
            >
              <span
                className="material-symbols-outlined text-label-md"
                aria-hidden="true"
              >
                visibility
              </span>
              <span className="font-mono text-mono-sm">
                {formatViewers(stream.viewers)}
              </span>
            </span>
          </div>
          <span className="px-2.5 py-0.5 rounded-sm bg-surface-container-lowest text-on-surface font-mono text-mono-sm tabular-nums">
            {stream.quality} · {stream.elapsed}
          </span>
        </div>
      </div>

      <div className="bg-surface-container-lowest border border-outline-variant rounded p-gutter-lg flex flex-col sm:flex-row sm:items-center justify-between gap-gutter-md">
        <div className="flex items-start gap-gutter-md">
          <div className="w-12 h-12 rounded-full bg-secondary-container text-on-secondary-container flex items-center justify-center shrink-0 font-headline text-headline-sm">
            {stream.hostInitials}
          </div>
          <div className="flex flex-col gap-gutter-xs">
            <h1 className="font-headline text-headline-md text-on-surface text-balance">
              {stream.title}
            </h1>
            <div className="flex flex-wrap items-center gap-gutter-sm text-on-surface-variant">
              <span className="font-body text-title-md text-on-surface">
                {stream.host}
              </span>
              {stream.verified ? (
                <span
                  className="material-symbols-outlined text-secondary text-title-md"
                  aria-label="Verified host"
                >
                  verified
                </span>
              ) : null}
              <span aria-hidden="true">·</span>
              <span className="font-body text-body-md text-on-surface-variant">
                {stream.category}
              </span>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-gutter-sm shrink-0">
          <button
            id="follow-btn"
            type="button"
            aria-pressed={following}
            onClick={() => setFollowing((value) => !value)}
            className={`inline-flex items-center justify-center gap-gutter-xs px-gutter-md py-2.5 rounded border border-outline-variant transition-[color,background-color,border-color,transform] duration-state-change ease-state-change active:scale-[0.98] ${
              following
                ? "bg-secondary-container text-on-secondary-container hover:bg-secondary-container"
                : "bg-surface-container-lowest text-on-surface hover:bg-surface-container-low"
            }`}
          >
            <span
              id="follow-icon"
              className="material-symbols-outlined text-title-md"
              aria-hidden="true"
            >
              {following ? "bookmark_added" : "bookmark_add"}
            </span>
            <span id="follow-label" className="font-body text-label-lg">
              {following ? "Following" : "Follow"}
            </span>
          </button>

          <button
            id="join-stage-btn"
            type="button"
            aria-pressed={joined}
            onClick={() => setJoined((value) => !value)}
            className={`inline-flex items-center justify-center gap-gutter-sm px-gutter-lg py-2.5 rounded transition-[color,background-color,border-color,transform] duration-state-change ease-state-change active:scale-[0.98] ${
              joined
                ? "bg-secondary text-on-secondary hover:bg-secondary"
                : "bg-primary text-on-primary hover:bg-primary-container"
            }`}
          >
            <span
              className="material-symbols-outlined text-title-md"
              aria-hidden="true"
            >
              sensors
            </span>
            <span id="join-stage-label" className="font-body text-label-lg">
              {joined ? "On stage" : "Join stage"}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
