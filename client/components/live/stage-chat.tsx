"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { ChatMessage } from "@/lib/live-streams";

interface StageChatProps {
  initialMessages: ChatMessage[];
}

export function StageChat({ initialMessages }: StageChatProps) {
  const [messages, setMessages] = useState(initialMessages);
  const [draft, setDraft] = useState("");
  const messagesRef = useRef<HTMLDivElement>(null);
  const nextMessageId = useRef(initialMessages.length + 1);

  useEffect(() => {
    const container = messagesRef.current;
    if (container) {
      container.scrollTop = container.scrollHeight;
    }
  }, [messages]);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draft.trim();

    if (!text) {
      return;
    }

    setMessages((current) => [
      ...current,
      {
        id: `chat-${nextMessageId.current++}`,
        author: "You",
        timestamp: "Just now",
        body: text,
      },
    ]);
    setDraft("");
  }

  return (
    <aside
      aria-label="Live stage chat"
      className="lg:col-span-4 bg-surface-container-lowest border border-outline-variant rounded flex flex-col justify-between overflow-hidden"
    >
      <div className="px-gutter-md py-3 border-b border-outline-variant bg-surface-container-low flex items-center justify-between">
        <div className="flex items-center gap-gutter-sm">
          <span
            className="material-symbols-outlined text-primary text-title-md"
            aria-hidden="true"
          >
            forum
          </span>
          <h2 className="font-headline text-headline-sm text-on-surface">
            Stage chat
          </h2>
        </div>
        <span className="font-mono text-mono-sm text-on-surface-variant tabular-nums">
          48 active
        </span>
      </div>

      <div
        id="chat-messages"
        ref={messagesRef}
        className="flex-1 p-gutter-md flex flex-col gap-gutter-md overflow-y-auto max-h-96"
      >
        {messages.map((message) => {
          const isSelf = message.author === "You";
          const authorClass = isSelf
            ? "text-primary"
            : message.isHost
              ? "text-secondary"
              : "text-on-surface";
          const bodyClass =
            message.isHost || isSelf
              ? "text-on-surface"
              : "text-on-surface-variant";

          return (
            <div key={message.id} className="flex flex-col gap-gutter-xs">
              <div className="flex items-baseline justify-between gap-gutter-sm">
                <span className={`font-body text-label-md ${authorClass}`}>
                  {message.author}
                  {message.isHost ? " · Host" : ""}
                </span>
                <span className="font-mono text-mono-sm text-on-surface-variant tabular-nums">
                  {message.timestamp}
                </span>
              </div>
              <p
                className={`font-body text-body-md ${bodyClass} text-pretty`}
              >
                {message.body}
              </p>
            </div>
          );
        })}
      </div>

      <form
        id="chat-form"
        onSubmit={handleSubmit}
        className="p-gutter-md border-t border-outline-variant bg-surface-container-low flex items-center gap-gutter-sm"
      >
        <label className="sr-only" htmlFor="chat-input">
          Send a message to stage chat
        </label>
        <input
          id="chat-input"
          type="text"
          placeholder="Message the stage..."
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          className="flex-1 px-gutter-md py-2 rounded bg-surface-container-lowest border border-outline-variant text-on-surface placeholder:text-on-surface-variant font-body text-body-md focus:border-primary focus:ring-1 focus:ring-primary"
        />
        <button
          type="submit"
          aria-label="Send message"
          className="inline-flex items-center justify-center w-10 h-10 rounded bg-primary text-on-primary hover:bg-primary-container transition-colors duration-state-change shrink-0"
        >
          <span
            className="material-symbols-outlined text-title-lg"
            aria-hidden="true"
          >
            send
          </span>
        </button>
      </form>
    </aside>
  );
}
