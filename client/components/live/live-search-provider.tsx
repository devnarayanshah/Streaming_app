"use client";

import {
  createContext,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";

interface LiveSearchContextValue {
  query: string;
  setQuery: (value: string) => void;
}

const LiveSearchContext = createContext<LiveSearchContextValue | null>(null);

export function LiveSearchProvider({ children }: { children: ReactNode }) {
  const [query, setQuery] = useState("");

  const value = useMemo(() => ({ query, setQuery }), [query]);

  return (
    <LiveSearchContext.Provider value={value}>
      {children}
    </LiveSearchContext.Provider>
  );
}

export function useLiveSearch() {
  const context = useContext(LiveSearchContext);

  if (!context) {
    throw new Error("useLiveSearch must be used within a LiveSearchProvider");
  }

  return context;
}
