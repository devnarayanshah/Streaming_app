export type ScreenShareSource = "screen" | "window" | "tab";

export type ResolutionPreset = "480p" | "720p" | "1080p" | "1440p";

export type FrameRate = 15 | 30 | 60;

export interface ScreenShareSettings {
  source: ScreenShareSource;
  resolution: ResolutionPreset;
  frameRate: FrameRate;
  audio: boolean;
}

export const RESOLUTION_PRESETS: Record<
  ResolutionPreset,
  { width: number; height: number }
> = {
  "480p": { width: 854, height: 480 },
  "720p": { width: 1280, height: 720 },
  "1080p": { width: 1920, height: 1080 },
  "1440p": { width: 2560, height: 1440 },
};

const DISPLAY_SURFACE: Record<
  ScreenShareSource,
  "monitor" | "window" | "browser"
> = {
  screen: "monitor",
  window: "window",
  tab: "browser",
};

export const DEFAULT_SCREEN_SHARE_SETTINGS: ScreenShareSettings = {
  source: "screen",
  resolution: "1080p",
  frameRate: 30,
  audio: true,
};

type SurfacePreference = "include" | "exclude";

interface ScreenShareDisplayMediaOptions extends DisplayMediaStreamOptions {
  selfBrowserSurface?: SurfacePreference;
  surfaceSwitching?: SurfacePreference;
  monitorTypeSurfaces?: SurfacePreference;
}

export class ScreenShareError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ScreenShareError";
  }
}

export function isScreenShareSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getDisplayMedia === "function"
  );
}

function toScreenShareError(error: unknown): ScreenShareError {
  if (error instanceof DOMException) {
    switch (error.name) {
      case "NotAllowedError":
        return new ScreenShareError(
          "Screen sharing was cancelled or permission was denied.",
          { cause: error },
        );
      case "NotFoundError":
        return new ScreenShareError(
          "No screen or window was available to share.",
          { cause: error },
        );
      case "NotReadableError":
        return new ScreenShareError(
          "The selected screen could not be captured. It may be in use by another app.",
          { cause: error },
        );
      case "AbortError":
        return new ScreenShareError("Screen sharing was cancelled.", {
          cause: error,
        });
      default:
        return new ScreenShareError(
          error.message || "Screen sharing failed.",
          { cause: error },
        );
    }
  }

  return new ScreenShareError("Screen sharing failed.", { cause: error });
}

export async function startScreenShare(
  settings: ScreenShareSettings,
): Promise<MediaStream> {
  if (!isScreenShareSupported()) {
    throw new ScreenShareError(
      "Screen sharing is not supported in this browser. A secure context (HTTPS or localhost) is required.",
    );
  }

  const { width, height } = RESOLUTION_PRESETS[settings.resolution];

  const options: ScreenShareDisplayMediaOptions = {
    video: {
      displaySurface: DISPLAY_SURFACE[settings.source],
      width: { ideal: width },
      height: { ideal: height },
      frameRate: { ideal: settings.frameRate, max: settings.frameRate },
    },
    audio: settings.audio,
    selfBrowserSurface: "include",
    surfaceSwitching: "include",
  };

  try {
    return await navigator.mediaDevices.getDisplayMedia(options);
  } catch (error) {
    throw toScreenShareError(error);
  }
}

export function stopScreenShare(stream: MediaStream | null | undefined): void {
  stream?.getTracks().forEach((track) => track.stop());
}

export function onScreenShareEnded(
  stream: MediaStream,
  callback: () => void,
): () => void {
  const [videoTrack] = stream.getVideoTracks();

  if (!videoTrack) {
    return () => {};
  }

  videoTrack.addEventListener("ended", callback);

  return () => videoTrack.removeEventListener("ended", callback);
}
