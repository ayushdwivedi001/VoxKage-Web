"use client";

import React from "react";
import {
  Message,
  WorkspaceFileEntry,
  computeSessionFiles,
  mapDbMessageToUi,
  mergeWorkspaceFiles,
  serializeThinkingStepsForDb,
} from "@/lib/chatHelpers";
import { Attachment } from "@/components/MessageAttachmentsRow";
import { getStoredBuildMode, setStoredBuildMode } from "@/lib/buildModeStore";
import { runHiddenPreviewVerification } from "@/lib/previewSandbox";
import {
  createSession,
  adoptDraftFiles,
  prepareSessionPayload,
  executeBackendTools,
  logAssistantResponse,
  editSessionMessage,
  logMessageFeedback,
  compactSession,
  dispatchManagerMissionApi,
  cancelManagerMissionApi,
  BACKEND_URL,
  getToken,
} from "@/lib/api";

function extractVisibleMessagesFromToolResults(results: Array<{ content?: unknown }>): Message[] {
  const out: Message[] = [];
  for (const r of results || []) {
    try {
      if (!r?.content || typeof r.content !== "string") continue;
      const parsed = JSON.parse(r.content);
      if (parsed?.visible_in_chat && Array.isArray(parsed.visible_messages)) {
        for (const vm of parsed.visible_messages) {
          if (vm && typeof vm === "object" && "id" in vm) {
            out.push(mapDbMessageToUi(vm as Record<string, unknown>));
          }
        }
      }
    } catch {}
  }
  return out;
}

function insertVisibleMessagesBeforeAnchor(
  list: Message[],
  anchorId: string,
  incoming: Message[]
): Message[] {
  if (!incoming || incoming.length === 0) return list;
  let next = [...list];
  for (const vm of incoming) {
    if (next.some((m) => m.id === vm.id)) continue;
    // Upgrade any matching in-flight WS stream bubble in place to its persisted DB row
    const activeStreamIdx = next.findIndex(
      (m) =>
        m.id !== anchorId &&
        m.status !== "completed" &&
        (m.senderAgent || undefined) === (vm.senderAgent || undefined) &&
        (!m.content || m.content.trim() === vm.content.trim() || vm.content.startsWith(m.content))
    );
    if (activeStreamIdx !== -1) {
      next[activeStreamIdx] = {
        ...vm,
        thinkingSteps:
          vm.thinkingSteps && vm.thinkingSteps.length > 0
            ? vm.thinkingSteps
            : next[activeStreamIdx].thinkingSteps || [],
        thinkingDuration:
          vm.thinkingDuration ?? next[activeStreamIdx].thinkingDuration,
      };
      continue;
    }
    const anchorIdx = next.findIndex((m) => m.id === anchorId);
    if (anchorIdx !== -1) {
      next = [...next.slice(0, anchorIdx), vm, ...next.slice(anchorIdx)];
    } else {
      next.push(vm);
    }
  }
  return next;
}

const isRunnableWebFile = (fname: string) => /\.(html?|jsx?|tsx?|css)$/i.test(fname);

const langTagFromFilename = (fname: string) => {
  const ext = fname.includes(".") ? fname.split(".").pop()!.toLowerCase() : "txt";
  if (ext === "html" || ext === "htm") return "html";
  if (ext === "css") return "css";
  if (ext === "py") return "python";
  if (ext === "js" || ext === "jsx") return "javascript";
  if (ext === "ts" || ext === "tsx") return "typescript";
  return ext;
};

const upsertFileCodeFence = (content: string, fname: string, fcode: string): string => {
  const langTag = langTagFromFilename(fname);
  const block = `\`\`\`${langTag} ${fname}\n${fcode}\n\`\`\``;
  const escapedName = fname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`\`\`\`[\\w+-]*\\s+${escapedName}\\r?\\n[\\s\\S]*?\`\`\``, "g");
  if (pattern.test(content)) {
    return content.replace(pattern, () => block);
  }
  return content ? `${content}\n\n${block}` : block;
};

const stripFileCodeFence = (content: string, fname: string): string => {
  const escapedName = fname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`\\n*\\\`\\\`\\\`[\\w+-]*\\s+${escapedName}\\r?\\n[\\s\\S]*?\\\`\\\`\\\``, "g");
  return content.replace(pattern, "").trim();
};

const buildPromptWithWorkspaceContext = (
  rawText: string,
  editingFile: string | null,
  comments: any[],
  messages: Message[],
  workspaceFiles: Record<string, WorkspaceFileEntry>
): string => {
  const sessionFiles = mergeWorkspaceFiles(computeSessionFiles(messages), workspaceFiles);
  const siblingNames = sessionFiles.map((f) => f.name);
  const sections: string[] = [];

  if (editingFile) {
    const matchingFile = sessionFiles.find((f) => f.name.toLowerCase() === editingFile.toLowerCase());
    if (matchingFile && matchingFile.versions.length > 0) {
      const fileCode = matchingFile.versions[matchingFile.versions.length - 1].code;
      const linkedOthers = siblingNames.filter((n) => n.toLowerCase() !== editingFile.toLowerCase());
      const linkedNote = linkedOthers.length > 0
        ? `\nLinked Session Workspace Files: ${linkedOthers.join(", ")}`
        : "";
      sections.push(
        `[Editing File: ${matchingFile.name}]${linkedNote}\nFile Content:\n\`\`\`\n${fileCode}\n\`\`\``
      );
    }
  }

  if (comments.length > 0) {
    const commentCtx = comments
      .map((c) => {
        const matchingFile = sessionFiles.find((f) => f.name === c.fileName);
        let snippet = "";
        if (matchingFile && matchingFile.versions.length > 0) {
          const code = matchingFile.versions[matchingFile.versions.length - 1].code;
          const lines = code.split("\n");
          const start = Math.max(0, c.line - 11);
          const end = Math.min(lines.length, c.line + 10);
          const snippetLines = lines.slice(start, end).map((l, idx) => `${start + idx + 1}: ${l}`);
          snippet = `\n[Code Snippet around line ${c.line} of ${c.fileName}]:\n\`\`\`\n${snippetLines.join("\n")}\n\`\`\``;
        }
        return `[User Comment on ${c.fileName} at line ${c.line}]: "${c.text}"${snippet}`;
      })
      .join("\n\n");
    sections.push(`Code Comments Context:\n${commentCtx}`);
  }

  if (sections.length === 0) return rawText;
  return `${sections.join("\n\n")}\n\nUser Question:\n${rawText}`;
};

// Session-level tool definitions cache to avoid re-fetching on every message
export const sessionToolsCache: Record<string, any[]> = {};
export let cachedSoulContext = "";
export let cachedMcpInfo = "";

export function clearToolsCache() {
  for (const k in sessionToolsCache) {
    delete sessionToolsCache[k];
  }
  cachedSoulContext = "";
  cachedMcpInfo = "";
  console.log("[Tools Cache] Cleared all session cached tools.");
}

import { formatToolStep, extractDomain } from "@/lib/toolFormatters";

interface UseAgentCompletionProps {
  currentSessionId: string | null;
  setCurrentSessionId: (id: string | null) => void;
  draftSessionId: string | null;
  setDraftSessionId: (id: string | null) => void;
  messages: Message[];
  setMessages: (messages: Message[] | ((prev: Message[]) => Message[])) => void;
  attachments: Attachment[];
  setAttachments: (attachments: Attachment[]) => void;
  comments: any[];
  setComments: (comments: any[] | ((prev: any[]) => any[])) => void;
  editingFile: string | null;
  setEditingFile: (file: string | null) => void;
  setIsChatActive: (active: boolean) => void;
  setChatTitle: (title: string) => void;
  setSessionsList: (sessions: any[] | ((prev: any[]) => any[])) => void;
  selectedModel: string;
  selectedVariant: string;
  activeFileVersions: Record<string, number>;
  setActiveFileVersions: (
    versions: Record<string, number> | ((prev: Record<string, number>) => Record<string, number>)
  ) => void;
  setActiveFile: React.Dispatch<React.SetStateAction<{ name: string; code: string } | null>>;
  workspaceFiles?: Record<string, WorkspaceFileEntry>;
  setWorkspaceFiles?: React.Dispatch<React.SetStateAction<Record<string, WorkspaceFileEntry>>>;
  hasVisitedRef: React.MutableRefObject<boolean>;
  abortControllerRef: React.MutableRefObject<AbortController | null>;
  sessionArtifacts: any[];
  setShowArtifactsPanel: (show: boolean) => void;
  setJumpToLine: (line: number | null) => void;
  loginEmail: string;
  targetAgent?: string | null;
  createSessionBotId?: string | null;
}

