"use client";

import { useCallback, useRef, useState } from "react";
import Link from "next/link";
import { ChevronLeft, MonitorPlay } from "lucide-react";
import ScreenShareButton from "@/Components/ShareScreen";
import { cn } from "@/lib/utils";

interface MeetingRoomProps {
  id: string;
}

export default function MeetingRoom({ id }: MeetingRoomProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [hasStream, setHasStream] = useState(false);

  const handleStreamChange = useCallback((stream: MediaStream | null) => {
    const video = videoRef.current;

    setHasStream(Boolean(stream));

    if (!video) {
      return;
    }

    video.srcObject = stream;

    if (stream) {
      void video.play().catch(() => {});
    }
  }, []);

  return (
    <main className="flex min-h-screen flex-col bg-zinc-950 text-zinc-100">
      <header className="flex items-center justify-between gap-4 border-b border-white/10 px-4 py-3">
        <Link
          href="/"
          className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-sm text-zinc-400 transition-colors hover:bg-white/5 hover:text-zinc-100"
        >
          <ChevronLeft className="size-4" aria-hidden />
          Leave
        </Link>

        <span className="rounded-full border border-white/10 bg-white/5 px-3 py-1 font-mono text-xs text-zinc-300">
          {id}
        </span>
      </header>

      <section className="flex flex-1 items-center justify-center p-4">
        <div className="relative w-full max-w-5xl overflow-hidden rounded-2xl border border-white/10 bg-black">
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            className={cn(
              "aspect-video w-full object-contain",
              !hasStream && "invisible",
            )}
          />

          {!hasStream ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-center">
              <MonitorPlay className="size-10 text-zinc-600" aria-hidden />
              <div>
                <p className="text-sm font-medium text-zinc-300">
                  Nothing is being shared yet
                </p>
                <p className="mt-1 text-xs text-zinc-500">
                  Share your screen to preview it here.
                </p>
              </div>
            </div>
          ) : null}
        </div>
      </section>

      <footer className="flex items-center justify-center gap-3 border-t border-white/10 px-4 py-4">
        <ScreenShareButton onStreamChange={handleStreamChange} />
      </footer>
    </main>
  );
}
