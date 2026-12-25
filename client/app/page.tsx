import { LiveDirectory } from "@/components/live/live-directory";
import { MeetingLauncher } from "@/components/live/meeting-launcher";
import {
  featuredStream,
  initialChatMessages,
  relatedStreams,
} from "@/lib/live-streams";

export default function HomePage() {
  return (
    <>
      <div className="max-w-7xl w-full mx-auto px-page-margin pt-gutter-lg flex justify-end">
        <MeetingLauncher />
      </div>
      <LiveDirectory
        featured={featuredStream}
        streams={relatedStreams}
        initialMessages={initialChatMessages}
      />
    </>
  );
}
