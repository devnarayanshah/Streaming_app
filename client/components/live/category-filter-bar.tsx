"use client";

import type { StreamCategory } from "@/lib/live-streams";

export type CategoryFilter = StreamCategory | "all";

interface CategoryFilterBarProps {
  categories: readonly StreamCategory[];
  categoryCounts: Record<CategoryFilter, number>;
  totalRooms: number;
  activeCategory: CategoryFilter;
  onCategoryChange: (category: CategoryFilter) => void;
}

const CHIP_BASE =
  "filter-chip inline-flex items-center gap-gutter-xs px-gutter-md py-1.5 rounded font-body text-label-md transition-[color,background-color,border-color,transform] duration-state-change ease-state-change active:scale-[0.98]";

export function CategoryFilterBar({
  categories,
  categoryCounts,
  totalRooms,
  activeCategory,
  onCategoryChange,
}: CategoryFilterBarProps) {
  const filters: CategoryFilter[] = ["all", ...categories];

  return (
    <nav
      aria-label="Product categories"
      className="flex flex-col gap-gutter-sm border-b border-outline-variant pb-gutter-md"
    >
      <div className="flex items-center justify-between gap-gutter-md">
        <span className="font-body text-label-md text-on-surface-variant uppercase tracking-wider">
          Studio categories
        </span>
        <span className="font-mono text-mono-sm text-on-surface-variant tabular-nums">
          {totalRooms} live {totalRooms === 1 ? "room" : "rooms"}
        </span>
      </div>

      <div
        aria-label="Filter live streams by category"
        className="flex flex-wrap items-center gap-gutter-sm"
      >
        {filters.map((filter) => {
          const isActive = activeCategory === filter;
          const label = filter === "all" ? "All stages" : filter;

          return (
            <button
              key={filter}
              type="button"
              data-filter={filter}
              aria-pressed={isActive}
              onClick={() => onCategoryChange(filter)}
              className={`${CHIP_BASE} ${
                isActive
                  ? "bg-primary text-on-primary"
                  : "bg-surface-container-lowest border border-outline-variant text-on-surface-variant hover:text-on-surface hover:border-outline"
              }`}
            >
              <span>{label}</span>
              <span
                className={`font-mono text-mono-sm tabular-nums ${
                  isActive ? "opacity-80" : "opacity-75"
                }`}
              >
                {categoryCounts[filter]}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
