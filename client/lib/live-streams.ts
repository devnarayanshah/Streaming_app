export const STREAM_CATEGORIES = [
  "Analog Synth",
  "Illustration",
  "Mastering",
  "Acoustic",
] as const;

export type StreamCategory = (typeof STREAM_CATEGORIES)[number];

export interface LiveStream {
  id: string;
  title: string;
  host: string;
  hostInitials: string;
  category: StreamCategory;
  viewers: number;
  image: string;
  imageAlt: string;
  note: string;
  verified?: boolean;
  quality: string;
  elapsed: string;
}

export interface ChatMessage {
  id: string;
  author: string;
  body: string;
  timestamp: string;
  isHost?: boolean;
}

export const featuredStream: LiveStream = {
  id: "analog-synth-patching",
  title: "Analog Synth Patching & Live Tape Mix",
  host: "Maya Lin",
  hostInitials: "ML",
  category: "Analog Synth",
  viewers: 1284,
  image: "/images/stream_featured_synth.jpg",
  imageAlt:
    "Maya Lin performing an analog modular synthesizer session in a sunlit studio",
  note: "Live tape mix",
  verified: true,
  quality: "48kHz",
  elapsed: "01:42:18",
};

export const relatedStreams: LiveStream[] = [
  {
    id: "risograph-poster-print",
    title: "Risograph Poster Print & Ink Layering",
    host: "Elena Rostova",
    hostInitials: "ER",
    category: "Illustration",
    viewers: 412,
    image: "/images/stream_related_risograph.jpg",
    imageAlt:
      "Elena Rostova working on a risograph print at her drafting table",
    note: "Open Q&A",
    quality: "48kHz",
    elapsed: "00:54:10",
  },
  {
    id: "tape-loop-mastering",
    title: "Tape Loop Mastering & Console EQ",
    host: "Kenji Sato",
    hostInitials: "KS",
    category: "Mastering",
    viewers: 638,
    image: "/images/stream_related_mastering.jpg",
    imageAlt: "Kenji Sato adjusting faders on an analog mixing console",
    note: "48kHz Lossless",
    quality: "48kHz",
    elapsed: "02:11:36",
  },
  {
    id: "afternoon-cello-guitar-duet",
    title: "Afternoon Cello & Guitar Duet Session",
    host: "Nadia & Liam",
    hostInitials: "NL",
    category: "Acoustic",
    viewers: 895,
    image: "/images/stream_related_acoustic.jpg",
    imageAlt:
      "Acoustic guitarist and cellist performing in a sunlit loft studio",
    note: "Live Request Room",
    quality: "48kHz",
    elapsed: "01:08:44",
  },
];

export const allStreams: LiveStream[] = [featuredStream, ...relatedStreams];

export const initialChatMessages: ChatMessage[] = [
  {
    id: "chat-1",
    author: "Maya Lin",
    isHost: true,
    timestamp: "14:02",
    body: "Welcome in! Routing the Juno-60 through the spring reverb now—let me know how the low end feels.",
  },
  {
    id: "chat-2",
    author: "tomas_k",
    timestamp: "14:04",
    body: "That warm chorus sits right in the pocket. Are you running 15 ips on the tape deck?",
  },
  {
    id: "chat-3",
    author: "sara_designs",
    timestamp: "14:05",
    body: "Audio clarity on Soundstage is unreal today. Excited for the Q&A segment.",
  },
  {
    id: "chat-4",
    author: "devon_beats",
    timestamp: "14:07",
    body: "Just joined the stage—love the studio lamp setup too.",
  },
];

export function formatViewers(count: number) {
  return new Intl.NumberFormat("en-US").format(count);
}

export function matchesStream(
  stream: LiveStream,
  query: string,
  category: StreamCategory | "all",
) {
  const normalizedQuery = query.trim().toLowerCase();
  const matchesCategory =
    category === "all" || stream.category === category;
  const matchesQuery =
    normalizedQuery.length === 0 ||
    stream.title.toLowerCase().includes(normalizedQuery) ||
    stream.host.toLowerCase().includes(normalizedQuery) ||
    stream.category.toLowerCase().includes(normalizedQuery);

  return matchesCategory && matchesQuery;
}
