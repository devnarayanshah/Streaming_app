"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ScreenShare, ScreenShareOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import ScreenShareSettingsDialog from "@/Components/ScreenShareSettings";
import {
  onScreenShareEnded,
  ScreenShareError,
  type ScreenShareSettings,
  startScreenShare,
  stopScreenShare,
} from "@/lib/screen-share";

interface ScreenShareButtonProps {
  onStreamChange?: (stream: MediaStream | null) => void;
  className?: string;
}

export default function ScreenShareButton({
  onStreamChange,
  className,
}: ScreenShareButtonProps) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const streamRef = useRef<MediaStream | null>(null);
  const detachEndedRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);
  const onStreamChangeRef = useRef(onStreamChange);

  useEffect(() => {
    onStreamChangeRef.current = onStreamChange;
  }, [onStreamChange]);

  const clearStream = useCallback(() => {
    detachEndedRef.current?.();
    detachEndedRef.current = null;

    if (streamRef.current) {
      stopScreenShare(streamRef.current);
      streamRef.current = null;
    }
  }, []);

  const handleStopped = useCallback(() => {
    clearStream();
    setSharing(false);
    onStreamChangeRef.current?.(null);
  }, [clearStream]);

  const stopSharing = useCallback(() => {
    handleStopped();
    setError(null);
  }, [handleStopped]);

  useEffect(() => {
    mountedRef.current = true;

    return () => {
      mountedRef.current = false;
      clearStream();
    };
  }, [clearStream]);

  const handleStart = async (settings: ScreenShareSettings) => {
    setStarting(true);
    setError(null);

    try {
      const stream = await startScreenShare(settings);

      if (!mountedRef.current) {
        stopScreenShare(stream);
        return;
      }

      clearStream();

      streamRef.current = stream;
      detachEndedRef.current = onScreenShareEnded(stream, handleStopped);

      setSharing(true);
      onStreamChangeRef.current?.(stream);
      setDialogOpen(false);
    } catch (err) {
      setError(
        err instanceof ScreenShareError
          ? err.message
          : "Screen sharing failed. Please try again.",
      );
    } finally {
      if (mountedRef.current) {
        setStarting(false);
      }
    }
  };

  return (
    <>
      <Button
        type="button"
        variant={sharing ? "destructive" : "default"}
        onClick={() => {
          if (sharing) {
            stopSharing();
            return;
          }

          setError(null);
          setDialogOpen(true);
        }}
        className={className}
      >
        {sharing ? (
          <ScreenShareOff aria-hidden />
        ) : (
          <ScreenShare aria-hidden />
        )}
        {sharing ? "Stop Sharing" : "Share Screen"}
      </Button>

      <ScreenShareSettingsDialog
        open={dialogOpen}
        onOpenChange={(next) => {
          if (starting) return;

          setDialogOpen(next);

          if (!next) {
            setError(null);
          }
        }}
        onStart={handleStart}
        isStarting={starting}
        error={error}
      />
    </>
  );
}
