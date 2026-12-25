import Link from "next/link";

export function BrandMark() {
  return (
    <Link href="/" className="flex items-center gap-gutter-sm shrink-0">
      <span className="w-8 h-8 rounded bg-primary text-on-primary inline-flex items-center justify-center">
        <span
          className="material-symbols-outlined text-title-lg"
          aria-hidden="true"
        >
          graphic_eq
        </span>
      </span>
      <span className="font-headline text-headline-sm text-on-surface">
        Soundstage
      </span>
    </Link>
  );
}
