"use client";

import { useMemo, useSyncExternalStore } from "react";
import { fetchBotsApi } from "@/lib/api";

export type BotLifecycle = "permanent" | "temporary";

export interface BotTodoItem {
  id: string;
  text: string;
  status: "pending" | "in_progress" | "completed";
}

export interface VoxBot {
  id: string;
  name: string;
  handle: string;
  role: string;
  role_summary: string;
  instructions: string;
  lifecycle: BotLifecycle;
  assigned_model: string | null;
  status: "idle" | "working" | "error";
  current_mission_id?: string | null;
  active_session_id?: string | null;
  step_count: number;
  max_steps: number;
  todos: BotTodoItem[];
  unread_count: number;
  isSystem: boolean;
  is_system: boolean;
}

export const BOTS_STORE_EVENT = "voxkage-bots-store-updated";

/**
 * Strips any leading @s/spaces and collapses internal whitespace cleanly to a single @Handle.
 */
export function formatBotHandle(rawName: string): string {
  let cleaned = (rawName || "").trim();
  while (cleaned.startsWith("@")) {
    cleaned = cleaned.slice(1).trim();
  }
  cleaned = cleaned.replace(/\s+/g, "-");
  if (!cleaned) return "";
  return `@${cleaned}`;
}

export function stripLeadingAt(rawHandle: string): string {
  let cleaned = (rawHandle || "").trim();
  while (cleaned.startsWith("@")) {
    cleaned = cleaned.slice(1).trim();
  }
  return cleaned;
}

export const DEFAULT_MANAGER_BOT: VoxBot = {
  id: "system-manager",
  name: "@Manager",
  handle: "@Manager",
  role: "Chief Orchestrator · Assigns & coordinates specialist bots",
  role_summary: "Chief Orchestrator · Assigns & coordinates specialist bots",
  instructions:
    "Chief Orchestrator inside VoxBots responsible for evaluating permanent specialists, delegating missions, monitoring worker progress, and synthesizing verified reports.",
  lifecycle: "permanent",
  assigned_model: null,
  status: "idle",
  current_mission_id: null,
  active_session_id: null,
  step_count: 0,
  max_steps: 18,
  todos: [],
  unread_count: 0,
  isSystem: true,
  is_system: true,
};

function normalizeBotTodos(rawTodos: unknown): BotTodoItem[] {
  if (!Array.isArray(rawTodos)) return [];
  return rawTodos
    .map((item, idx) => {
      if (!item || typeof item !== "object") return null;
      const rec = item as Record<string, unknown>;
      const text = String(rec.text || rec.label || "").trim();
      if (!text) return null;
      const statusRaw = String(rec.status || (rec.done ? "completed" : "pending"));
      const status: BotTodoItem["status"] =
        statusRaw === "completed" || statusRaw === "in_progress" ? statusRaw : "pending";
      return {
        id: String(rec.id || `todo-${idx + 1}`),
        text,
        status,
      };
    })
    .filter((x): x is BotTodoItem => x !== null);
}

export function normalizeBotRecord(raw: Record<string, unknown>): VoxBot {
  const handle = formatBotHandle(String(raw.handle || raw.name || "@Worker"));
  const roleSummary = String(
    raw.role_summary || raw.role || "Autonomous specialist agent"
  );
  const instructions = String(raw.instructions || roleSummary || "");
  const isSys = Boolean(raw.is_system ?? raw.isSystem ?? handle.toLowerCase() === "@manager");
  const statusRaw = String(raw.status || "idle");
  const status: VoxBot["status"] =
    statusRaw === "working" || statusRaw === "busy"
      ? "working"
      : statusRaw === "error"
      ? "error"
      : "idle";

  return {
    id: String(raw.id || `bot-${handle.toLowerCase()}`),
    name: handle,
    handle,
    role: roleSummary,
    role_summary: roleSummary,
    instructions,
    lifecycle: raw.lifecycle === "temporary" ? "temporary" : "permanent",
    assigned_model: raw.assigned_model ? String(raw.assigned_model) : null,
    status,
    current_mission_id: raw.current_mission_id ? String(raw.current_mission_id) : null,
    active_session_id: raw.active_session_id ? String(raw.active_session_id) : null,
    step_count: Number(raw.step_count || 0),
    max_steps: Number(raw.max_steps || 18),
    todos: normalizeBotTodos(raw.todos),
    unread_count: Number(raw.unread_count || 0),
    isSystem: isSys,
    is_system: isSys,
  };
}

let inMemoryBots: VoxBot[] = [DEFAULT_MANAGER_BOT];
let serializedBotsSnapshot = JSON.stringify(inMemoryBots);

export function setBotsStore(rawBots: Array<Record<string, unknown>>) {
  const normalized = (Array.isArray(rawBots) ? rawBots : []).map(normalizeBotRecord);
  const hasManager = normalized.some((b) => b.isSystem || b.handle.toLowerCase() === "@manager");
  inMemoryBots = hasManager ? normalized : [DEFAULT_MANAGER_BOT, ...normalized];
  serializedBotsSnapshot = JSON.stringify(inMemoryBots);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(BOTS_STORE_EVENT));
  }
}

export function resetBotsStore() {
  inMemoryBots = [DEFAULT_MANAGER_BOT];
  serializedBotsSnapshot = JSON.stringify(inMemoryBots);
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(BOTS_STORE_EVENT));
  }
}

export async function refreshBotsStore(): Promise<VoxBot[]> {
  try {
    const raw = await fetchBotsApi();
    setBotsStore(raw);
    return inMemoryBots;
  } catch (e) {
    console.warn("Failed to refresh VoxBots from backend:", e);
    return inMemoryBots;
  }
}

function subscribeBotsStore(callback: () => void) {
  window.addEventListener(BOTS_STORE_EVENT, callback);
  return () => window.removeEventListener(BOTS_STORE_EVENT, callback);
}

function getBotsSnapshot(): string {
  return serializedBotsSnapshot;
}

export function getBotsListSnapshot(): VoxBot[] {
  return inMemoryBots;
}

const SERVER_DEFAULT_SNAPSHOT = JSON.stringify([DEFAULT_MANAGER_BOT]);
function getBotsServerSnapshot(): string {
  return SERVER_DEFAULT_SNAPSHOT;
}

/**
 * Reactive SSR-safe hook returning synced Supabase VoxBots (@Manager first).
 */
export function useVoxBotsRegistry() {
  const rawJson = useSyncExternalStore(
    subscribeBotsStore,
    getBotsSnapshot,
    getBotsServerSnapshot
  );

  const bots = useMemo<VoxBot[]>(() => {
    try {
      const parsed = JSON.parse(rawJson);
      return Array.isArray(parsed) && parsed.length > 0 ? parsed : [DEFAULT_MANAGER_BOT];
    } catch {
      return [DEFAULT_MANAGER_BOT];
    }
  }, [rawJson]);

  const customBots = useMemo(
    () => bots.filter((b) => !b.isSystem),
    [bots]
  );

  return {
    bots,
    customBots,
    mentionableBots: bots,
  };
}
