"use client";

import { useMemo, useSyncExternalStore } from "react";

export type BotLifecycle = "permanent" | "temporary";

export interface BotTodoItem {
  id: string;
  label: string;
  done: boolean;
}

export interface BotPreviewMessage {
  id: string;
  sender: "user" | "bot" | "system";
  text: string;
  timestamp: string;
}

export interface VoxBot {
  id: string;
  name: string;
  role: string;
  personality: string;
  lifecycle: BotLifecycle;
  status: "idle" | "busy";
  busyTask?: string;
  modelLabel: string;
  isSystem?: boolean;
  unreadCount?: number;
  todos: BotTodoItem[];
  messages: BotPreviewMessage[];
}

export const CUSTOM_BOTS_STORAGE_KEY = "voxkage_voxbots_custom_v1";
export const BOTS_STORAGE_EVENT = "voxkage-voxbots-updated";
const EMPTY_STORAGE = "[]";

/**
 * Formats any bot display name with a single leading @ handle (e.g. "@Manager", "@Researcher").
 */
export function formatBotHandle(rawName: string): string {
  const cleaned = rawName.trim().replace(/^@+/, "");
  if (!cleaned) return "";
  return `@${cleaned}`;
}

export const DEFAULT_MANAGER_BOT: VoxBot = {
  id: "system-manager",
  name: "@Manager",
  role: "Chief Orchestrator · Assigns & coordinates specialist bots",
  personality:
    "Delegates research, coding, verification, and recurring personal briefings to permanent bots or temporary sub-agents. Escalates confirmations to sir and delivers crisp executive summaries.",
  lifecycle: "permanent",
  status: "idle",
  modelLabel: "User Active Model",
  isSystem: true,
  todos: [
    {
      id: "mgr-todo-1",
      label: "Monitor permanent specialist roster",
      done: true,
    },
    {
      id: "mgr-todo-2",
      label: "Route @Manager missions to sub-agents when requested",
      done: false,
    },
    {
      id: "mgr-todo-3",
      label: "Deliver offline summary briefings via Gmail when closed",
      done: false,
    },
  ],
  messages: [
    {
      id: "mgr-msg-1",
      sender: "system",
      text: "@Manager is permanently anchored here. Mention @Manager in your main chat or collaborate with specialist bots in the roster.",
      timestamp: "Ready",
    },
  ],
};

function subscribeBotsStorage(callback: () => void) {
  const onStorage = (e: StorageEvent) => {
    if (!e.key || e.key === CUSTOM_BOTS_STORAGE_KEY) callback();
  };
  window.addEventListener("storage", onStorage);
  window.addEventListener(BOTS_STORAGE_EVENT, callback);
  return () => {
    window.removeEventListener("storage", onStorage);
    window.removeEventListener(BOTS_STORAGE_EVENT, callback);
  };
}

function getBotsSnapshot(): string {
  if (typeof window === "undefined") return EMPTY_STORAGE;
  try {
    return window.localStorage.getItem(CUSTOM_BOTS_STORAGE_KEY) || EMPTY_STORAGE;
  } catch {
    return EMPTY_STORAGE;
  }
}

function getBotsServerSnapshot(): string {
  return EMPTY_STORAGE;
}

export function writeCustomBots(bots: VoxBot[]) {
  if (typeof window === "undefined") return;
  try {
    const normalized = bots.map((b) => ({
      ...b,
      name: formatBotHandle(b.name) || b.name,
    }));
    window.localStorage.setItem(CUSTOM_BOTS_STORAGE_KEY, JSON.stringify(normalized));
    window.dispatchEvent(new Event(BOTS_STORAGE_EVENT));
  } catch {
    // Ignore storage quota errors in preview mode
  }
}

/**
 * Reactive SSR-safe hook returning custom user-created bots and the combined roster (@Manager first).
 */
export function useVoxBotsRegistry() {
  const rawStored = useSyncExternalStore(
    subscribeBotsStorage,
    getBotsSnapshot,
    getBotsServerSnapshot
  );

  const customBots = useMemo<VoxBot[]>(() => {
    try {
      const parsed = JSON.parse(rawStored);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter(
          (b): b is VoxBot =>
            Boolean(b && typeof b.id === "string" && typeof b.name === "string" && !b.isSystem)
        )
        .map((b) => ({
          ...b,
          name: formatBotHandle(b.name) || b.name,
        }));
    } catch {
      return [];
    }
  }, [rawStored]);

  const mentionableBots = useMemo<VoxBot[]>(
    () => [DEFAULT_MANAGER_BOT, ...customBots],
    [customBots]
  );

  return {
    customBots,
    mentionableBots,
  };
}
