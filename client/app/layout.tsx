import type { Metadata } from "next";
import { Fira_Code, Outfit, Work_Sans } from "next/font/google";
import localFont from "next/font/local";
import "./globals.css";
import { SiteFooter } from "@/components/layout/site-footer";
import { SiteHeader } from "@/components/layout/site-header";
import { LiveSearchProvider } from "@/components/live/live-search-provider";

const outfit = Outfit({
  variable: "--font-outfit",
  subsets: ["latin"],
  weight: ["600", "700"],
  display: "swap",
});

const workSans = Work_Sans({
  variable: "--font-work-sans",
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  display: "swap",
});

const firaCode = Fira_Code({
  variable: "--font-fira-code",
  subsets: ["latin"],
  weight: ["500"],
  display: "swap",
});

const materialSymbols = localFont({
  src: "./fonts/material-symbols-outlined.woff2",
  variable: "--font-material-symbols",
  weight: "100 700",
  style: "normal",
  display: "block",
  adjustFontFallback: false,
});

export const metadata: Metadata = {
  title: "Soundstage — Live Creative Streams",
  description:
    "Uncompressed 48kHz live streaming rooms for independent musicians, illustrators, and audio producers.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html
      lang="en"
      className={`${outfit.variable} ${workSans.variable} ${firaCode.variable} ${materialSymbols.variable} h-full antialiased`}
    >
      <body className="bg-surface text-on-surface font-body antialiased min-h-screen flex flex-col">
        <LiveSearchProvider>
          <SiteHeader />
          {children}
          <SiteFooter />
        </LiveSearchProvider>
      </body>
    </html>
  );
}
