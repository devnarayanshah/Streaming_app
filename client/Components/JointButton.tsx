'use client';

import { useState } from 'react';
import { cn } from '@/lib/utils';
import { Button } from '@base-ui/react/button';
import { Input } from '@base-ui/react/input';
import { Dialog } from '@base-ui/react/dialog';

interface JoinMeetingDialogProps {
  onJoin?: (meetingCode: string) => void;
  triggerClassName?: string;
}

export function JoinMeetingDialog({
  onJoin,
  triggerClassName,
}: JoinMeetingDialogProps) {
  const [open, setOpen] = useState(false);
  const [meetingCode, setMeetingCode] = useState('');

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedCode = meetingCode.trim();
    if (!trimmedCode) return;

    onJoin?.(trimmedCode);
    setMeetingCode('');
    setOpen(false);
  };

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger
        className={cn(
          'rounded-full bg-black/20 px-4 py-2 hover:bg-black/30',
          triggerClassName
        )}
      >
        join the meeting
      </Dialog.Trigger>

      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 bg-black/50 backdrop-blur-xs" />

        <Dialog.Popup
          className={cn(
            'fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2',
            'w-full max-w-sm rounded-xl bg-white p-6 shadow-lg'
          )}
        >
          <Dialog.Title className="text-lg font-semibold">
            Join a Meeting
          </Dialog.Title>
          <Dialog.Description className="mt-1 text-sm text-gray-500">
            Enter your meeting code or link below.
          </Dialog.Description>

          <form onSubmit={handleSubmit} className="mt-4 flex flex-col gap-4">
            <Input
              value={meetingCode}
              onChange={(e) => setMeetingCode(e.target.value)}
              placeholder="e.g. abc-defg-hij"
              className={cn(
                'w-full rounded-lg border border-gray-300 px-3 py-2 text-sm',
                'focus:outline-none focus:ring-2 focus:ring-blue-500'
              )}
            />

            <div className="flex justify-end gap-2">
              <Dialog.Close className="rounded-lg px-4 py-2 text-sm text-gray-600 hover:bg-gray-100">
                Cancel
              </Dialog.Close>
              <Button
                type="submit"
                className="rounded-lg bg-blue-600 px-4 py-2 text-sm text-white hover:bg-blue-700"
              >
                Join
              </Button>
            </div>
          </form>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
