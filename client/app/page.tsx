'use client';

import { useRouter } from 'next/navigation';
import { Button } from '@base-ui/react/button';
import { JoinMeetingDialog } from '@/Components/JointButton';

export default function Home() {
  const router = useRouter();

  const handleStartCall = () => {
    const newRoomId = crypto.randomUUID().slice(0, 8);
    router.push(`/meeting/${newRoomId}`);
  };

  const handleJoinMeeting = (meetingCode: string) => {
    router.push(`/meeting/${meetingCode}`);
  };

  return (
    <div className="min-h-screen flex items-center justify-center flex-col gap-4">
      <Button
        onClick={handleStartCall}
        className="rounded-full bg-black/20 px-4 py-2 hover:bg-black/30"
      >
        start video call
      </Button>

      <JoinMeetingDialog onJoin={handleJoinMeeting} />
    </div>
  );
}
