import { LiveDirectory } from "@/components/live/live-directory";
import {
  featuredStream,
  initialChatMessages,
  relatedStreams,
} from "@/lib/live-streams";

export default function HomePage() {
  return (
    <LiveDirectory
      featured={featuredStream}
      streams={relatedStreams}
      initialMessages={initialChatMessages}
    />
  );
}
