"use client";

import { useMemo, useState } from "react";
import {
  CategoryFilterBar,
  type CategoryFilter,
} from "@/components/live/category-filter-bar";
import { FeaturedStage } from "@/components/live/featured-stage";
import { RelatedStreams } from "@/components/live/related-streams";
import { StageChat } from "@/components/live/stage-chat";
import { useLiveSearch } from "@/components/live/live-search-provider";
import {
  matchesStream,
  STREAM_CATEGORIES,
  type ChatMessage,
  type LiveStream,
} from "@/lib/live-streams";

interface LiveDirectoryProps {
  featured: LiveStream;
  streams: LiveStream[];
  initialMessages: ChatMessage[];
}

export function LiveDirectory({
  featured: initialFeatured,
  streams,
  initialMessages,
}: LiveDirectoryProps) {
  const { query } = useLiveSearch();
  const [activeCategory, setActiveCategory] =
    useState<CategoryFilter>("all");
  const [featured, setFeatured] = useState(initialFeatured);

  const allStreams = useMemo(
    () => [initialFeatured, ...streams],
    [initialFeatured, streams],
  );

  const categoryCounts = useMemo(() => {
    const counts = {
      all: allStreams.length,
      ...Object.fromEntries(
        STREAM_CATEGORIES.map((category) => [category, 0]),
      ),
    } as Record<CategoryFilter, number>;

    for (const stream of allStreams) {
      counts[stream.category] += 1;
    }

    return counts;
  }, [allStreams]);

  const visibleStreams = useMemo(
    () =>
      streams.filter((stream) =>
        matchesStream(stream, query, activeCategory),
      ),
    [streams, query, activeCategory],
  );

  function handleSelectStream(stream: LiveStream) {
    setFeatured(stream);
    if (typeof window !== "undefined") {
      window.scrollTo({ top: 0, behavior: "smooth" });
    }
  }

  return (
    <main className="flex-1 max-w-7xl w-full mx-auto px-page-margin py-gutter-lg flex flex-col gap-gutter-xl">
      <CategoryFilterBar
        categories={STREAM_CATEGORIES}
        categoryCounts={categoryCounts}
        totalRooms={allStreams.length}
        activeCategory={activeCategory}
        onCategoryChange={setActiveCategory}
      />

      <section
        aria-label="Featured live stage"
        className="grid grid-cols-1 lg:grid-cols-12 gap-gutter-lg items-stretch"
      >
        <FeaturedStage key={featured.id} stream={featured} />
        <StageChat initialMessages={initialMessages} />
      </section>

      <RelatedStreams
        streams={visibleStreams}
        onSelectStream={handleSelectStream}
      />
    </main>
  );
}
