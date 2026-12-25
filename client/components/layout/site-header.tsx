"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { BrandMark } from "@/components/layout/brand-mark";
import { useLiveSearch } from "@/components/live/live-search-provider";

const NAV_ITEMS = [
  { label: "Live stages", href: "/" },
  { label: "About", href: "/about" },
  { label: "Pricing", href: "/pricing" },
  { label: "Contact", href: "/contact" },
] as const;

export function SiteHeader() {
  const pathname = usePathname();
  const { query, setQuery } = useLiveSearch();

  return (
    <header className="sticky top-0 z-30 bg-surface-container-lowest border-b border-outline-variant">
      <div className="max-w-7xl mx-auto px-page-margin h-16 flex items-center justify-between gap-gutter-lg">
        <div className="flex items-center gap-gutter-xl">
          <BrandMark />
          <nav
            aria-label="Primary"
            className="hidden md:flex items-center gap-gutter-lg"
          >
            {NAV_ITEMS.map((item) => {
              const isActive =
                item.href === "/"
                  ? pathname === "/"
                  : pathname.startsWith(item.href);

              return (
                <Link
                  key={item.href}
                  href={item.href}
                  aria-current={isActive ? "page" : undefined}
                  className={`font-body text-label-lg py-5 transition-colors duration-state-change ${
                    isActive
                      ? "text-primary border-b-2 border-primary"
                      : "text-on-surface-variant hover:text-on-surface"
                  }`}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>
        </div>

        <div className="hidden sm:flex items-center gap-gutter-md flex-1 max-w-md min-w-0">
          <label className="relative flex items-center w-full">
            <span className="sr-only">Search live streams</span>
            <span
              className="material-symbols-outlined text-on-surface-variant absolute left-3 text-title-md pointer-events-none"
              aria-hidden="true"
            >
              search
            </span>
            <input
              id="stream-search"
              type="search"
              placeholder="Search live rooms, hosts, or gear..."
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="w-full pl-10 pr-gutter-md py-2 rounded bg-surface-container-low border border-outline-variant text-on-surface placeholder:text-on-surface-variant font-body text-body-md focus:bg-surface-container-lowest focus:border-primary focus:ring-1 focus:ring-primary"
            />
          </label>
        </div>

        <div className="flex items-center gap-gutter-sm shrink-0">
          <Link
            href="/login"
            className="inline-flex items-center justify-center px-gutter-md py-2 rounded bg-surface-container-lowest text-on-surface border border-outline-variant hover:bg-surface-container-low transition-colors duration-state-change"
          >
            <span className="font-body text-label-lg">Log in</span>
          </Link>
          <Link
            href="/register"
            className="inline-flex items-center justify-center px-gutter-md py-2 rounded bg-primary text-on-primary hover:bg-primary-container transition-colors duration-state-change"
          >
            <span className="font-body text-label-lg">Register</span>
          </Link>
        </div>
      </div>
    </header>
  );
}
