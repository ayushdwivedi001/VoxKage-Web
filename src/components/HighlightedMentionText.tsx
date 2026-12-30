"use client";

import React, { useMemo } from "react";
import { formatBotHandle, useVoxBotsRegistry } from "@/lib/botsRegistry";

interface HighlightedMentionTextProps {
  text: string;
}

/**
 * Renders message text with registered @Bot mentions (e.g., @Manager) highlighted in VoxKage Blue (#3A91EE).
 */
export function HighlightedMentionText({ text }: HighlightedMentionTextProps) {
  const { mentionableBots } = useVoxBotsRegistry();

  const handleLookup = useMemo(() => {
    const map = new Map<string, string>();
    for (const bot of mentionableBots) {
      const handle = formatBotHandle(bot.name);
      if (handle) {
        map.set(handle.toLowerCase(), handle);
      }
    }
    return map;
  }, [mentionableBots]);

  const segments = useMemo(() => {
    if (!text || handleLookup.size === 0) return [text];
    return text.split(/(@[A-Za-z0-9_.-]+)/g);
  }, [text, handleLookup.size]);

  return (
    <>
      {segments.map((part, idx) => {
        if (!part) return null;
        if (part.startsWith("@")) {
          const canonical = handleLookup.get(part.toLowerCase());
          if (canonical) {
            return (
              <span key={idx} className="font-serif text-[#3A91EE]">
                {canonical}
              </span>
            );
          }
        }
        return <React.Fragment key={idx}>{part}</React.Fragment>;
      })}
    </>
  );
}
