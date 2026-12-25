import Link from "next/link";
import { BrandMark } from "@/components/layout/brand-mark";

const FOOTER_SECTIONS = [
  {
    heading: "Platform",
    links: [
      { label: "Live stages", href: "/" },
      { label: "About us", href: "/about" },
      { label: "Pricing", href: "/pricing" },
    ],
  },
  {
    heading: "Account",
    links: [
      { label: "Log in", href: "/login" },
      { label: "Create account", href: "/register" },
      { label: "Host a stage", href: "/pricing" },
    ],
  },
  {
    heading: "Support",
    links: [
      { label: "Contact studio", href: "/contact" },
      { label: "Audio specs", href: "/about" },
      { label: "Terms & privacy", href: "/contact" },
    ],
  },
] as const;

export function SiteFooter() {
  return (
    <footer className="border-t border-outline-variant bg-surface-container-lowest mt-auto">
      <div className="max-w-7xl mx-auto px-page-margin py-section grid grid-cols-1 md:grid-cols-12 gap-gutter-xl">
        <div className="md:col-span-5 flex flex-col gap-gutter-sm">
          <BrandMark />
          <p className="font-body text-body-md text-on-surface-variant max-w-sm text-pretty">
            Uncompressed 48kHz live streaming rooms for independent musicians,
            illustrators, and audio producers.
          </p>
          <span className="font-mono text-mono-sm text-secondary">
            Portland, OR · hello@soundstage.live
          </span>
        </div>

        <div className="md:col-span-7 grid grid-cols-2 sm:grid-cols-3 gap-gutter-lg">
          {FOOTER_SECTIONS.map((section) => (
            <div key={section.heading} className="flex flex-col gap-gutter-sm">
              <h3 className="font-headline text-title-md text-on-surface">
                {section.heading}
              </h3>
              <nav
                aria-label={`Footer ${section.heading.toLowerCase()}`}
                className="flex flex-col gap-gutter-xs"
              >
                {section.links.map((link) => (
                  <Link
                    key={link.label}
                    href={link.href}
                    className="font-body text-body-md text-on-surface-variant hover:text-on-surface"
                  >
                    {link.label}
                  </Link>
                ))}
              </nav>
            </div>
          ))}
        </div>
      </div>

      <div className="border-t border-outline-variant bg-surface-container-low">
        <div className="max-w-7xl mx-auto px-page-margin py-gutter-md flex flex-col sm:flex-row items-center justify-between gap-gutter-sm">
          <span className="font-body text-label-md text-on-surface-variant">
            © 2026 Soundstage Audio Inc. All rights reserved.
          </span>
          <span className="font-mono text-mono-sm text-on-surface-variant">
            All systems operational
          </span>
        </div>
      </div>
    </footer>
  );
}
