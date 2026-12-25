"use client";

import { useState } from "react";
import { Button } from "@base-ui/react/button";
import { Dialog } from "@base-ui/react/dialog";
import { AppWindow, Globe, Monitor, MonitorUp } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  DEFAULT_SCREEN_SHARE_SETTINGS,
  type FrameRate,
  type ResolutionPreset,
  type ScreenShareSettings,
  type ScreenShareSource,
} from "@/lib/screen-share";

interface ScreenShareSettingsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onStart: (settings: ScreenShareSettings) => void | Promise<void>;
  isStarting?: boolean;
  error?: string | null;
}

const SOURCE_OPTIONS: {
  value: ScreenShareSource;
  label: string;
  icon: typeof Monitor;
}[] = [
  { value: "screen", label: "Entire Screen", icon: Monitor },
  { value: "window", label: "Application Window", icon: AppWindow },
  { value: "tab", label: "Browser Tab", icon: Globe },
];

const RESOLUTION_OPTIONS: { value: ResolutionPreset; label: string }[] = [
  { value: "480p", label: "480p" },
  { value: "720p", label: "720p" },
  { value: "1080p", label: "1080p" },
  { value: "1440p", label: "1440p" },
];

const FRAME_RATE_OPTIONS: FrameRate[] = [15, 30, 60];

const selectClassName =
  "w-full appearance-none rounded-lg border border-white/10 bg-zinc-800 px-3 py-2 text-sm text-zinc-100 outline-none transition-colors focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/40 disabled:cursor-not-allowed disabled:opacity-50";

export default function ScreenShareSettingsDialog({
  open,
  onOpenChange,
  onStart,
  isStarting = false,
  error,
}: ScreenShareSettingsDialogProps) {
  const [settings, setSettings] = useState<ScreenShareSettings>(
    DEFAULT_SCREEN_SHARE_SETTINGS,
  );

  const update = <K extends keyof ScreenShareSettings>(
    key: K,
    value: ScreenShareSettings[K],
  ) => {
    setSettings((current) => ({ ...current, [key]: value }));
  };

  const handleStart = () => {
    if (isStarting) return;
    void onStart(settings);
  };

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 bg-black/60 backdrop-blur-sm" />

        <Dialog.Popup
          className={cn(
            "fixed left-1/2 top-1/2 w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2",
            "space-y-5 rounded-2xl border border-white/10 bg-zinc-900 p-6 text-zinc-100 shadow-2xl",
          )}
        >
          <div className="flex items-center gap-2">
            <MonitorUp className="size-5 text-indigo-400" aria-hidden />
            <Dialog.Title className="text-xl font-semibold">
              Share Your Screen
            </Dialog.Title>
          </div>

          <Dialog.Description className="sr-only">
            Choose what to share, whether to include audio, and the capture
            resolution and frame rate.
          </Dialog.Description>

          <fieldset disabled={isStarting} className="space-y-5">
            <legend className="sr-only">Share source</legend>

            <div
              role="radiogroup"
              className="divide-y divide-white/5 overflow-hidden rounded-xl border border-white/10"
            >
              {SOURCE_OPTIONS.map(({ value, label, icon: Icon }) => {
                const checked = settings.source === value;

                return (
                  <label
                    key={value}
                    className={cn(
                      "flex cursor-pointer items-center gap-3 px-4 py-3 transition-colors",
                      checked
                        ? "bg-indigo-500/10"
                        : "hover:bg-white/5",
                    )}
                  >
                    <input
                      type="radio"
                      name="screen-share-source"
                      value={value}
                      checked={checked}
                      onChange={() => update("source", value)}
                      className="sr-only"
                    />

                    <Icon
                      className={cn(
                        "size-5",
                        checked ? "text-indigo-400" : "text-zinc-400",
                      )}
                      aria-hidden
                    />

                    <span className="flex-1 text-sm font-medium">{label}</span>

                    <span
                      aria-hidden
                      className={cn(
                        "size-4 rounded-full border transition-colors",
                        checked
                          ? "border-indigo-400 bg-indigo-500 ring-2 ring-indigo-500/30"
                          : "border-white/20",
                      )}
                    />
                  </label>
                );
              })}
            </div>

            <label className="flex items-center justify-between gap-4">
              <span className="text-sm font-medium">Share audio</span>

              <span className="flex items-center gap-2">
                <span className="text-xs text-zinc-400">
                  {settings.audio ? "On" : "Off"}
                </span>

                <input
                  type="checkbox"
                  checked={settings.audio}
                  onChange={(event) => update("audio", event.target.checked)}
                  className="peer sr-only"
                />

                <span
                  aria-hidden
                  className={cn(
                    "relative h-6 w-11 rounded-full bg-zinc-700 transition-colors",
                    "peer-checked:bg-indigo-600",
                    "peer-focus-visible:ring-2 peer-focus-visible:ring-indigo-400 peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-zinc-900",
                    "after:absolute after:left-0.5 after:top-0.5 after:size-5 after:rounded-full after:bg-white after:transition-transform",
                    "peer-checked:after:translate-x-5",
                  )}
                />
              </span>
            </label>

            <div className="grid grid-cols-2 gap-4">
              <label className="space-y-1.5">
                <span className="text-xs font-medium text-zinc-400">
                  Resolution
                </span>

                <select
                  value={settings.resolution}
                  onChange={(event) =>
                    update(
                      "resolution",
                      event.target.value as ResolutionPreset,
                    )
                  }
                  className={selectClassName}
                >
                  {RESOLUTION_OPTIONS.map(({ value, label }) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="space-y-1.5">
                <span className="text-xs font-medium text-zinc-400">
                  Frame Rate
                </span>

                <select
                  value={settings.frameRate}
                  onChange={(event) =>
                    update("frameRate", Number(event.target.value) as FrameRate)
                  }
                  className={selectClassName}
                >
                  {FRAME_RATE_OPTIONS.map((value) => (
                    <option key={value} value={value}>
                      {value} FPS
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {error ? (
              <p role="alert" className="text-sm text-red-400">
                {error}
              </p>
            ) : null}

            <div className="flex justify-end gap-2 pt-1">
              <Dialog.Close
                disabled={isStarting}
                className="rounded-lg px-4 py-2 text-sm font-medium text-zinc-400 transition-colors hover:bg-white/5 hover:text-zinc-200 disabled:pointer-events-none disabled:opacity-50"
              >
                Cancel
              </Dialog.Close>

              <Button
                type="button"
                onClick={handleStart}
                disabled={isStarting}
                className="inline-flex items-center justify-center rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isStarting ? "Starting…" : "Go Live"}
              </Button>
            </div>
          </fieldset>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
