"use client";

import { useRouter } from "next/navigation";
import { JoinMeetingDialog } from "@/Components/JointButton";

export function MeetingLauncher() {
  const router = useRouter();

  const handleStartCall = () => {
    const newRoomId = crypto.randomUUID().slice(0, 8);
    router.push(`/meeting/${newRoomId}`);
  };

  const handleJoinMeeting = (meetingCode: string) => {
    router.push(`/meeting/${meetingCode}`);
  };

  return (
    <div className="flex items-center gap-gutter-sm">
      <button
        type="button"
        onClick={handleStartCall}
        className="rounded-full bg-primary px-gutter-md py-2 font-body text-label-lg text-primary-foreground transition-colors duration-state-change hover:bg-primary-container"
      >
        Start video call
      </button>
      <JoinMeetingDialog
        onJoin={handleJoinMeeting}
        triggerClassName="bg-surface-container-lowest text-on-surface border border-outline-variant hover:bg-surface-container-low transition-colors duration-state-change font-body text-label-lg"
      />
    </div>
  );
}