export default function useAgentCompletion({
  currentSessionId,
  setCurrentSessionId,
  draftSessionId,
  setDraftSessionId,
  messages,
  setMessages,
  attachments,
  setAttachments,
  comments,
  setComments,
  editingFile,
  setEditingFile,
  setIsChatActive,
  setChatTitle,
  setSessionsList,
  selectedModel,
  selectedVariant,
  activeFileVersions,
  setActiveFileVersions,
  setActiveFile,
  workspaceFiles = {},
  setWorkspaceFiles,
  hasVisitedRef,
  abortControllerRef,
  sessionArtifacts,
  setShowArtifactsPanel,
  setJumpToLine,
  loginEmail,
  targetAgent = null,
  createSessionBotId = null,
}: UseAgentCompletionProps) {
  const [isStreaming, setIsStreaming] = React.useState(false);
  const activeMissionIdRef = React.useRef<string | null>(null);
  const messagesRef = React.useRef<Message[]>(messages);
  React.useEffect(() => {
    messagesRef.current = messages;
  }, [messages]);
  const [buildMode, _setBuildModeState] = React.useState<"Work" | "Plan">(getStoredBuildMode);
  // Ref mirrors buildMode state so streaming closures always read the live value (no stale closure)
  const buildModeRef = React.useRef<"Work" | "Plan">(buildMode);

  React.useEffect(() => {
    buildModeRef.current = buildMode;
  }, [buildMode]);

  // Listen for global build mode changes (e.g. from dropdowns across unmounted/remounted UI)
  React.useEffect(() => {
    const handleGlobalChange = (e: any) => {
      const mode = e.detail || getStoredBuildMode();
      buildModeRef.current = mode;
      _setBuildModeState(mode);
    };
    window.addEventListener("voxkage_build_mode_change", handleGlobalChange);
    return () => window.removeEventListener("voxkage_build_mode_change", handleGlobalChange);
  }, []);

  const setBuildMode = React.useCallback((mode: "Work" | "Plan") => {
    buildModeRef.current = mode;
    _setBuildModeState(mode);
    setStoredBuildMode(mode);
    try {
      const token = getToken();
      const apiBase = BACKEND_URL;
      if (token) {
        fetch(`${apiBase}/user/settings-profile`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${token}`
          },
          body: JSON.stringify({ build_mode: mode })
        }).catch((err) => console.error("Failed to sync build_mode:", err));
      }
    } catch (err) {
      console.warn("build_mode sync error:", err);
    }
  }, []);
  const [sessionTasksMap, setSessionTasksMap] = React.useState<Record<string, any[]>>({});
  const taskDismissTimersRef = React.useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  const setSessionTasks = React.useCallback((targetSessionId: string | null, updater: any[] | ((prev: any[]) => any[])) => {
    if (!targetSessionId) return;
    setSessionTasksMap((prevMap) => {
      const currentList = prevMap[targetSessionId] || [];
      const nextList = typeof updater === "function" ? updater(currentList) : updater;

      if (taskDismissTimersRef.current[targetSessionId]) {
        clearTimeout(taskDismissTimersRef.current[targetSessionId]);
        delete taskDismissTimersRef.current[targetSessionId];
      }

      if (!nextList || nextList.length === 0) {
        if (typeof window !== "undefined") {
          localStorage.removeItem(`voxkage_tasks_${targetSessionId}`);
        }
        const copy = { ...prevMap };
        delete copy[targetSessionId];
        return copy;
      }

      if (typeof window !== "undefined") {
        try {
          localStorage.setItem(`voxkage_tasks_${targetSessionId}`, JSON.stringify(nextList));
        } catch {}
      }

      if (nextList.every((t: any) => t.status === "completed")) {
        taskDismissTimersRef.current[targetSessionId] = setTimeout(() => {
          setSessionTasksMap((latestMap) => {
            const copy = { ...latestMap };
            delete copy[targetSessionId];
            return copy;
          });
          if (typeof window !== "undefined") {
            localStorage.removeItem(`voxkage_tasks_${targetSessionId}`);
          }
          delete taskDismissTimersRef.current[targetSessionId];
        }, 2000);
      }

      return { ...prevMap, [targetSessionId]: nextList };
    });
  }, []);

  React.useEffect(() => {
    if (!currentSessionId || typeof window === "undefined") return;
    setSessionTasksMap((prevMap) => {
      if (prevMap[currentSessionId]) return prevMap;
      try {
        const saved = localStorage.getItem(`voxkage_tasks_${currentSessionId}`);
        if (!saved) return prevMap;
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0 && !parsed.every((t: any) => t.status === "completed")) {
          return { ...prevMap, [currentSessionId]: parsed };
        }
        localStorage.removeItem(`voxkage_tasks_${currentSessionId}`);
      } catch {}
      return prevMap;
    });
  }, [currentSessionId]);

  const activeTasks = React.useMemo(
    () => (currentSessionId ? sessionTasksMap[currentSessionId] || [] : []),
    [currentSessionId, sessionTasksMap]
  );

  const setActiveTasks = React.useCallback(
    (updater: any[] | ((prev: any[]) => any[])) => {
      setSessionTasks(currentSessionId, updater);
    },
    [currentSessionId, setSessionTasks]
  );

  const parseTaskListBlock = (rawContent: string): any[] => {
    const taskMatch = rawContent.match(/<task_list>([\s\S]*?)<\/task_list>/i);
    if (!taskMatch) return [];
    const lines = taskMatch[1].split("\n");
    const parsedTasks: any[] = [];
    lines.forEach((line, tIdx) => {
      const trimmed = line.trim();
      if (/^-\s*\[(?: |x|\/)\]/i.test(trimmed)) {
        const isDone = /^-\s*\[x\]/i.test(trimmed);
        const isInProg = /^-\s*\[\/\]/i.test(trimmed);
        const taskText = trimmed.replace(/^-\s*\[(?: |x|\/)\]\s*/i, "").trim();
        if (taskText) {
          parsedTasks.push({
            id: `task-${tIdx}-${Date.now()}`,
            text: taskText,
            status: isDone ? "completed" : isInProg ? "in_progress" : tIdx === 0 ? "in_progress" : "pending",
          });
        }
      }
    });
    return parsedTasks;
  };

  const applyUpdateTaskListTool = (targetSessionId: string, tc: any) => {
    if (!targetSessionId || tc?.function?.name !== "update_task_list") return;
    let args: any = {};
    try {
      args = JSON.parse(tc.function.arguments || "{}");
    } catch {
      return;
    }
    const rawTasks: any[] | undefined = Array.isArray(args.tasks) ? args.tasks : undefined;
    const completedNums: number[] = Array.isArray(args.completed_tasks) ? args.completed_tasks.map(Number) : [];
    const currentNum: number | undefined = args.current_task !== undefined ? Number(args.current_task) : undefined;

    setSessionTasks(targetSessionId, (prevTasks) => {
      let next =
        rawTasks && rawTasks.length > 0
          ? rawTasks.map((t: any, idx: number) => ({
              id: `task-${idx}-${Date.now()}`,
              text: typeof t === "string" ? t : t?.text || t?.title || `Task ${idx + 1}`,
              status: (idx === 0 ? "in_progress" : "pending") as "pending" | "in_progress" | "completed",
            }))
          : [...prevTasks];

      if (next.length === 0) return next;

      const completedSet = new Set(completedNums.filter((n) => Number.isFinite(n) && n >= 1));
      next = next.map((t, idx) => {
        const num = idx + 1;
        if (completedSet.has(num)) {
          return { ...t, status: "completed" as const };
        }
        if (currentNum !== undefined && num === currentNum && t.status !== "completed") {
          return { ...t, status: "in_progress" as const };
        }
        return t;
      });

      if (currentNum === undefined && !next.some((t) => t.status === "in_progress")) {
        const nextIdx = next.findIndex((t) => t.status === "pending");
        if (nextIdx !== -1) {
          next[nextIdx] = { ...next[nextIdx], status: "in_progress" as const };
        }
      }

      return next;
    });
  };
  // Store real Word doc_state objects keyed by filename (e.g. "doc.docx" -> JSON string)
  const [wordArtifacts, setWordArtifacts] = React.useState<Map<string, string>>(new Map());

  const resolveModelInfo = (name: string): { modelId: string; provider: "kilo"; originalName: string } => {
    const clean = (name || "").trim();
    if (!clean) return { modelId: "kilo-auto/free", provider: "kilo", originalName: "Auto Free" };

    const legacy = new Set([
      "deepseek v4 flash",
      "deepseek-v4-flash-free",
      "deepseek-flash",
      "gemini 3.5 flash",
      "gemini-3.5-flash",
      "claude 4.6 sonnet",
      "claude-sonnet-4",
      "mimo 2.5 free",
      "mimo-v2.5-free",
    ]);
    if (legacy.has(clean.toLowerCase())) {
      return { modelId: "kilo-auto/free", provider: "kilo", originalName: "Auto Free" };
    }

    if (typeof window !== "undefined") {
      try {
        const cached = localStorage.getItem("voxkage_cached_models");
        if (cached) {
          const list = JSON.parse(cached);
          const match = list.find((m: any) => m.name === clean || m.api_key === clean);
          if (match) {
            return {
              modelId: match.api_key || match.name,
              provider: "kilo",
              originalName: clean,
            };
          }
        }
      } catch (e) {}
    }

    return { modelId: clean, provider: "kilo", originalName: clean };
  };

  const modelNameToKey = (name: string): string => {
    return resolveModelInfo(name).modelId;
  };

  const handleStopGeneration = () => {
    setIsStreaming(false);
    if (activeMissionIdRef.current) {
      const mId = activeMissionIdRef.current;
      activeMissionIdRef.current = null;
      cancelManagerMissionApi(mId).catch((err) =>
        console.warn("Mission cancel notice:", err)
      );
    }
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setMessages((prev) => {
      if (prev.length === 0) return prev;
      const copy = [...prev];
      const lastIdx = copy.length - 1;
      const last = copy[lastIdx];
      if (last && last.role === "assistant" && last.status !== "completed") {
        copy[lastIdx] = {
          ...last,
          status: "completed",
        };
      }
      return copy;
    });
  };

  const handleSendMessage = async (text: string) => {
    if (!text.trim()) return;
    setIsStreaming(true);
    hasVisitedRef.current = true;

    // BULLETPROOF: If the PromptInput tagged this as [PLAN MODE], force-sync the ref
    // so the streaming closure & backend payload always see the correct mode,
    // regardless of React state batching timing.
    if (text.startsWith("[PLAN MODE]")) {
      buildModeRef.current = "Plan";
      _setBuildModeState("Plan");
    }

    let sessionId = currentSessionId;
    let finalAttachments = [...attachments];

    // Build the user message content
    let userMsgContent = text;
    if (finalAttachments.length > 0) {
      const xmlParts = ["<attachments>"];
      finalAttachments.forEach((att) => {
        const fn = att.filename.replace(/"/g, "&quot;");
        const on = att.original_name.replace(/"/g, "&quot;");
        const url = att.url.replace(/"/g, "&quot;");
        const tp = att.type.replace(/"/g, "&quot;");
        const sz = String(att.size);
        const pg = att.num_pages ? String(att.num_pages) : "";
        xmlParts.push(
          `  <attachment filename="${fn}" original_name="${on}" url="${url}" type="${tp}" size="${sz}" num_pages="${pg}" />`
        );
      });
      xmlParts.push("</attachments>");
      userMsgContent = `${text}\n\n${xmlParts.join("\n")}`;
    }

    const userMsg: Message = {
      id: `user-${Date.now()}`,
      role: "user",
      content: userMsgContent,
    };

    const assistantMsg: Message = {
      id: `assistant-${Date.now()}`,
      role: "assistant",
      content: "",
      status: "thinking",
      thinkingDuration: 0,
      thinkingStart: Date.now(),
      thinkingSteps: text.trim() === "/compact" ? [{ id: "step-compact-1", label: "Compacting session context...", status: "pending" }] : [],
    };

    // Transition UI instantly to chat screen
    setAttachments([]);
    setComments([]);
    setEditingFile(null);
    setIsChatActive(true);
    setMessages((prev) => [...prev, userMsg, assistantMsg]);

    // Handle /compact slash command interceptor directly
    if (text.trim() === "/compact") {
      const runCompaction = async (actualSessionId: string) => {
        try {
          const compRes = await compactSession(actualSessionId, modelNameToKey(selectedModel));
          setMessages((prev) => {
            const copy = [...prev];
            const idx = copy.findIndex((m) => m.id === assistantMsg.id);
            if (idx !== -1) {
              copy[idx].content = compRes.full_message || `\n[Chat history has been successfully compacted.]\n\n**Compaction Summary Brief:**\n${compRes.summary}\n`;
              copy[idx].status = "completed";
              copy[idx].thinkingSteps = [
                { id: "step-compact-1", label: "Compacting session context...", status: "success" }
              ];
              copy[idx].thinkingDuration = 1.2;
            }
            return copy;
          });
        } catch (compactErr: any) {
          console.error("Compaction failed:", compactErr);
          setMessages((prev) => {
            const copy = [...prev];
            const idx = copy.findIndex((m) => m.id === assistantMsg.id);
            if (idx !== -1) {
              copy[idx].content = `[Compaction Error: ${compactErr.message || "Failed to compact session history"}]`;
              copy[idx].status = "completed";
              copy[idx].thinkingSteps = [
                { id: "step-compact-1", label: "Compacting session context...", status: "failed" }
              ];
            }
            return copy;
          });
        }
      };

      if (!sessionId) {
        try {
          const newSess = await createSession("/compact", createSessionBotId);
          setCurrentSessionId(newSess.id);
          setChatTitle("/compact");
          setSessionsList((prev) => [newSess, ...prev]);
          runCompaction(newSess.id);
        } catch (err: any) {
          console.error("Failed to create session for compaction:", err);
        }
      } else {
        runCompaction(sessionId);
      }
      return;
    }

    // Durable HF Spaces @Manager Swarm Orchestration path (survives tab/phone close)
    const isManagerMention = /(?:^|[\s\u00A0])@Manager\b/i.test(text);
    const shouldRouteToManagerOrchestrator =
      targetAgent === "@Manager" || (isManagerMention && !text.trim().startsWith("/compact"));

    if (shouldRouteToManagerOrchestrator) {
      setMessages((prev) => {
        const copy = [...prev];
        const idx = copy.findIndex((m) => m.id === assistantMsg.id);
        if (idx !== -1) {
          copy[idx] = {
            ...copy[idx],
            senderAgent: "@Manager",
            thinkingSteps: [
              {
                id: "step-mgr-init",
                label: "@Manager inspecting permanent bots & planning...",
                shortLabel: "@Manager is planning...",
                status: "pending",
              },
            ],
          };
        }
        return copy;
      });

      try {
        const activeDraft = draftSessionId;
        const dispatchRes = await dispatchManagerMissionApi({
          origin_session_id: sessionId,
          message: text.trim(),
          model: selectedModel,
          variant: selectedVariant,
          attachments: finalAttachments,
          source: targetAgent === "@Manager" ? "bots" : "home",
        });

        activeMissionIdRef.current = dispatchRes.mission_id || null;
        const targetSid = dispatchRes.session_id;
        if (!sessionId && targetSid) {
          setCurrentSessionId(targetSid);
          const createdSess = dispatchRes.session;
          if (createdSess) {
            setChatTitle(createdSess.name || "@Manager");
            setSessionsList((prev) => [createdSess, ...prev]);
          }
          if (activeDraft) {
            try {
              await adoptDraftFiles(targetSid, activeDraft);
            } catch {}
            setDraftSessionId(null);
          }
        } else if (sessionId) {
          setSessionsList((prev) =>
            prev.map((s) => (s.id === sessionId ? { ...s, has_manager: true } : s))
          );
        }
      } catch (mgrErr: any) {
        console.error("Failed to dispatch @Manager mission:", mgrErr);
        setIsStreaming(false);
        setMessages((prev) => {
          const copy = [...prev];
          const idx = copy.findIndex((m) => m.id === assistantMsg.id);
          if (idx !== -1) {
            copy[idx] = {
              ...copy[idx],
              content: `[System Error: ${mgrErr?.message || "Failed to start @Manager mission"}]`,
              status: "completed",
            };
          }
          return copy;
        });
      }
      return;
    }

    const activeEditingTarget = editingFile;
    const promptText = buildPromptWithWorkspaceContext(
      text,
      activeEditingTarget,
      comments,
      messages,
      workspaceFiles
    );

    // Now, run the actual request flow:
    const startAgentLoop = async (actualSessionId: string, finalAtts: any[]) => {
      let finalAssistantContent = "";
      let activeAssistantMsgId = assistantMsg.id;

      try {
        if (
          actualSessionId &&
          (!sessionToolsCache[actualSessionId] || sessionToolsCache[actualSessionId].length === 0) &&
          sessionToolsCache["__boot_tools__"] &&
          sessionToolsCache["__boot_tools__"].length > 0
        ) {
          sessionToolsCache[actualSessionId] = sessionToolsCache["__boot_tools__"];
        }

        const hasToolsCached = !!(actualSessionId && sessionToolsCache[actualSessionId] && sessionToolsCache[actualSessionId].length > 0);

        const initialInfo = resolveModelInfo(selectedModel);

        const prepRes = await prepareSessionPayload(
          actualSessionId,
          promptText,
          finalAtts,
          initialInfo.modelId,
          selectedVariant,
          hasToolsCached,
          buildModeRef.current === "Plan",
          activeEditingTarget,
          targetAgent
        );

        const responderAgent: string | undefined =
          prepRes.responding_agent || (targetAgent || undefined);

        if (responderAgent) {
          setMessages((prev) =>
            prev.map((m) =>
              m.id === activeAssistantMsgId ? { ...m, senderAgent: responderAgent } : m
            )
          );
          if (responderAgent === "@Manager") {
            setSessionsList((prev) =>
              prev.map((s) => (s.id === actualSessionId ? { ...s, has_manager: true } : s))
            );
          }
        }

        let messagesPayload = prepRes.messages;
        const activeModelId = prepRes.model || initialInfo.modelId;
        const variantOverrides = prepRes.variant_overrides;

        let tools = prepRes.tools;
        if (hasToolsCached) {
          tools = sessionToolsCache[actualSessionId];
        } else if (prepRes.tools) {
          sessionToolsCache[actualSessionId] = prepRes.tools;
        }

        const activeProvider = "kilo";
        const activeKey = getToken();
        if (!activeKey) {
          throw new Error("Session expired. Please sign in again.");
        }

        let targetUrl = "/api/completions/proxy";

        let loopCount = 0;
        const maxLoop = 16;
        const accumulatedCreatedFiles: Record<string, string> = {};
        let liveWorkspaceSnapshot: Record<string, WorkspaceFileEntry> = { ...workspaceFiles };
        let hasTouchedWebFiles = false;
        let previewVerifiedDirty = false;
        let lastParsedTaskXml = "";
        const controller = new AbortController();
        abortControllerRef.current = controller;

        while (loopCount < maxLoop) {
          loopCount++;

          const body: any = {
            model: activeModelId,
            messages: messagesPayload,
            stream: true,
            ...variantOverrides,
          };

          const isAgentic = (selectedVariant || "High").toUpperCase() in { HIGH: 1, XHIGH: 1, MAX: 1 };
          if (isAgentic && tools && tools.length > 0) {
            body.tools = tools;
            body.tool_choice = "auto";
          }

          let res: Response | null = null;
          let lastFetchError: any = null;
          let currentContent = "";
          let currentReasoning = "";
          let currentToolCalls: any[] = [];
          const maxAttempts = 10;
          const retryDelayMs = 3000;

          for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            if (controller.signal.aborted) break;

            try {
              res = await fetch(targetUrl, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  Authorization: `Bearer ${activeKey}`,
                  "x-provider": activeProvider,
                },
                body: JSON.stringify(body),
                signal: controller.signal,
              });

              if (!res.ok) {
                const status = res.status;
                const errText = await res.text();
                lastFetchError = new Error(`Provider Error (HTTP ${status}): ${errText}`);
                console.warn(`[Completion] Attempt ${attempt}/${maxAttempts} failed with status ${status}. Retrying same model in 3s...`);
                if (attempt < maxAttempts) {
                  await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
                  continue;
                }
                break;
              }

              const reader = res.body?.getReader();
              if (!reader) {
                lastFetchError = new Error("Response body is not readable.");
                if (attempt < maxAttempts) {
                  await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
                  continue;
                }
                break;
              }

              const decoder = new TextDecoder("utf-8");
              let buffer = "";
              let streamHadError = false;
              let sseErrorMsg = "";
              currentContent = "";
              currentToolCalls = [];

              while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split("\n");
                buffer = lines.pop() || "";

                for (const line of lines) {
                  const cleanLine = line.trim();
                  if (!cleanLine) continue;
                  if (cleanLine === "data: [DONE]") break;

                  if (cleanLine.startsWith("data:")) {
                    const sseData = cleanLine.substring(5).trim();
                    if (!sseData) continue;

                    // Detect error payloads inside 200 SSE responses from proxy
                    if (sseData.startsWith("Error") || sseData.includes('"error"')) {
                      try {
                        const parsedErr = JSON.parse(sseData.startsWith("Error") ? sseData.substring(sseData.indexOf("{")) : sseData);
                        sseErrorMsg = parsedErr.error?.message || parsedErr.message || sseData;
                      } catch (_) {
                        sseErrorMsg = sseData;
                      }
                      streamHadError = true;
                      break;
                    }

                    try {
                      const dataJson = JSON.parse(sseData);
                      const choice = dataJson.choices?.[0];
                      if (!choice) continue;

                      const delta = choice.delta;

                      // Capture reasoning / thinking stream tokens
                      const reasoningPiece = delta?.reasoning_content || delta?.reasoning || delta?.thought || "";
                      if (reasoningPiece) {
                        currentReasoning += reasoningPiece;
                        setMessages((prev) => {
                          if (prev.length === 0) return prev;
                          const copy = [...prev];
                          const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
                          if (idx !== -1) {
                            copy[idx].thinkingContent = currentReasoning;
                            copy[idx].status = "thinking";

                            const steps = copy[idx].thinkingSteps ? [...copy[idx].thinkingSteps] : [];
                            const turnThoughtId = `thought-turn-${loopCount}-${activeAssistantMsgId}`;
                            const tIdx = steps.findIndex((s) => s.id === turnThoughtId);
                            
                            const thoughtLabel = loopCount === 1 
                              ? "Initial Analysis & Strategy" 
                              : loopCount === 2 
                                ? "Evaluating findings & planning next step"
                                : `Synthesizing findings & formulating response (Turn ${loopCount})`;
                            const thoughtShortLabel = loopCount === 1 
                              ? "Analyzing query..." 
                              : loopCount === 2
                                ? "Evaluating findings..."
                                : "Synthesizing response...";

                            if (tIdx === -1) {
                              steps.push({
                                id: turnThoughtId,
                                label: thoughtLabel,
                                shortLabel: thoughtShortLabel,
                                status: "pending",
                                type: "thought",
                                thoughtText: currentReasoning,
                              });
                            } else {
                              steps[tIdx] = {
                                ...steps[tIdx],
                                thoughtText: currentReasoning,
                                status: "pending",
                              };
                            }
                            copy[idx].thinkingSteps = steps;
                          }
                          return copy;
                        });
                      }

                      if (delta?.content) {
                        currentContent += delta.content;
                        finalAssistantContent += delta.content;
                        if (buildModeRef.current === "Work") {
                          const xmlMatch = finalAssistantContent.match(/<task_list>[\s\S]*?<\/task_list>/i);
                          if (xmlMatch && xmlMatch[0] !== lastParsedTaskXml) {
                            lastParsedTaskXml = xmlMatch[0];
                            const parsedTasks = parseTaskListBlock(xmlMatch[0]);
                            if (parsedTasks.length > 0) {
                              setSessionTasks(actualSessionId, parsedTasks);
                            }
                          }
                        }
                        setMessages((prev) => {
                          if (prev.length === 0) return prev;
                          const copy = [...prev];
                          const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
                          if (idx !== -1) {
                            // If any synthesis or reasoning step is pending, mark it success on first content arrival
                            if (copy[idx].thinkingSteps) {
                              copy[idx].thinkingSteps = copy[idx].thinkingSteps.map((s) =>
                                s.status === "pending" ? { ...s, status: "success" } : s
                              );
                            }
                            const precedingUserMsg = copy[idx - 1];
                            const isPlanModeMessage = buildModeRef.current === "Plan" || 
                              (precedingUserMsg && precedingUserMsg.content && (precedingUserMsg.content.includes("[PLAN MODE]") || precedingUserMsg.content.includes("/plan")));

                            // Enforce mode check: ALWAYS render plan card if user is in Plan mode!
                            if (isPlanModeMessage) {
                              copy[idx].type = "plan";
                              const planMatch = finalAssistantContent.match(/<plan(?:\s+title=["']([^"']+)["'])?>([\s\S]*)/i);
                              if (planMatch) {
                                copy[idx].planTitle = planMatch[1] || "Implementation Plan";
                                copy[idx].content = planMatch[2].replace(/<\/plan>/g, "").trim();
                              } else {
                                const firstLine = finalAssistantContent.trim().split("\n")[0] || "";
                                const headingMatch = firstLine.match(/^(?:#+\s*|\*\*\s*)([^\*\n#]+)/);
                                copy[idx].planTitle = headingMatch ? headingMatch[1].trim() : "Implementation Plan";
                                copy[idx].content = finalAssistantContent.trim();
                              }
                            } else if (buildModeRef.current === "Work") {
                              let cleanContent = finalAssistantContent
                                .replace(/<plan(?:\s+title=["'][^"']+["'])?>/gi, "")
                                .replace(/<\/plan>/gi, "");
                              
                              if (finalAssistantContent.includes("<task_list>")) {
                                const taskMatch = finalAssistantContent.match(/<task_list>([\s\S]*?)<\/task_list>/i);
                                if (taskMatch) {
                                  const lines = taskMatch[1].split("\n");
                                  const parsedTasks: any[] = [];
                                  lines.forEach((line, tIdx) => {
                                    const trimmed = line.trim();
                                    if (trimmed.startsWith("- [ ]") || trimmed.startsWith("- [x]") || trimmed.startsWith("- [/]")) {
                                      const isDone = trimmed.startsWith("- [x]");
                                      const isInProg = trimmed.startsWith("- [/]");
                                      const taskText = trimmed.replace(/^-\s*\[[ x/\]]\s*/i, "").trim();
                                      if (taskText) {
                                        parsedTasks.push({
                                          id: `task-${tIdx}-${Date.now()}`,
                                          text: taskText,
                                          status: isDone ? "completed" : isInProg ? "in_progress" : tIdx === 0 ? "in_progress" : "pending",
                                        });
                                      }
                                    }
                                  });
                                  if (parsedTasks.length > 0) {
                                    setActiveTasks(parsedTasks);
                                  }
                                  cleanContent = cleanContent.replace(/<task_list>[\s\S]*?<\/task_list>/gi, "").trim();
                                }
                              }

                              copy[idx].content = cleanContent;
                            }
                            copy[idx].status = "streaming";
                          }
                          return copy;
                        });
                      }

                      if (delta?.tool_calls) {
                        delta.tool_calls.forEach((tc: any) => {
                          const tcIdx = tc.index ?? 0;
                          while (currentToolCalls.length <= tcIdx) {
                            currentToolCalls.push({
                              id: "",
                              type: "function",
                              function: { name: "", arguments: "" },
                            });
                          }
                          if (tc.id) currentToolCalls[tcIdx].id = tc.id;
                          if (tc.function?.name) currentToolCalls[tcIdx].function.name = tc.function.name;
                          if (tc.function?.arguments)
                            currentToolCalls[tcIdx].function.arguments += tc.function.arguments;
                        });
                      }
                    } catch (jsonErr) {}
                  }
                }
                if (streamHadError) break;
              }

              if (streamHadError) {
                lastFetchError = new Error(`Provider Stream Error: ${sseErrorMsg}`);
                console.warn(`[Completion] Stream error on attempt ${attempt}/${maxAttempts} (${sseErrorMsg}). Retrying same model in 3s...`);
                if (attempt < maxAttempts) {
                  await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
                  continue;
                }
                break;
              }

              // Successfully read stream
              lastFetchError = null;
              break;

            } catch (fetchErr: any) {
              if (targetUrl !== "/api/completions/proxy") {
                console.warn("Custom proxy failed to fetch, trying local proxy fallback...");
                targetUrl = "/api/completions/proxy";
                attempt--;
                continue;
              }
              lastFetchError = fetchErr;
              console.warn(`[Completion] Attempt ${attempt}/${maxAttempts} exception: ${fetchErr.message}. Retrying in 3s...`, fetchErr);
              if (attempt < maxAttempts) {
                await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
              }
            }
          }

          if (lastFetchError) {
            throw lastFetchError;
          }

          // Fallback: If no content was streamed but model produced reasoning or stopped, ensure response is not empty
          if (!finalAssistantContent.trim() && currentReasoning.trim() && currentToolCalls.length === 0) {
            finalAssistantContent = currentReasoning.trim();
            setMessages((prev) => {
              if (prev.length === 0) return prev;
              const copy = [...prev];
              const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
              if (idx !== -1) {
                copy[idx].content = finalAssistantContent;
              }
              return copy;
            });
          }

          if (currentToolCalls.length > 0) {
            setMessages((prev) => {
              if (prev.length === 0) return prev;
              const copy = [...prev];
              const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
              if (idx !== -1) {
                const steps = copy[idx].thinkingSteps ? [...copy[idx].thinkingSteps] : [];
                // Mark the current turn's thought step as completed (success)
                const turnThoughtId = `thought-turn-${loopCount}-${activeAssistantMsgId}`;
                const tIdx = steps.findIndex((s) => s.id === turnThoughtId);
                if (tIdx !== -1) {
                  steps[tIdx] = { ...steps[tIdx], status: "success" };
                }

                currentToolCalls.forEach((tc) => {
                  const formatted = formatToolStep(tc);
                  const existing = steps.some((s) => s.id === formatted.id || (s.toolName === formatted.toolName && s.label === formatted.label));
                  if (!existing) {
                    steps.push(formatted);
                  }
                });
                copy[idx].thinkingSteps = steps;
                copy[idx].status = "thinking";
              }
              return copy;
            });

            currentToolCalls.forEach((tc) => applyUpdateTaskListTool(actualSessionId, tc));

            const backendToolCalls = currentToolCalls.filter((tc) => (tc.function?.name || tc.name) !== "verify_preview");
            const previewToolCalls = currentToolCalls.filter((tc) => (tc.function?.name || tc.name) === "verify_preview");

            const toolExecRes = backendToolCalls.length > 0
              ? await executeBackendTools(actualSessionId, backendToolCalls)
              : { results: [], tags: {}, created_files: {}, deleted_files: [], workspace_files: liveWorkspaceSnapshot };

            if (toolExecRes.workspace_files && typeof toolExecRes.workspace_files === "object") {
              liveWorkspaceSnapshot = { ...toolExecRes.workspace_files };
              setWorkspaceFiles?.(liveWorkspaceSnapshot);
            }

            if (Array.isArray(toolExecRes.deleted_files) && toolExecRes.deleted_files.length > 0) {
              for (const delName of toolExecRes.deleted_files) {
                delete accumulatedCreatedFiles[delName];
                finalAssistantContent = stripFileCodeFence(finalAssistantContent, delName);
                setActiveFile((prev) => (prev && prev.name.toLowerCase() === delName.toLowerCase() ? null : prev));
              }
            }

            const createdFiles = toolExecRes.created_files;
            if (createdFiles && typeof createdFiles === "object") {
              Object.assign(accumulatedCreatedFiles, createdFiles);
              for (const [fname, fcode] of Object.entries(createdFiles)) {
                if (!fname || typeof fcode !== "string") continue;
                if (isRunnableWebFile(fname)) {
                  hasTouchedWebFiles = true;
                  previewVerifiedDirty = true;
                }
                finalAssistantContent = upsertFileCodeFence(finalAssistantContent, fname, fcode);
                setActiveFile((prev) =>
                  prev && prev.name.toLowerCase() === fname.toLowerCase()
                    ? { name: fname, code: fcode }
                    : prev
                );
              }
            }

            // Build current files map for live browser sandbox verification
            const rawFilesMap: Record<string, string> = {};
            for (const [k, meta] of Object.entries(liveWorkspaceSnapshot)) {
              if (meta && typeof meta.code === "string") rawFilesMap[k] = meta.code;
            }
            for (const [k, codeStr] of Object.entries(accumulatedCreatedFiles)) {
              if (typeof codeStr === "string") rawFilesMap[k] = codeStr;
            }

            for (const ptc of previewToolCalls) {
              let entryArg = "";
              try {
                const parsedArgs = JSON.parse(ptc.function?.arguments || "{}");
                entryArg = parsedArgs.entry_file || "";
              } catch (_) {}
              const previewCheck = await runHiddenPreviewVerification({
                entryFile: entryArg,
                filesMap: rawFilesMap,
              });
              if (previewCheck.entry_file && liveWorkspaceSnapshot[previewCheck.entry_file]) {
                liveWorkspaceSnapshot[previewCheck.entry_file] = {
                  ...liveWorkspaceSnapshot[previewCheck.entry_file],
                  runtime_verified: previewCheck.runtime_verified,
                };
                setWorkspaceFiles?.({ ...liveWorkspaceSnapshot });
              }
              if (previewCheck.runtime_verified) {
                previewVerifiedDirty = false;
              } else {
                previewVerifiedDirty = true;
              }
              toolExecRes.results.push({
                role: "tool",
                tool_call_id: ptc.id,
                content: JSON.stringify(previewCheck),
              });
            }

            // Preserve original tool_call order in messagesPayload
            const orderedResults = currentToolCalls
              .map((tc) => toolExecRes.results.find((r: any) => r.tool_call_id === tc.id))
              .filter(Boolean);

            messagesPayload.push({
              role: "assistant",
              content: currentContent || null,
              tool_calls: currentToolCalls,
            });

            orderedResults.forEach((r: any) => {
              messagesPayload.push(r);
            });

            setMessages((prev) => {
              if (prev.length === 0) return prev;
              const copy = [...prev];
              const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
              if (idx !== -1) {
                const steps = copy[idx].thinkingSteps ? [...copy[idx].thinkingSteps] : [];
                const updatedSteps = steps.map((s) => {
                  const match = toolExecRes.results.find((r: any) => r.tool_call_id === s.id);
                  if (match) {
                    let isError = match.content && match.content.startsWith("Error");
                    let parsedResults = null;
                    let items = s.items ? [...s.items] : [];
                    try {
                      if (!isError && match.content) {
                        parsedResults = JSON.parse(match.content);
                        if (parsedResults && (parsedResults.status === "error" || parsedResults.valid === false || parsedResults.runtime_verified === false)) {
                          isError = true;
                        }
                        if (Array.isArray(parsedResults)) {
                          const resultItems = parsedResults.map((r: any) => ({
                            title: r.title || r.url || "",
                            url: r.url || "",
                            domain: extractDomain(r.url),
                            snippet: r.snippet || "",
                          }));
                          // Preserve queries and append discovered links
                          items = [...items, ...resultItems];
                        }
                      }
                    } catch (_) {}

                    return {
                      ...s,
                      status: isError ? ("failed" as const) : ("success" as const),
                      resultContent: parsedResults || match.content,
                      items,
                    };
                  }
                  return s;
                });

                copy[idx].thinkingSteps = updatedSteps;
              }
              const inserted = extractVisibleMessagesFromToolResults(toolExecRes.results);
              return insertVisibleMessagesBeforeAnchor(copy, activeAssistantMsgId, inserted);
            });

            const tags = toolExecRes.tags || {};
            if (tags.map_tag) finalAssistantContent += `\n\n${tags.map_tag}`;
            if (tags.weather_tag) finalAssistantContent += `\n\n${tags.weather_tag}`;
            if (tags.chart_tag) finalAssistantContent += `\n\n${tags.chart_tag}`;
            if (tags.timeline_tag) finalAssistantContent += `\n\n${tags.timeline_tag}`;
            if (tags.sources_tag) {
              finalAssistantContent = finalAssistantContent
                .replace(/<Sources[\s\S]*?\/>/gi, "")
                .trim();
              finalAssistantContent += `\n\n${tags.sources_tag}`;
            }

            // Extract Word artifacts from tool results so preview shows real content
            // Also embed as fenced block in finalAssistantContent so it persists to Supabase (mirrors code file persistence)
            toolExecRes.results.forEach((r: any) => {
              try {
                const parsed = JSON.parse(r.content || "{}");
                if (parsed.artifact && parsed.artifact.type === "word" && parsed.artifact.name && parsed.artifact.content) {
                  const artName = parsed.artifact.name as string;
                  const artContent = parsed.artifact.content as string;
                  // 1. Update live RAM preview
                  setWordArtifacts((prev) => {
                    const next = new Map(prev);
                    next.set(artName, artContent);
                    return next;
                  });
                  // 2. Embed as fenced block so logAssistantResponse saves it to Supabase
                  const wordBlock = `\n\n\`\`\`word ${artName}\n${artContent}\n\`\`\``;
                  if (!finalAssistantContent.includes(`\`\`\`word ${artName}`)) {
                    finalAssistantContent += wordBlock;
                  } else {
                    // Replace existing block with latest content
                    finalAssistantContent = finalAssistantContent.replace(
                      new RegExp(`\`\`\`word ${artName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?\`\`\``, "g"),
                      `\`\`\`word ${artName}\n${artContent}\n\`\`\``
                    );
                  }
                }
              } catch (_) {}
            });

            setMessages((prev) => {
              if (prev.length === 0) return prev;
              const copy = [...prev];
              const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
              if (idx !== -1) {
                copy[idx].content = finalAssistantContent;
              }
              return copy;
            });
          } else {
            // Enforced zero-console-error check before presenting generated/edited web files
            if (hasTouchedWebFiles && previewVerifiedDirty && loopCount < maxLoop - 1) {
              const rawFilesMap: Record<string, string> = {};
              for (const [k, meta] of Object.entries(liveWorkspaceSnapshot)) {
                if (meta && typeof meta.code === "string") rawFilesMap[k] = meta.code;
              }
              for (const [k, codeStr] of Object.entries(accumulatedCreatedFiles)) {
                if (typeof codeStr === "string") rawFilesMap[k] = codeStr;
              }

              const gateStepId = `verify-gate-${loopCount}-${activeAssistantMsgId}`;
              setMessages((prev) => {
                const copy = [...prev];
                const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
                if (idx !== -1) {
                  const steps = copy[idx].thinkingSteps ? [...copy[idx].thinkingSteps] : [];
                  steps.push({
                    id: gateStepId,
                    label: "Verifying live browser console logs...",
                    shortLabel: "Checking preview console...",
                    status: "pending",
                    type: "code",
                    provider: "Live Sandbox",
                    toolName: "verify_preview",
                  });
                  copy[idx].thinkingSteps = steps;
                  copy[idx].status = "thinking";
                }
                return copy;
              });

              const gateCheck = await runHiddenPreviewVerification({ filesMap: rawFilesMap });
              if (gateCheck.entry_file && liveWorkspaceSnapshot[gateCheck.entry_file]) {
                liveWorkspaceSnapshot[gateCheck.entry_file] = {
                  ...liveWorkspaceSnapshot[gateCheck.entry_file],
                  runtime_verified: gateCheck.runtime_verified,
                };
                setWorkspaceFiles?.({ ...liveWorkspaceSnapshot });
              }

              setMessages((prev) => {
                const copy = [...prev];
                const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
                if (idx !== -1 && copy[idx].thinkingSteps) {
                  copy[idx].thinkingSteps = copy[idx].thinkingSteps!.map((s) =>
                    s.id === gateStepId
                      ? { ...s, status: gateCheck.runtime_verified ? "success" : "failed", resultContent: gateCheck }
                      : s
                  );
                }
                return copy;
              });

              if (!gateCheck.runtime_verified && gateCheck.errors.length > 0) {
                previewVerifiedDirty = true;
                messagesPayload.push({
                  role: "assistant",
                  content: currentContent || "",
                });
                messagesPayload.push({
                  role: "user",
                  content:
                    `[AUTOMATED RUNTIME CONSOLE CHECK FAILED for ${gateCheck.entry_file} — MUST FIX BEFORE PRESENTING]\n` +
                    `The live sandbox detected these runtime/console errors:\n- ${gateCheck.errors.join("\n- ")}\n` +
                    `Inspect exact lines with read_code_file / search_code_files, fix every error via update_code_file, re-run verify_code_file and verify_preview until 0 errors remain, then provide your concise final response.`,
                });
                // Clear earlier premature final prose so final card cleanly summarizes after fixes
                finalAssistantContent = "";
                for (const [fn, fc] of Object.entries(accumulatedCreatedFiles)) {
                  if (fc) finalAssistantContent = upsertFileCodeFence(finalAssistantContent, fn, fc);
                }
                continue;
              }
              previewVerifiedDirty = false;
            }
            break;
          }
        }

        const cleanFinalToLog = finalAssistantContent.replace(/<task_list>[\s\S]*?<\/task_list>/gi, "").trim();
        const activeSnap = messagesRef.current.find((m) => m.id === activeAssistantMsgId);
        const finalElapsed = Math.max(
          (Date.now() - (activeSnap?.thinkingStart || Date.now())) / 1000,
          0.1
        );
        const stepsForDb = serializeThinkingStepsForDb(activeSnap?.thinkingSteps);
        logAssistantResponse(
          actualSessionId,
          cleanFinalToLog,
          accumulatedCreatedFiles,
          liveWorkspaceSnapshot,
          responderAgent,
          stepsForDb,
          Number(finalElapsed.toFixed(2))
        ).catch((err) =>
          console.error("Failed to log assistant response:", err)
        );

        setSessionTasks(actualSessionId, (prevTasks) =>
          prevTasks.length > 0 ? prevTasks.map((t) => ({ ...t, status: "completed" as const })) : prevTasks
        );

        setMessages((prev) => {
          if (prev.length === 0) return prev;
          const copy = [...prev];
          const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
          if (idx !== -1) {
            copy[idx].status = "completed";
            const elapsed = (Date.now() - (copy[idx].thinkingStart || Date.now())) / 1000;
            copy[idx].thinkingDuration = Math.max(elapsed, 0.1);
          }
          return copy;
        });
      } catch (err: any) {
        if (err.name === "AbortError") return;
        setMessages((prev) => {
          if (prev.length === 0) return prev;
          const copy = [...prev];
          const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
          if (idx !== -1) {
            copy[idx].content = `[System Error: ${err.message}]`;
            copy[idx].status = "completed";
          }
          return copy;
        });
      } finally {
        abortControllerRef.current = null;
        setIsStreaming(false);
      }
    };

    // Database session creation wrapper (if needed)
    if (!sessionId) {
      try {
        const words = text.trim().split(" ");
        const defaultName = words.slice(0, 4).join(" ") + (words.length > 4 ? "..." : "");
        
        // Start session creation in the background
        createSession(defaultName, createSessionBotId).then(async (newSess) => {
          const realSessionId = newSess.id;
          setCurrentSessionId(realSessionId);
          setChatTitle(defaultName);
          setSessionsList((prev) => [newSess, ...prev]);

          // Adopt draft files if they were uploaded
          const activeDraftId = draftSessionId;
          if (activeDraftId) {
            try {
              await adoptDraftFiles(realSessionId, activeDraftId);
              finalAttachments = finalAttachments.map((att) => ({
                ...att,
                url: att.url.replace(activeDraftId, realSessionId),
              }));
              setDraftSessionId(null);
            } catch (adoptErr) {
              console.error("Failed to adopt draft files:", adoptErr);
            }
          }

          // Start loop
          startAgentLoop(realSessionId, finalAttachments);
        }).catch((e) => {
          console.error("Failed to create session on message send", e);
          setMessages((prev) => {
            if (prev.length === 0) return prev;
            const copy = [...prev];
            const idx = copy.findIndex((m) => m.id === assistantMsg.id);
            if (idx !== -1) {
              copy[idx].content = `[System Error: Failed to create database session]`;
              copy[idx].status = "completed";
            }
            return copy;
          });
        });
      } catch (e) {
        console.error("Outer session creation failure:", e);
      }
    } else {
      // Session already exists, run immediately
      startAgentLoop(sessionId, finalAttachments);
    }
  };

  const resubmitUserMessage = async (userMsgId: string, updatedContent?: string) => {
    const idx = messages.findIndex((m) => m.id === userMsgId);
    if (idx === -1) return;

    const originalUserMsg = messages[idx];
    const newText = updatedContent !== undefined ? updatedContent : originalUserMsg.content;

    try {
      let finalContent = newText;
      const attachmentsXmlStart = originalUserMsg.content.indexOf("\n\n<attachments>");
      if (attachmentsXmlStart !== -1) {
        finalContent = `${newText}${originalUserMsg.content.substring(attachmentsXmlStart)}`;
      }

      await editSessionMessage(currentSessionId!, userMsgId, finalContent);

      const truncatedMessages = messages.slice(0, idx + 1);
      truncatedMessages[idx] = {
        ...originalUserMsg,
        content: finalContent,
      };

      const newAssistantMsg: Message = {
        id: `assistant-${Date.now()}`,
        role: "assistant",
        content: "",
        status: "thinking",
        thinkingDuration: 0,
        thinkingStart: Date.now(),
        thinkingSteps: [],
      };

      setMessages([...truncatedMessages, newAssistantMsg]);

      const runClientAgentLoop = async () => {
        let finalAssistantContent = "";
        let activeAssistantMsgId = newAssistantMsg.id;

        try {
          const finalAttachments: any[] = [];
          if (attachmentsXmlStart !== -1) {
            const xmlBlock = originalUserMsg.content.substring(attachmentsXmlStart);
            const attachmentsRegex =
              /<attachment filename="([^"]+)" original_name="([^"]+)" url="([^"]+)" type="([^"]+)" size="([^"]+)"(?: num_pages="([^"]+)")? \/>/g;
            let match;
            while ((match = attachmentsRegex.exec(xmlBlock)) !== null) {
              finalAttachments.push({
                filename: match[1],
                original_name: match[2],
                url: match[3],
                type: match[4],
                size: parseInt(match[5], 10),
                num_pages: match[6] ? parseInt(match[6], 10) : undefined,
              });
            }
          }

          if (
            currentSessionId &&
            (!sessionToolsCache[currentSessionId] || sessionToolsCache[currentSessionId].length === 0) &&
            sessionToolsCache["__boot_tools__"] &&
            sessionToolsCache["__boot_tools__"].length > 0
          ) {
            sessionToolsCache[currentSessionId] = sessionToolsCache["__boot_tools__"];
          }

          const hasToolsCached = !!(currentSessionId && sessionToolsCache[currentSessionId] && sessionToolsCache[currentSessionId].length > 0);

          const initialInfo = resolveModelInfo(selectedModel);

          const prepRes = await prepareSessionPayload(
            currentSessionId!,
            newText,
            finalAttachments,
            initialInfo.modelId,
            selectedVariant,
            hasToolsCached,
            undefined,
            undefined,
            targetAgent
          );

          const responderAgent: string | undefined =
            prepRes.responding_agent || (targetAgent || undefined);

          if (responderAgent) {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === activeAssistantMsgId ? { ...m, senderAgent: responderAgent } : m
              )
            );
            if (responderAgent === "@Manager") {
              setSessionsList((prev) =>
                prev.map((s) => (s.id === currentSessionId ? { ...s, has_manager: true } : s))
              );
            }
          }

          let messagesPayload = prepRes.messages;
          const activeModelId = prepRes.model || initialInfo.modelId;
          const variantOverrides = prepRes.variant_overrides;

          let tools = prepRes.tools;
          if (hasToolsCached) {
            tools = sessionToolsCache[currentSessionId!];
          } else if (prepRes.tools) {
            sessionToolsCache[currentSessionId!] = prepRes.tools;
          }

          const activeProvider = "kilo";
          const activeKey = getToken();
          if (!activeKey) {
            throw new Error("Session expired. Please sign in again.");
          }

          let targetUrl = "/api/completions/proxy";

          let loopCount = 0;
          const maxLoop = 16;
          const accumulatedCreatedFiles: Record<string, string> = {};
          let liveWorkspaceSnapshot: Record<string, WorkspaceFileEntry> = { ...workspaceFiles };
          let hasTouchedWebFiles = false;
          let previewVerifiedDirty = false;
          let lastParsedTaskXml = "";
          const controller = new AbortController();
          abortControllerRef.current = controller;

          while (loopCount < maxLoop) {
            loopCount++;

            const body: any = {
              model: activeModelId,
              messages: messagesPayload,
              stream: true,
              ...variantOverrides,
            };

            const isAgentic =
              (selectedVariant || "High").toUpperCase() in { HIGH: 1, XHIGH: 1, MAX: 1 };
            if (isAgentic && tools && tools.length > 0) {
              body.tools = tools;
              body.tool_choice = "auto";
            }

            let res: Response | null = null;
            let lastFetchError: any = null;
            let currentContent = "";
            let currentReasoning = "";
            let currentToolCalls: any[] = [];
            const maxAttempts = 10;
            const retryDelayMs = 3000;

            for (let attempt = 1; attempt <= maxAttempts; attempt++) {
              if (controller.signal.aborted) break;

              try {
                res = await fetch(targetUrl, {
                  method: "POST",
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${activeKey}`,
                    "x-provider": activeProvider,
                  },
                  body: JSON.stringify(body),
                  signal: controller.signal,
                });

                if (!res.ok) {
                  const status = res.status;
                  const errText = await res.text();
                  lastFetchError = new Error(`Provider Error (HTTP ${status}): ${errText}`);
                  console.warn(`[Completion] Attempt ${attempt}/${maxAttempts} failed with status ${status}. Retrying same model in 3s...`);
                  if (attempt < maxAttempts) {
                    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
                    continue;
                  }
                  break;
                }

                const reader = res.body?.getReader();
                if (!reader) {
                  lastFetchError = new Error("Response body is not readable.");
                  if (attempt < maxAttempts) {
                    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
                    continue;
                  }
                  break;
                }

                const decoder = new TextDecoder("utf-8");
                let buffer = "";
                let streamHadError = false;
                let sseErrorMsg = "";
                currentContent = "";
                currentToolCalls = [];

                setMessages((prev) => {
                  if (prev.length === 0) return prev;
                  const copy = [...prev];
                  const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
                  if (idx !== -1) {
                    copy[idx].status = "streaming";
                  }
                  return copy;
                });

                while (true) {
                  const { done, value } = await reader.read();
                  if (done) break;

                  buffer += decoder.decode(value, { stream: true });
                  const lines = buffer.split("\n");
                  buffer = lines.pop() || "";

                  for (const line of lines) {
                    const cleanLine = line.trim();
                    if (!cleanLine) continue;
                    if (cleanLine === "data: [DONE]") break;

                    if (cleanLine.startsWith("data:")) {
                      const sseData = cleanLine.substring(5).trim();
                      if (!sseData) continue;

                      // Detect error payloads inside 200 SSE responses from proxy
                      if (sseData.startsWith("Error") || sseData.includes('"error"')) {
                        try {
                          const parsedErr = JSON.parse(sseData.startsWith("Error") ? sseData.substring(sseData.indexOf("{")) : sseData);
                          sseErrorMsg = parsedErr.error?.message || parsedErr.message || sseData;
                        } catch (_) {
                          sseErrorMsg = sseData;
                        }
                        streamHadError = true;
                        break;
                      }

                      try {
                        const dataJson = JSON.parse(sseData);
                        const delta = dataJson.choices?.[0]?.delta;
                        if (!delta) continue;

                        // Capture reasoning / thinking stream tokens
                        const reasoningPiece = delta?.reasoning_content || delta?.reasoning || delta?.thought || "";
                        if (reasoningPiece) {
                          currentReasoning += reasoningPiece;
                          setMessages((prev) => {
                            if (prev.length === 0) return prev;
                            const copy = [...prev];
                            const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
                            if (idx !== -1) {
                              copy[idx].thinkingContent = currentReasoning;
                              copy[idx].status = "thinking";

                              const steps = copy[idx].thinkingSteps ? [...copy[idx].thinkingSteps] : [];
                              const turnThoughtId = `thought-turn-${loopCount}-${activeAssistantMsgId}`;
                              const tIdx = steps.findIndex((s) => s.id === turnThoughtId);
                              
                              const thoughtLabel = loopCount === 1 
                                ? "Initial Analysis & Strategy" 
                                : loopCount === 2 
                                  ? "Evaluating findings & planning next step"
                                  : `Synthesizing findings & formulating response (Turn ${loopCount})`;
                              const thoughtShortLabel = loopCount === 1 
                                ? "Analyzing query..." 
                                : loopCount === 2
                                  ? "Evaluating findings..."
                                  : "Synthesizing response...";

                              if (tIdx === -1) {
                                steps.push({
                                  id: turnThoughtId,
                                  label: thoughtLabel,
                                  shortLabel: thoughtShortLabel,
                                  status: "pending",
                                  type: "thought",
                                  thoughtText: currentReasoning,
                                });
                              } else {
                                steps[tIdx] = {
                                  ...steps[tIdx],
                                  thoughtText: currentReasoning,
                                  status: "pending",
                                };
                              }
                              copy[idx].thinkingSteps = steps;
                            }
                            return copy;
                          });
                        }

                        if (delta.content) {
                          currentContent += delta.content;
                          finalAssistantContent += delta.content;
                          if (buildModeRef.current === "Work" && currentSessionId) {
                            const xmlMatch = finalAssistantContent.match(/<task_list>[\s\S]*?<\/task_list>/i);
                            if (xmlMatch && xmlMatch[0] !== lastParsedTaskXml) {
                              lastParsedTaskXml = xmlMatch[0];
                              const parsedTasks = parseTaskListBlock(xmlMatch[0]);
                              if (parsedTasks.length > 0) {
                                setSessionTasks(currentSessionId, parsedTasks);
                              }
                            }
                          }

                          setMessages((prev) => {
                            if (prev.length === 0) return prev;
                            const copy = [...prev];
                            const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
                            if (idx !== -1) {
                              if (copy[idx].thinkingSteps) {
                                copy[idx].thinkingSteps = copy[idx].thinkingSteps.map((s) =>
                                  s.status === "pending" ? { ...s, status: "success" } : s
                                );
                              }
                              const precedingUserMsg = copy[idx - 1];
                              const isPlanModeMessage = buildModeRef.current === "Plan" || 
                                (precedingUserMsg && precedingUserMsg.content && (precedingUserMsg.content.includes("[PLAN MODE]") || precedingUserMsg.content.includes("/plan")));

                              if (isPlanModeMessage) {
                                copy[idx].type = "plan";
                                const planMatch = finalAssistantContent.match(/<plan(?:\s+title=["']([^"']+)["'])?>([\s\S]*)/i);
                                if (planMatch) {
                                  copy[idx].planTitle = planMatch[1] || "Implementation Plan";
                                  copy[idx].content = planMatch[2].replace(/<\/plan>/g, "").trim();
                                } else {
                                  const firstLine = finalAssistantContent.trim().split("\n")[0] || "";
                                  const headingMatch = firstLine.match(/^(?:#+\s*|\*\*\s*)([^\*\n#]+)/);
                                  copy[idx].planTitle = headingMatch ? headingMatch[1].trim() : "Implementation Plan";
                                  copy[idx].content = finalAssistantContent.trim();
                                }
                              } else if (buildModeRef.current === "Work") {
                                let cleanContent = finalAssistantContent
                                  .replace(/<plan(?:\s+title=["'][^"']+["'])?>/gi, "")
                                  .replace(/<\/plan>/gi, "");

                                if (finalAssistantContent.includes("<task_list>")) {
                                  cleanContent = cleanContent.replace(/<task_list>[\s\S]*?<\/task_list>/gi, "").trim();
                                }

                                copy[idx].content = cleanContent;
                              }
                              copy[idx].status = "streaming";
                            }
                            return copy;
                          });
                        }

                        if (delta?.tool_calls) {
                          delta.tool_calls.forEach((tc: any) => {
                            const tcIdx = tc.index ?? 0;
                            while (currentToolCalls.length <= tcIdx) {
                              currentToolCalls.push({
                                id: "",
                                type: "function",
                                function: { name: "", arguments: "" },
                              });
                            }
                            if (tc.id) currentToolCalls[tcIdx].id = tc.id;
                            if (tc.function?.name) currentToolCalls[tcIdx].function.name = tc.function.name;
                            if (tc.function?.arguments)
                              currentToolCalls[tcIdx].function.arguments += tc.function.arguments;
                          });
                        }
                      } catch (jsonErr) {}
                    }
                  }
                  if (streamHadError) break;
                }

                if (streamHadError) {
                  lastFetchError = new Error(`Provider Stream Error: ${sseErrorMsg}`);
                  console.warn(`[Completion] Stream error on attempt ${attempt}/${maxAttempts} (${sseErrorMsg}). Retrying same model in 3s...`);
                  if (attempt < maxAttempts) {
                    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
                    continue;
                  }
                  break;
                }

                lastFetchError = null;
                break;

              } catch (fetchErr: any) {
                if (targetUrl !== "/api/completions/proxy") {
                  console.warn("Custom proxy failed to fetch, trying local proxy fallback...");
                  targetUrl = "/api/completions/proxy";
                  attempt--;
                  continue;
                }
                lastFetchError = fetchErr;
                console.warn(`[Completion] Attempt ${attempt}/${maxAttempts} exception: ${fetchErr.message}. Retrying in 3s...`, fetchErr);
                if (attempt < maxAttempts) {
                  await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
                }
              }
            }

            if (lastFetchError) {
              throw lastFetchError;
            }

            if (!finalAssistantContent.trim() && currentReasoning.trim() && currentToolCalls.length === 0) {
              finalAssistantContent = currentReasoning.trim();
              setMessages((prev) => {
                if (prev.length === 0) return prev;
                const copy = [...prev];
                const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
                if (idx !== -1) {
                  copy[idx].content = finalAssistantContent;
                }
                return copy;
              });
            }

            if (currentToolCalls.length > 0) {
              setMessages((prev) => {
                if (prev.length === 0) return prev;
                const copy = [...prev];
                const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
                if (idx !== -1) {
                  const steps = copy[idx].thinkingSteps ? [...copy[idx].thinkingSteps] : [];
                  const turnThoughtId = `thought-turn-${loopCount}-${activeAssistantMsgId}`;
                  const tIdx = steps.findIndex((s) => s.id === turnThoughtId);
                  if (tIdx !== -1) {
                    steps[tIdx] = { ...steps[tIdx], status: "success" };
                  }

                  currentToolCalls.forEach((tc) => {
                    const formatted = formatToolStep(tc);
                    const existing = steps.some((s) => s.id === formatted.id || (s.toolName === formatted.toolName && s.label === formatted.label));
                    if (!existing) {
                      steps.push(formatted);
                    }
                  });
                  copy[idx].thinkingSteps = steps;
                  copy[idx].status = "thinking";
                }
                return copy;
              });

              const actualSessionId = currentSessionId!;
              currentToolCalls.forEach((tc) => applyUpdateTaskListTool(actualSessionId, tc));

              const backendToolCalls = currentToolCalls.filter((tc) => (tc.function?.name || tc.name) !== "verify_preview");
              const previewToolCalls = currentToolCalls.filter((tc) => (tc.function?.name || tc.name) === "verify_preview");

              const toolExecRes = backendToolCalls.length > 0
                ? await executeBackendTools(actualSessionId, backendToolCalls)
                : { results: [], tags: {}, created_files: {}, deleted_files: [], workspace_files: liveWorkspaceSnapshot };

              if (toolExecRes.workspace_files && typeof toolExecRes.workspace_files === "object") {
                liveWorkspaceSnapshot = { ...toolExecRes.workspace_files };
                setWorkspaceFiles?.(liveWorkspaceSnapshot);
              }

              if (Array.isArray(toolExecRes.deleted_files) && toolExecRes.deleted_files.length > 0) {
                for (const delName of toolExecRes.deleted_files) {
                  delete accumulatedCreatedFiles[delName];
                  finalAssistantContent = stripFileCodeFence(finalAssistantContent, delName);
                  setActiveFile((prev) => (prev && prev.name.toLowerCase() === delName.toLowerCase() ? null : prev));
                }
              }

              const createdFiles = toolExecRes.created_files;
              if (createdFiles && typeof createdFiles === "object") {
                Object.assign(accumulatedCreatedFiles, createdFiles);
                for (const [fname, fcode] of Object.entries(createdFiles)) {
                  if (!fname || typeof fcode !== "string") continue;
                  if (isRunnableWebFile(fname)) {
                    hasTouchedWebFiles = true;
                    previewVerifiedDirty = true;
                  }
                  finalAssistantContent = upsertFileCodeFence(finalAssistantContent, fname, fcode);
                  setActiveFile((prev) =>
                    prev && prev.name.toLowerCase() === fname.toLowerCase()
                      ? { name: fname, code: fcode }
                      : prev
                  );
                }
              }

              const rawFilesMap: Record<string, string> = {};
              for (const [k, meta] of Object.entries(liveWorkspaceSnapshot)) {
                if (meta && typeof meta.code === "string") rawFilesMap[k] = meta.code;
              }
              for (const [k, codeStr] of Object.entries(accumulatedCreatedFiles)) {
                if (typeof codeStr === "string") rawFilesMap[k] = codeStr;
              }

              for (const ptc of previewToolCalls) {
                let entryArg = "";
                try {
                  const parsedArgs = JSON.parse(ptc.function?.arguments || "{}");
                  entryArg = parsedArgs.entry_file || "";
                } catch (_) {}
                const previewCheck = await runHiddenPreviewVerification({
                  entryFile: entryArg,
                  filesMap: rawFilesMap,
                });
                if (previewCheck.entry_file && liveWorkspaceSnapshot[previewCheck.entry_file]) {
                  liveWorkspaceSnapshot[previewCheck.entry_file] = {
                    ...liveWorkspaceSnapshot[previewCheck.entry_file],
                    runtime_verified: previewCheck.runtime_verified,
                  };
                  setWorkspaceFiles?.({ ...liveWorkspaceSnapshot });
                }
                previewVerifiedDirty = !previewCheck.runtime_verified;
                toolExecRes.results.push({
                  role: "tool",
                  tool_call_id: ptc.id,
                  content: JSON.stringify(previewCheck),
                });
              }

              const orderedResults = currentToolCalls
                .map((tc) => toolExecRes.results.find((r: any) => r.tool_call_id === tc.id))
                .filter(Boolean);

              messagesPayload.push({
                role: "assistant",
                content: currentContent || null,
                tool_calls: currentToolCalls,
              });

              orderedResults.forEach((r: any) => {
                messagesPayload.push(r);
              });

              setMessages((prev) => {
                if (prev.length === 0) return prev;
                const copy = [...prev];
                const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
                if (idx !== -1) {
                  const steps = copy[idx].thinkingSteps ? [...copy[idx].thinkingSteps] : [];
                  const updatedSteps = steps.map((s) => {
                    const match = toolExecRes.results.find((r: any) => r.tool_call_id === s.id);
                    if (match) {
                      let isError = match.content && match.content.startsWith("Error");
                      let parsedResults = null;
                      let items = s.items ? [...s.items] : [];
                      try {
                        if (!isError && match.content) {
                          parsedResults = JSON.parse(match.content);
                          if (parsedResults && (parsedResults.status === "error" || parsedResults.valid === false || parsedResults.runtime_verified === false)) {
                            isError = true;
                          }
                          if (Array.isArray(parsedResults)) {
                            const resultItems = parsedResults.map((r: any) => ({
                              title: r.title || r.url || "",
                              url: r.url || "",
                              domain: extractDomain(r.url),
                              snippet: r.snippet || "",
                            }));
                            items = [...items, ...resultItems];
                          }
                        }
                      } catch (e) {}
                      return {
                        ...s,
                        status: isError ? ("failed" as const) : ("success" as const),
                        resultContent: parsedResults || match.content,
                        items,
                      };
                    }
                    return s;
                  });

                  copy[idx].thinkingSteps = updatedSteps;
                }
                const inserted = extractVisibleMessagesFromToolResults(toolExecRes.results);
                return insertVisibleMessagesBeforeAnchor(copy, activeAssistantMsgId, inserted);
              });

              const tags = toolExecRes.tags || {};
              if (tags.map_tag) finalAssistantContent += `\n\n${tags.map_tag}`;
              if (tags.weather_tag) finalAssistantContent += `\n\n${tags.weather_tag}`;
              if (tags.chart_tag) finalAssistantContent += `\n\n${tags.chart_tag}`;
              if (tags.flow_tag) finalAssistantContent += `\n\n${tags.flow_tag}`;
              if (tags.chemistry_tag) finalAssistantContent += `\n\n${tags.chemistry_tag}`;
              if (tags.timeline_tag) finalAssistantContent += `\n\n${tags.timeline_tag}`;
              if (tags.calculator_tag) finalAssistantContent += `\n\n${tags.calculator_tag}`;

              if (tags.sources_tag) {
                finalAssistantContent = finalAssistantContent
                  .replace(/<Sources[\s\S]*?\/>/gi, "")
                  .trim();
                finalAssistantContent += `\n\n${tags.sources_tag}`;
              }

              // Extract Word artifacts from tool results in resubmit path
              // Also embed as fenced block in finalAssistantContent so it persists to Supabase (mirrors code file persistence)
              toolExecRes.results.forEach((r: any) => {
                try {
                  const parsed = JSON.parse(r.content || "{}");
                  if (parsed.artifact && parsed.artifact.type === "word" && parsed.artifact.name && parsed.artifact.content) {
                    const artName = parsed.artifact.name as string;
                    const artContent = parsed.artifact.content as string;
                    // 1. Update live RAM preview
                    setWordArtifacts((prev) => {
                      const next = new Map(prev);
                      next.set(artName, artContent);
                      return next;
                    });
                    // 2. Embed as fenced block so logAssistantResponse saves it to Supabase
                    const wordBlock = `\n\n\`\`\`word ${artName}\n${artContent}\n\`\`\``;
                    if (!finalAssistantContent.includes(`\`\`\`word ${artName}`)) {
                      finalAssistantContent += wordBlock;
                    } else {
                      // Replace existing block with latest content
                      finalAssistantContent = finalAssistantContent.replace(
                        new RegExp(`\`\`\`word ${artName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?\`\`\``, "g"),
                        `\`\`\`word ${artName}\n${artContent}\n\`\`\``
                      );
                    }
                  }
                } catch (_) {}
              });

              setMessages((prev) => {
                if (prev.length === 0) return prev;
                const copy = [...prev];
                const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
                if (idx !== -1) {
                  copy[idx].content = finalAssistantContent;
                }
                return copy;
              });
            } else {
              if (hasTouchedWebFiles && previewVerifiedDirty && loopCount < maxLoop - 1) {
                const rawFilesMap: Record<string, string> = {};
                for (const [k, meta] of Object.entries(liveWorkspaceSnapshot)) {
                  if (meta && typeof meta.code === "string") rawFilesMap[k] = meta.code;
                }
                for (const [k, codeStr] of Object.entries(accumulatedCreatedFiles)) {
                  if (typeof codeStr === "string") rawFilesMap[k] = codeStr;
                }

                const gateStepId = `verify-gate-${loopCount}-${activeAssistantMsgId}`;
                setMessages((prev) => {
                  const copy = [...prev];
                  const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
                  if (idx !== -1) {
                    const steps = copy[idx].thinkingSteps ? [...copy[idx].thinkingSteps] : [];
                    steps.push({
                      id: gateStepId,
                      label: "Verifying live browser console logs...",
                      shortLabel: "Checking preview console...",
                      status: "pending",
                      type: "code",
                      provider: "Live Sandbox",
                      toolName: "verify_preview",
                    });
                    copy[idx].thinkingSteps = steps;
                    copy[idx].status = "thinking";
                  }
                  return copy;
                });

                const gateCheck = await runHiddenPreviewVerification({ filesMap: rawFilesMap });
                if (gateCheck.entry_file && liveWorkspaceSnapshot[gateCheck.entry_file]) {
                  liveWorkspaceSnapshot[gateCheck.entry_file] = {
                    ...liveWorkspaceSnapshot[gateCheck.entry_file],
                    runtime_verified: gateCheck.runtime_verified,
                  };
                  setWorkspaceFiles?.({ ...liveWorkspaceSnapshot });
                }

                setMessages((prev) => {
                  const copy = [...prev];
                  const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
                  if (idx !== -1 && copy[idx].thinkingSteps) {
                    copy[idx].thinkingSteps = copy[idx].thinkingSteps!.map((s) =>
                      s.id === gateStepId
                        ? { ...s, status: gateCheck.runtime_verified ? "success" : "failed", resultContent: gateCheck }
                        : s
                    );
                  }
                  return copy;
                });

                if (!gateCheck.runtime_verified && gateCheck.errors.length > 0) {
                  previewVerifiedDirty = true;
                  messagesPayload.push({
                    role: "assistant",
                    content: currentContent || "",
                  });
                  messagesPayload.push({
                    role: "user",
                    content:
                      `[AUTOMATED RUNTIME CONSOLE CHECK FAILED for ${gateCheck.entry_file} — MUST FIX BEFORE PRESENTING]\n` +
                      `The live sandbox detected these runtime/console errors:\n- ${gateCheck.errors.join("\n- ")}\n` +
                      `Inspect exact lines with read_code_file / search_code_files, fix every error via update_code_file, re-run verify_code_file and verify_preview until 0 errors remain, then provide your concise final response.`,
                  });
                  finalAssistantContent = "";
                  for (const [fn, fc] of Object.entries(accumulatedCreatedFiles)) {
                    if (fc) finalAssistantContent = upsertFileCodeFence(finalAssistantContent, fn, fc);
                  }
                  continue;
                }
                previewVerifiedDirty = false;
              }
              break;
            }
          }

          const cleanFinalToLog = finalAssistantContent.replace(/<task_list>[\s\S]*?<\/task_list>/gi, "").trim();
          const activeSnap = messagesRef.current.find((m) => m.id === activeAssistantMsgId);
          const finalElapsed = Math.max(
            (Date.now() - (activeSnap?.thinkingStart || Date.now())) / 1000,
            0.1
          );
          const stepsForDb = serializeThinkingStepsForDb(activeSnap?.thinkingSteps);
          logAssistantResponse(
            currentSessionId!,
            cleanFinalToLog,
            accumulatedCreatedFiles,
            liveWorkspaceSnapshot,
            responderAgent,
            stepsForDb,
            Number(finalElapsed.toFixed(2))
          ).catch((err) =>
            console.error("Failed to log assistant response:", err)
          );

          if (currentSessionId) {
            setSessionTasks(currentSessionId, (prevTasks) =>
              prevTasks.length > 0 ? prevTasks.map((t) => ({ ...t, status: "completed" as const })) : prevTasks
            );
          }

          setMessages((prev) => {
            if (prev.length === 0) return prev;
            const copy = [...prev];
            const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
            if (idx !== -1) {
              copy[idx].status = "completed";
              const elapsed = (Date.now() - (copy[idx].thinkingStart || Date.now())) / 1000;
              copy[idx].thinkingDuration = Math.max(elapsed, 0.1);
            }
            return copy;
          });
        } catch (err: any) {
          if (err.name === "AbortError") return;
          console.error("Client agent loop failed:", err);
          let errMsg = err.message || String(err);
          if (errMsg.includes("<!DOCTYPE html>") || errMsg.includes("<html")) {
            errMsg = "FastAPI backend is restarting on Hugging Face. Please wait a few seconds and try again.";
          }
          setMessages((prev) => {
            if (prev.length === 0) return prev;
            const copy = [...prev];
            const idx = copy.findIndex((m) => m.id === activeAssistantMsgId);
            if (idx !== -1) {
              copy[idx].content = `[System Notification: ${errMsg}]`;
              copy[idx].status = "completed";
              const elapsed = (Date.now() - (copy[idx].thinkingStart || Date.now())) / 1000;
              copy[idx].thinkingDuration = Math.max(elapsed, 0.1);
            }
            return copy;
          });
        } finally {
          abortControllerRef.current = null;
          setIsStreaming(false);
        }
      };

      runClientAgentLoop();
    } catch (e) {
      console.error("Failed to edit or retry session:", e);
    }
  };

  const handleUserMessageEdit = async (messageId: string, newText: string) => {
    await resubmitUserMessage(messageId, newText);
  };

  const handleAssistantRetry = async (assistantMsgId: string) => {
    const idx = messages.findIndex((m) => m.id === assistantMsgId);
    if (idx === -1) return;
    const precedingUserMsg = messages[idx - 1];
    if (!precedingUserMsg || precedingUserMsg.role !== "user") return;

    setMessages((prev) => {
      const copy = [...prev];
      const aIdx = copy.findIndex((m) => m.id === assistantMsgId);
      if (aIdx !== -1) {
        copy[aIdx] = {
          ...copy[aIdx],
          content: "",
          status: "thinking",
          thinkingDuration: 0,
          thinkingStart: Date.now(),
          thinkingSteps: [],
        };
      }
      return copy;
    });

    await resubmitUserMessage(precedingUserMsg.id);
  };

  const handleAssistantFeedback = async (
    messageId: string,
    feedbackType: "thumbs_up" | "thumbs_down",
    commentsValue?: string
  ) => {
    try {
      await logMessageFeedback(currentSessionId!, messageId, feedbackType, commentsValue);
    } catch (e) {
      console.error("Failed to log message feedback:", e);
    }
  };

  const handleProceedPlan = async (planTitle: string, comments: string[], rawTasks?: any[]) => {
    setBuildMode("Work");

    if (rawTasks && rawTasks.length > 0 && currentSessionId) {
      const initialTasks = rawTasks.map((t, idx) => ({
        id: `task-${idx}-${Date.now()}`,
        text: typeof t === "string" ? t : t.text || t.title || `Task ${idx + 1}`,
        status: idx === 0 ? ("in_progress" as const) : ("pending" as const),
      }));
      setSessionTasks(currentSessionId, initialTasks);
    }

    let proceedMsg = `[PROCEED: ${planTitle}]`;
    if (comments && comments.length > 0) {
      const commentBlock = comments.map((c, i) => `${i + 1}. ${c}`).join("\n");
      proceedMsg += `\n\nUser comments on the plan:\n${commentBlock}`;
    }

    await handleSendMessage(proceedMsg);
  };

  return {
    isStreaming,
    setIsStreaming,
    activeMissionIdRef,
    wordArtifacts,
    buildMode,
    setBuildMode,
    activeTasks,
    setActiveTasks,
    setSessionTasks,
    handleProceedPlan,
    handleStopGeneration,
    handleSendMessage,
    resubmitUserMessage,
    handleUserMessageEdit,
    handleAssistantRetry,
    handleAssistantFeedback,
  };
}
