"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  CheckCircle2,
  Circle,
  Edit3,
  History,
  ListTodo,
  Loader2,
  Lock,
  MoreHorizontal,
  PanelLeft,
  Plus,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { OutlinedVoxMascot } from "@/components/OutlinedVoxMascot";
import PromptInput from "@/components/PromptInput";
import UserBubble from "@/components/UserBubble";
import AssistantResponseBubble from "@/components/AssistantResponseBubble";
import BotSessionsDrawer, { BotSessionRecord } from "@/components/BotSessionsDrawer";
import BotEditorModal from "@/components/BotEditorModal";
import { ModelOption } from "@/components/MoreModelsModal";
import { Attachment } from "@/components/MessageAttachmentsRow";
import {
  applyBotSocketEventToMessages,
  BotSocketEvent,
  mapDbMessageToUi,
  mergeActiveStreamIntoMessages,
  Message,
} from "@/lib/chatHelpers";
import { TaskItem } from "@/components/TaskListWidget";
import {
  createBotApi,
  deleteBotApi,
  fetchSessionMessages,
  markBotReadApi,
  sendBotDirectMessageApi,
  updateBotApi,
} from "@/lib/api";
import {
  VoxBot,
  formatBotHandle,
  refreshBotsStore,
  useVoxBotsRegistry,
} from "@/lib/botsRegistry";

interface VoxBotsWorkspaceProps {
  onToggleSidebar?: () => void;
  selectedBotId: string | null;
  onSelectBotId: (botId: string | null) => void;
  selectedModel: string;
  setSelectedModel: (model: string) => void;
  selectedVariant: string;
  setSelectedVariant: (variant: string) => void;
  modelsList: ModelOption[];
  onOpenMoreModels: () => void;
  onToggleFavourite: (modelKeyOrName: string) => void;
  attachments?: Attachment[];
  uploadingStates?: Record<string, "uploading" | "failed">;
  onUpload?: (file: File) => Promise<void>;
  onRemoveAttachment?: (filename: string) => void;
  onPreviewImage?: (url: string, rect: DOMRect) => void;
  onPreviewDocument?: (file: Attachment) => void;
  buildMode?: "Work" | "Plan";
  setBuildMode?: (mode: "Work" | "Plan") => void;
  // Live @Manager conversation & session wiring
  managerSessionId: string | null;
  managerSessions: BotSessionRecord[];
  managerMessages: Message[];
  managerIsSessionLoading: boolean;
  managerIsStreaming: boolean;
  managerContextPercent: number;
  managerTasks?: TaskItem[];
  managerComments?: Array<{ id: string; fileName: string; line: number; text: string }>;
  onRemoveManagerComment?: (id: string) => void;
  managerEditingFile?: string | null;
  onRemoveManagerEditingFile?: () => void;
  managerActiveFileVersions?: Record<string, number>;
  setManagerActiveFileVersions?: React.Dispatch<React.SetStateAction<Record<string, number>>>;
  setManagerActiveFile?: (file: { name: string; code: string } | null) => void;
  onSelectManagerSession: (sessionId: string) => void;
  onCreateNewManagerChat: () => void;
  onSendManagerMessage: (text: string) => void;
  onStopManagerGeneration: () => void;
  onEditManagerUserMessage?: (messageId: string, newText: string) => Promise<void>;
  onManagerAssistantFeedback?: (
    messageId: string,
    feedbackType: "thumbs_up" | "thumbs_down",
    comments?: string
  ) => Promise<void>;
  onManagerAssistantRetry?: (messageId: string) => void;
  onProceedManagerPlan?: (title: string, comments: string[]) => void;
  onToggleSessionStar: (sessionId: string, starred: boolean) => void;
  onRenameSession: (sessionId: string, newName: string) => void;
  onDeleteSession: (sessionId: string) => void;
  allSessions?: BotSessionRecord[];
  onRefreshSessions?: () => void;
  sessionArtifacts?: Array<{
    name: string;
    type: string;
    versions: Array<{ version: number; code: string }>;
  }>;
  onSetShowArtifactsPanel?: (show: boolean) => void;
  onSetJumpToLine?: (line: number | null) => void;
  liveSyncedSessionUpdate?: { sessionId: string; event: BotSocketEvent } | null;
}

function getInitials(name: string): string {
  const clean = name.trim().replace(/^@+/, "");
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "VB";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
}

export default function VoxBotsWorkspace({
  onToggleSidebar,
  selectedBotId,
  onSelectBotId,
  selectedModel,
  setSelectedModel,
  selectedVariant,
  setSelectedVariant,
  modelsList,
  onOpenMoreModels,
  onToggleFavourite,
  attachments = [],
  uploadingStates = {},
  onUpload,
  onRemoveAttachment,
  onPreviewImage,
  onPreviewDocument,
  buildMode = "Work",
  setBuildMode,
  managerSessionId,
  managerSessions,
  managerMessages,
  managerIsSessionLoading,
  managerIsStreaming,
  managerContextPercent,
  managerTasks = [],
  managerComments = [],
  onRemoveManagerComment,
  managerEditingFile = null,
  onRemoveManagerEditingFile,
  managerActiveFileVersions = {},
  setManagerActiveFileVersions,
  setManagerActiveFile,
  onSelectManagerSession,
  onCreateNewManagerChat,
  onSendManagerMessage,
  onStopManagerGeneration,
  onEditManagerUserMessage,
  onManagerAssistantFeedback,
  onManagerAssistantRetry,
  onProceedManagerPlan,
  onToggleSessionStar,
  onRenameSession,
  onDeleteSession,
  allSessions = [],
  onRefreshSessions,
  sessionArtifacts = [],
  onSetShowArtifactsPanel,
  onSetJumpToLine,
  liveSyncedSessionUpdate,
}: VoxBotsWorkspaceProps) {
  const { bots: allBots } = useVoxBotsRegistry();

  const [searchQuery, setSearchQuery] = useState("");
  const [filterTab, setFilterTab] = useState<"all" | "permanent" | "temporary">("all");
  const [modalState, setModalState] = useState<{
    open: boolean;
    mode: "create" | "edit";
    bot: VoxBot | null;
  }>({ open: false, mode: "create", bot: null });
  const [showTodoDrawer, setShowTodoDrawer] = useState(false);
  const [showSessionsDrawer, setShowSessionsDrawer] = useState(false);
  const [activePopupBotId, setActivePopupBotId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Per-worker session history store & active selected session per custom permanent bot
  const [workerMessagesMap, setWorkerMessagesMap] = useState<Record<string, Message[]>>({});
  const [loadingWorkerSessionId, setLoadingWorkerSessionId] = useState<string | null>(null);
  const [selectedWorkerSessionByBotId, setSelectedWorkerSessionByBotId] = useState<
    Record<string, string | null>
  >({});

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  const selectedBot = useMemo(
    () => allBots.find((b) => b.id === selectedBotId) || null,
    [allBots, selectedBotId]
  );

  const currentWorkerSid = useMemo(() => {
    if (!selectedBot || selectedBot.isSystem) return null;
    if (Object.prototype.hasOwnProperty.call(selectedWorkerSessionByBotId, selectedBot.id)) {
      return selectedWorkerSessionByBotId[selectedBot.id] ?? null;
    }
    return selectedBot.active_session_id || null;
  }, [selectedBot, selectedWorkerSessionByBotId]);

  // Sync live WS streaming & message updates for inspected non-Manager worker sessions
  useEffect(() => {
    if (!liveSyncedSessionUpdate?.sessionId || !liveSyncedSessionUpdate?.event) return;
    const { sessionId, event } = liveSyncedSessionUpdate;
    queueMicrotask(() => {
      setWorkerMessagesMap((prev) => ({
        ...prev,
        [sessionId]: applyBotSocketEventToMessages(prev[sessionId] || [], event),
      }));
    });
  }, [liveSyncedSessionUpdate]);

  const selectedUnread = selectedBot?.unread_count || 0;
  const selectedIsSystem = Boolean(selectedBot?.isSystem);

  // Auto-load messages and clear unread badge when opening a bot room or switching worker sessions
  useEffect(() => {
    if (!selectedBotId) return;
    if (selectedUnread > 0) {
      markBotReadApi(selectedBotId)
        .then(() => refreshBotsStore())
        .catch(() => {});
    }

    if (!selectedIsSystem && currentWorkerSid) {
      const targetSid = currentWorkerSid;
      let cancelled = false;
      queueMicrotask(() => {
        if (!cancelled) setLoadingWorkerSessionId(targetSid);
      });
      fetchSessionMessages(targetSid)
        .then(({ messages: history, activeStream }) => {
          if (cancelled) return;
          const mapped: Message[] = mergeActiveStreamIntoMessages(
            history.map(mapDbMessageToUi),
            activeStream
          );
          setWorkerMessagesMap((prev) => ({ ...prev, [targetSid]: mapped }));
        })
        .catch((err) => {
          console.warn("Failed to load worker session:", err);
          if (!cancelled && selectedBotId) {
            setSelectedWorkerSessionByBotId((prev) => ({
              ...prev,
              [selectedBotId]: null,
            }));
          }
        })
        .finally(() => {
          if (!cancelled) setLoadingWorkerSessionId((curr) => (curr === targetSid ? null : curr));
        });
      return () => {
        cancelled = true;
      };
    }
  }, [selectedBotId, selectedUnread, selectedIsSystem, currentWorkerSid]);

  const filteredBots = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allBots.filter((bot) => {
      if (filterTab === "permanent" && bot.lifecycle !== "permanent") return false;
      if (filterTab === "temporary" && bot.lifecycle !== "temporary") return false;
      if (!q) return true;
      return (
        bot.handle.toLowerCase().includes(q) ||
        bot.role_summary.toLowerCase().includes(q) ||
        (bot.assigned_model || "").toLowerCase().includes(q)
      );
    });
  }, [allBots, searchQuery, filterTab]);

  const scrollToBottom = () => {
    requestAnimationFrame(() => {
      messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    });
  };

  const handleSaveBotModal = async (payload: {
    name: string;
    instructions: string;
    assigned_model: string;
  }) => {
    if (modalState.mode === "edit" && modalState.bot) {
      await updateBotApi(modalState.bot.id, payload);
      await refreshBotsStore();
    } else {
      const created = await createBotApi(payload);
      await refreshBotsStore();
      if (created?.id) {
        onSelectBotId(created.id);
        setShowTodoDrawer(false);
        setShowSessionsDrawer(false);
      }
    }
  };

  const handleDeleteBot = async (botId: string) => {
    await deleteBotApi(botId);
    await refreshBotsStore();
    if (selectedBotId === botId) {
      onSelectBotId(null);
      setShowTodoDrawer(false);
      setShowSessionsDrawer(false);
    }
    setConfirmDeleteId(null);
    setActivePopupBotId(null);
  };

  const handleCustomBotPromptSubmit = async (text: string) => {
    if (!selectedBot || selectedBot.isSystem || selectedBot.status === "working") return;
    const trimmed = text.trim();
    if (!trimmed) return;

    const targetSid = currentWorkerSid;
    const tempPendingKey = targetSid || `__pending_${selectedBot.id}`;
    const optimisticUser: Message = {
      id: `user-${Date.now()}`,
      role: "user",
      content: trimmed,
    };
    const optimisticThinking: Message = {
      id: `assistant-${Date.now()}`,
      role: "assistant",
      content: "",
      senderAgent: selectedBot.handle,
      status: "thinking",
      thinkingStart: Date.now(),
      thinkingDuration: 0,
      thinkingSteps: [
        {
          id: "worker-think",
          label: `${selectedBot.handle} processing request...`,
          shortLabel: `${selectedBot.handle} is working...`,
          status: "pending",
        },
      ],
    };

    setWorkerMessagesMap((prev) => ({
      ...prev,
      [tempPendingKey]: [...(prev[tempPendingKey] || []), optimisticUser, optimisticThinking],
    }));
    scrollToBottom();

    try {
      const res = await sendBotDirectMessageApi(selectedBot.id, {
        message: trimmed,
        session_id: targetSid,
        new_chat: !targetSid,
        model: selectedBot.assigned_model || selectedModel,
        variant: selectedVariant,
        attachments,
      });
      await refreshBotsStore();
      onRefreshSessions?.();
      const resolvedSid = res?.session_id || targetSid;
      if (resolvedSid) {
        setSelectedWorkerSessionByBotId((prev) => ({
          ...prev,
          [selectedBot.id]: resolvedSid,
        }));
        if (!targetSid) {
          setWorkerMessagesMap((prev) => {
            const copy = { ...prev };
            const pendingMsgs = copy[tempPendingKey] || [optimisticUser, optimisticThinking];
            delete copy[tempPendingKey];
            copy[resolvedSid] = [...(copy[resolvedSid] || []), ...pendingMsgs];
            return copy;
          });
        }
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : "Failed to message bot.";
      setWorkerMessagesMap((prev) => ({
        ...prev,
        [tempPendingKey]: [
          ...(prev[tempPendingKey] || []).filter((m) => m.id !== optimisticThinking.id),
          {
            id: `err-${Date.now()}`,
            role: "assistant",
            senderAgent: selectedBot.handle,
            content: `[Notice: ${errMsg}]`,
            status: "completed",
          },
        ],
      }));
    }
  };

  const isManagerSelected = Boolean(selectedBot?.isSystem);
  const isPermanentBotSelected = Boolean(selectedBot && selectedBot.lifecycle === "permanent");
  const completedTodosCount = selectedBot
    ? selectedBot.todos.filter((t) => t.status === "completed").length
    : 0;

  const activeWorkerMessages: Message[] = useMemo(() => {
    if (!selectedBot || selectedBot.isSystem) return [];
    const lookupKey = currentWorkerSid || `__pending_${selectedBot.id}`;
    return workerMessagesMap[lookupKey] || [];
  }, [selectedBot, currentWorkerSid, workerMessagesMap]);

  const customBotVisibleSessions = useMemo(() => {
    if (!selectedBot || selectedBot.isSystem) return [];
    return allSessions.filter(
      (s) =>
        !s.is_scheduled &&
        (s.bot_id === selectedBot.handle ||
          (!s.bot_id &&
            Array.isArray(s.participating_bots) &&
            s.participating_bots.includes(selectedBot.handle)))
    );
  }, [allSessions, selectedBot]);

  const handleSelectCustomWorkerSession = (sessionId: string) => {
    if (!selectedBot || selectedBot.isSystem) return;
    setSelectedWorkerSessionByBotId((prev) => ({
      ...prev,
      [selectedBot.id]: sessionId,
    }));
  };

  const handleCreateNewCustomWorkerChat = () => {
    if (!selectedBot || selectedBot.isSystem) return;
    setSelectedWorkerSessionByBotId((prev) => ({
      ...prev,
      [selectedBot.id]: null,
    }));
  };

  const handleDeleteCustomWorkerSession = async (sessionId: string) => {
    if (selectedBot && !selectedBot.isSystem && currentWorkerSid === sessionId) {
      setSelectedWorkerSessionByBotId((prev) => ({
        ...prev,
        [selectedBot.id]: null,
      }));
    }
    await onDeleteSession(sessionId);
    await refreshBotsStore();
  };

  const isWorkerBusy = Boolean(selectedBot && !selectedBot.isSystem && selectedBot.status === "working");
  const isSelectedManagerWorking = Boolean(selectedBot?.isSystem && (managerIsStreaming || selectedBot.status === "working"));

  return (
    <section
      aria-label="VoxBots Workspace"
      className="flex w-full h-full overflow-hidden p-2.5 md:p-3 gap-2.5 md:gap-3 bg-[#05050a] text-zinc-100 [.light_&]:bg-[#DBDAD4] [.light_&]:text-[#141413] transition-colors duration-200"
    >
      {/* === LEFT FLOATING TELEGRAM-STYLE BOT ROSTER CARD === */}
      <aside
        className={`${
          selectedBot ? "hidden md:flex" : "flex"
        } flex-col w-full md:w-[325px] lg:w-[355px] h-full flex-shrink-0 rounded-2xl border border-zinc-800/80 bg-[#09090e] [.light_&]:bg-[#FAF9F5] [.light_&]:border-[#C3C2B7] overflow-hidden select-none`}
      >
        {/* Roster Header */}
        <div className="flex items-center justify-between gap-2 px-4 pt-4 pb-3">
          <div className="flex items-center gap-2.5 min-w-0">
            {onToggleSidebar && (
              <button
                type="button"
                onClick={onToggleSidebar}
                aria-label="Toggle navigation sidebar"
                className="md:hidden w-8 h-8 flex items-center justify-center rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/5 [.light_&]:text-[#3D3D3A] [.light_&]:hover:text-[#141413] [.light_&]:hover:bg-black/5 transition-colors cursor-pointer"
              >
                <PanelLeft className="w-[18px] h-[18px]" />
              </button>
            )}
            <h1
              className="text-[22px] font-normal tracking-tight text-zinc-100 [.light_&]:text-[#141413] truncate"
              style={{ fontFamily: "Copernicus, Tiempos, Georgia, serif" }}
            >
              VoxBots
            </h1>
          </div>

          <button
            type="button"
            onClick={() => setModalState({ open: true, mode: "create", bot: null })}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[12.5px] font-medium bg-zinc-100 text-zinc-950 hover:bg-white [.light_&]:bg-[#141413] [.light_&]:text-[#FAF9F5] [.light_&]:hover:bg-[#252523] transition-colors cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New Bot</span>
          </button>
        </div>

        {/* Search Input */}
        <div className="px-4 pb-2.5">
          <div className="relative flex items-center">
            <Search className="w-3.5 h-3.5 absolute left-3 text-zinc-500 [.light_&]:text-[#6C6A64] pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search bots..."
              className="w-full h-9 pl-8.5 pr-8 rounded-xl text-[13px] border border-zinc-800 bg-[#121218] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-zinc-600 [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#C3C2B7] [.light_&]:text-[#141413] [.light_&]:placeholder:text-[#6C6A64] [.light_&]:focus:border-[#3D3D3A] transition-colors"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                aria-label="Clear search"
                className="absolute right-2.5 text-zinc-500 hover:text-zinc-200 [.light_&]:text-[#6C6A64] [.light_&]:hover:text-[#141413] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>

        {/* Filter Tabs */}
        <div className="flex items-center gap-1 px-4 pb-2.5 border-b border-zinc-800/70 [.light_&]:border-[#E2DFD7]">
          {(
            [
              { id: "all", label: "All" },
              { id: "permanent", label: "Permanent" },
              { id: "temporary", label: "Temporary" },
            ] as const
          ).map((tab) => {
            const active = filterTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setFilterTab(tab.id)}
                className={`px-2.5 py-1 rounded-lg text-[12px] font-medium transition-colors cursor-pointer ${
                  active
                    ? "bg-zinc-800 text-zinc-100 [.light_&]:bg-[#141413] [.light_&]:text-[#FAF9F5]"
                    : "text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900 [.light_&]:text-[#6C6A64] [.light_&]:hover:text-[#141413] [.light_&]:hover:bg-[#EFE9DE]"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Scrollable Agents List */}
        <div className="flex-1 overflow-y-auto px-2 py-2 space-y-1">
          {filteredBots.length === 0 ? (
            <div className="px-4 py-10 text-center">
              <p className="text-[13px] text-zinc-400 [.light_&]:text-[#6C6A64]">
                No matching bots found.
              </p>
            </div>
          ) : (
            filteredBots.map((bot) => {
              const handle = formatBotHandle(bot.handle);
              const isSelected = selectedBotId === bot.id;
              const isPopupOpen = activePopupBotId === bot.id;
              const isConfirmingDelete = confirmDeleteId === bot.id;
              const isPermanentEditable = !bot.isSystem && bot.lifecycle === "permanent";
              const isBotWorking = bot.status === "working" || (bot.isSystem && managerIsStreaming);

              return (
                <div
                  key={bot.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    onSelectBotId(bot.id);
                    setShowTodoDrawer(false);
                    setShowSessionsDrawer(false);
                    setActivePopupBotId(null);
                    setConfirmDeleteId(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelectBotId(bot.id);
                      setShowTodoDrawer(false);
                      setShowSessionsDrawer(false);
                      setActivePopupBotId(null);
                      setConfirmDeleteId(null);
                    }
                  }}
                  className={`group relative flex items-center gap-3 w-full px-3 py-2.5 rounded-xl border transition-colors cursor-pointer text-left ${
                    isSelected
                      ? "bg-[#15151d] border-zinc-700/80 [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#C3C2B7]"
                      : "bg-transparent border-transparent hover:bg-[#101016] [.light_&]:hover:bg-[#EFE9DE]/60"
                  }`}
                >
                  {/* Bot Avatar */}
                  <div
                    className={`w-11 h-11 rounded-full flex-shrink-0 flex items-center justify-center border transition-colors ${
                      isSelected
                        ? "border-zinc-500 bg-[#1a1a24] text-zinc-100 [.light_&]:border-[#3D3D3A] [.light_&]:bg-[#FAF9F5] [.light_&]:text-[#141413]"
                        : "border-zinc-800 bg-[#111118] text-zinc-200 [.light_&]:border-[#C3C2B7] [.light_&]:bg-[#EFE9DE] [.light_&]:text-[#141413]"
                    }`}
                  >
                    {bot.isSystem ? (
                      <OutlinedVoxMascot className="w-[24px] h-[24px]" strokeWidth={5.8} />
                    ) : (
                      <span className="text-[12.5px] font-medium tracking-wide font-mono">
                        {getInitials(handle)}
                      </span>
                    )}
                  </div>

                  {/* Handle + Subtitle + Live Status + Real Unread Pill */}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-[14px] font-medium truncate text-zinc-100 [.light_&]:text-[#141413]">
                          {handle}
                        </span>
                        {bot.isSystem && (
                          <span
                            title="Permanent system orchestrator"
                            className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium border border-zinc-700/80 text-zinc-400 [.light_&]:border-[#C3C2B7] [.light_&]:text-[#3D3D3A]"
                          >
                            <Lock className="w-2.5 h-2.5" />
                            Core
                          </span>
                        )}
                        {!bot.isSystem && bot.lifecycle === "temporary" && (
                          <span className="px-1.5 py-0.5 rounded text-[10px] font-medium border border-zinc-800 text-zinc-400 [.light_&]:border-[#C3C2B7] [.light_&]:text-[#6C6A64]">
                            Temp
                          </span>
                        )}
                      </div>

                      <span
                        className={`text-[11px] font-mono flex-shrink-0 flex items-center gap-1 ${
                          isBotWorking
                            ? "text-[#3A91EE] font-medium"
                            : "text-zinc-500 [.light_&]:text-[#6C6A64]"
                        }`}
                      >
                        {isBotWorking && !bot.isSystem
                          ? `Working ${bot.step_count}/${bot.max_steps}`
                          : isBotWorking
                          ? "Working"
                          : "Idle"}
                      </span>
                    </div>

                    <div className="flex items-center justify-between gap-2 mt-0.5">
                      <p className="text-[12.5px] truncate text-zinc-400 [.light_&]:text-[#3D3D3A]">
                        {bot.role_summary}
                      </p>

                      <div className="flex items-center gap-1 flex-shrink-0">
                        {/* VoxKage Blue unread count ONLY when > 0 */}
                        {bot.unread_count > 0 && (
                          <span
                            title={`${bot.unread_count} unread updates`}
                            className="min-w-[20px] h-[20px] px-1.5 inline-flex items-center justify-center rounded-full text-[11px] font-sans font-medium bg-[#3A91EE] text-white"
                          >
                            {bot.unread_count}
                          </span>
                        )}

                        {/* Three-dots action button on Permanent user-created bots */}
                        {isPermanentEditable && (
                          <div onClick={(e) => e.stopPropagation()} className="relative">
                            <button
                              type="button"
                              onClick={() => {
                                setConfirmDeleteId(null);
                                setActivePopupBotId(isPopupOpen ? null : bot.id);
                              }}
                              aria-label={`${handle} options`}
                              className="opacity-100 md:opacity-0 md:group-hover:opacity-100 flex items-center justify-center w-6 h-6 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800/80 [.light_&]:text-[#6C6A64] [.light_&]:hover:text-[#141413] [.light_&]:hover:bg-[#DBDAD4] transition-all cursor-pointer"
                            >
                              <MoreHorizontal className="w-3.5 h-3.5" />
                            </button>

                            {isPopupOpen && (
                              <>
                                <div
                                  className="fixed inset-0 z-40 cursor-default"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setActivePopupBotId(null);
                                    setConfirmDeleteId(null);
                                  }}
                                />
                                {isConfirmingDelete ? (
                                  <div className="absolute right-0 top-7 w-[190px] rounded-xl border border-zinc-700/70 bg-[#121215] p-3 z-50 flex flex-col gap-2.5 animate-fadeIn [.light_&]:bg-[#FAF9F5] [.light_&]:border-[#C3C2B7] [.light_&]:text-[#141413]">
                                    <p className="text-[12px] text-zinc-300 [.light_&]:text-[#3D3D3A] leading-snug">
                                      Delete <span className="font-semibold text-white [.light_&]:text-[#141413]">{handle}</span>?
                                    </p>
                                    <div className="flex items-center gap-2">
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setConfirmDeleteId(null);
                                          setActivePopupBotId(null);
                                        }}
                                        className="flex-1 py-1.5 rounded-lg text-[11.5px] font-medium border border-zinc-700/60 text-zinc-300 hover:bg-zinc-800 [.light_&]:border-[#C3C2B7] [.light_&]:text-[#3D3D3A] [.light_&]:hover:bg-[#EFE9DE] cursor-pointer"
                                      >
                                        Cancel
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => handleDeleteBot(bot.id)}
                                        className="flex-1 py-1.5 rounded-lg text-[11.5px] font-medium text-white bg-red-600 hover:bg-red-500 cursor-pointer"
                                      >
                                        Delete
                                      </button>
                                    </div>
                                  </div>
                                ) : (
                                  <div className="absolute right-0 top-7 w-[150px] rounded-xl border border-zinc-800 bg-[#121215] p-1 z-50 flex flex-col gap-0.5 animate-fadeIn [.light_&]:bg-[#FAF9F5] [.light_&]:border-[#C3C2B7]">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setActivePopupBotId(null);
                                        setModalState({ open: true, mode: "edit", bot });
                                      }}
                                      className="flex items-center gap-2 px-2.5 py-2 rounded-lg text-[12.5px] text-zinc-300 hover:text-white hover:bg-zinc-800/80 [.light_&]:text-[#3D3D3A] [.light_&]:hover:text-[#141413] [.light_&]:hover:bg-[#EFE9DE] text-left cursor-pointer"
                                    >
                                      <Edit3 className="w-3.5 h-3.5" />
                                      <span>Edit Settings</span>
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteId(bot.id)}
                                      className="flex items-center gap-2 px-2.5 py-2 rounded-lg text-[12.5px] text-red-400 hover:text-red-300 hover:bg-red-950/25 [.light_&]:text-red-700 [.light_&]:hover:bg-red-500/10 text-left cursor-pointer"
                                    >
                                      <Trash2 className="w-3.5 h-3.5" />
                                      <span>Delete</span>
                                    </button>
                                  </div>
                                )}
                              </>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </aside>

      {/* === RIGHT PANEL (DESKTOP EMPTY MASCOT OR SELECTED BOT ROOM) === */}
      <div
        className={`${
          selectedBot ? "flex" : "hidden md:flex"
        } flex-1 h-full flex-col min-w-0 relative`}
      >
        {!selectedBot ? (
          <div className="flex-1 w-full h-full flex flex-col items-center justify-center px-6 select-none">
            <OutlinedVoxMascot
              className="w-32 h-32 lg:w-36 lg:h-36 text-zinc-200 [.light_&]:text-[#141413]"
              strokeWidth={2.2}
              eyeStrokeWidth={2.4}
              trackCursor={true}
              blink={true}
            />
            <p className="mt-6 text-[13.5px] font-sans text-zinc-400 [.light_&]:text-[#3D3D3A] text-center max-w-sm">
              Select @Manager or create a permanent bot on the left to collaborate.
            </p>
          </div>
        ) : (
          <div className="flex-1 flex flex-col h-full min-w-0 gap-2 relative">
            {/* Floating Room Header Card */}
            <header className="h-15 sm:h-16 px-3 sm:px-5 flex items-center justify-between gap-2 rounded-2xl border border-zinc-800/80 bg-[#09090e] [.light_&]:bg-[#FAF9F5] [.light_&]:border-[#C3C2B7] flex-shrink-0">
              <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
                <button
                  type="button"
                  onClick={() => {
                    onSelectBotId(null);
                    setShowTodoDrawer(false);
                    setShowSessionsDrawer(false);
                  }}
                  aria-label="Back to VoxBots list"
                  className="p-1.5 -ml-1 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/5 [.light_&]:text-[#3D3D3A] [.light_&]:hover:text-[#141413] [.light_&]:hover:bg-black/5 transition-colors cursor-pointer flex-shrink-0"
                >
                  <ArrowLeft className="w-4 h-4" />
                </button>

                <div className="w-9 h-9 rounded-full flex items-center justify-center border border-zinc-700 bg-[#121218] text-zinc-100 [.light_&]:border-[#3D3D3A]/40 [.light_&]:bg-[#EFE9DE] [.light_&]:text-[#141413] flex-shrink-0">
                  {selectedBot.isSystem ? (
                    <OutlinedVoxMascot className="w-5 h-5" strokeWidth={6} />
                  ) : (
                    <span className="text-[11.5px] font-mono font-medium">
                      {getInitials(selectedBot.handle)}
                    </span>
                  )}
                </div>

                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h2 className="text-[14.5px] sm:text-[15px] font-medium truncate text-zinc-100 [.light_&]:text-[#141413]">
                      {selectedBot.handle}
                    </h2>
                    <span
                      className={`inline-flex items-center gap-1 text-[10.5px] sm:text-[11px] font-mono px-1.5 py-0.5 rounded border flex-shrink-0 ${
                        isSelectedManagerWorking || isWorkerBusy
                          ? "border-[#3A91EE]/45 text-[#3A91EE] bg-[#3A91EE]/10"
                          : "border-zinc-800 text-zinc-400 [.light_&]:border-[#C3C2B7] [.light_&]:text-[#3D3D3A]"
                      }`}
                    >
                      {(isSelectedManagerWorking || isWorkerBusy) && (
                        <Loader2 className="w-2.5 h-2.5 animate-spin" />
                      )}
                      {isWorkerBusy
                        ? `Working (${selectedBot.step_count}/${selectedBot.max_steps})`
                        : isSelectedManagerWorking
                        ? "Working"
                        : "Idle"}
                    </span>
                  </div>
                  <p className="text-[11.5px] sm:text-[12px] truncate text-zinc-400 [.light_&]:text-[#6C6A64]">
                    {selectedBot.role_summary}
                  </p>
                </div>
              </div>

              {/* Right Header Controls */}
              <div className="flex items-center gap-1.5 sm:gap-2 flex-shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    setShowTodoDrawer((prev) => !prev);
                    setShowSessionsDrawer(false);
                  }}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[12px] font-medium border transition-colors cursor-pointer ${
                    showTodoDrawer
                      ? "border-zinc-600 bg-zinc-800 text-zinc-100 [.light_&]:border-[#141413] [.light_&]:bg-[#141413] [.light_&]:text-[#FAF9F5]"
                      : "border-zinc-800 text-zinc-300 hover:bg-zinc-900 [.light_&]:border-[#C3C2B7] [.light_&]:text-[#3D3D3A] [.light_&]:hover:bg-[#EFE9DE]"
                  }`}
                >
                  <ListTodo className="w-3.5 h-3.5" />
                  <span className="hidden xs:inline sm:inline">Tasks</span>
                  <span className="font-mono text-[11px]">
                    ({completedTodosCount}/{selectedBot.todos.length})
                  </span>
                </button>

                {isPermanentBotSelected && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowSessionsDrawer((prev) => !prev);
                      setShowTodoDrawer(false);
                    }}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[12px] font-medium border transition-colors cursor-pointer ${
                      showSessionsDrawer
                        ? "border-zinc-600 bg-zinc-800 text-zinc-100 [.light_&]:border-[#141413] [.light_&]:bg-[#141413] [.light_&]:text-[#FAF9F5]"
                        : "border-zinc-800 text-zinc-300 hover:bg-zinc-900 [.light_&]:border-[#C3C2B7] [.light_&]:text-[#3D3D3A] [.light_&]:hover:bg-[#EFE9DE]"
                    }`}
                  >
                    <History className="w-3.5 h-3.5" />
                    <span>Sessions</span>
                  </button>
                )}

                {!selectedBot.isSystem && selectedBot.lifecycle === "permanent" && (
                  <button
                    type="button"
                    onClick={() => setModalState({ open: true, mode: "edit", bot: selectedBot })}
                    title={`Edit ${selectedBot.handle} settings`}
                    aria-label={`Edit ${selectedBot.handle} settings`}
                    className="p-2 rounded-lg border border-zinc-800 text-zinc-400 hover:text-zinc-100 hover:bg-zinc-900 [.light_&]:border-[#C3C2B7] [.light_&]:text-[#3D3D3A] [.light_&]:hover:bg-[#EFE9DE] transition-colors cursor-pointer"
                  >
                    <Edit3 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </header>

            {/* Body: Stream + Composer + Drawers */}
            <div className="flex-1 flex min-h-0 gap-2.5 relative">
              <div className="flex-1 flex flex-col min-w-0 min-h-0">
                <div
                  ref={scrollContainerRef}
                  className="flex-1 overflow-y-auto px-2 md:px-6 py-4 custom-chat-scrollbar flex flex-col"
                >
                  {isManagerSelected ? (
                    managerIsSessionLoading ? (
                      <div className="max-w-3xl w-full mx-auto flex flex-col gap-6 pt-4 animate-pulse select-none">
                        <div className="flex gap-3 items-start w-full">
                          <div className="w-7 h-7 rounded-full bg-zinc-800/50 [.light_&]:bg-[#C3C2B7]/60 flex-shrink-0" />
                          <div className="flex flex-col gap-2.5 flex-1">
                            <div className="h-3.5 rounded bg-zinc-800/50 [.light_&]:bg-[#C3C2B7]/60 w-1/4" />
                            <div className="h-3.5 rounded bg-zinc-800/50 [.light_&]:bg-[#C3C2B7]/60 w-3/4" />
                          </div>
                        </div>
                      </div>
                    ) : managerMessages.length === 0 ? (
                      <div className="flex-1 flex items-center justify-center px-4 select-none">
                        <p className="text-[14px] font-sans text-zinc-400 [.light_&]:text-[#6C6A64] text-center">
                          Begin chatting with{" "}
                          <span className="font-serif text-[#3A91EE]">@Manager</span>
                        </p>
                      </div>
                    ) : (
                      <div className="max-w-3xl w-full mx-auto flex flex-col gap-7 pb-6">
                        {managerMessages.map((msg) => (
                          <div key={msg.id} className="w-full">
                            {msg.role === "user" ? (
                              <div className="flex flex-col items-end w-full">
                                <UserBubble
                                  messageId={msg.id}
                                  content={msg.content}
                                  onImageClick={onPreviewImage || (() => {})}
                                  onDocumentClick={onPreviewDocument}
                                  onEditSave={onEditManagerUserMessage}
                                />
                              </div>
                            ) : (
                              <AssistantResponseBubble
                                sessionId={managerSessionId}
                                msg={msg}
                                setActiveFile={setManagerActiveFile || (() => {})}
                                onScrollToBottom={scrollToBottom}
                                messages={managerMessages}
                                activeFileVersions={managerActiveFileVersions}
                                setActiveFileVersions={setManagerActiveFileVersions || (() => {})}
                                onFeedback={onManagerAssistantFeedback}
                                onRetry={onManagerAssistantRetry}
                                onSendPrompt={onSendManagerMessage}
                                onProceedPlan={onProceedManagerPlan}
                                showVoxKageBadge={true}
                              />
                            )}
                          </div>
                        ))}
                        <div ref={messagesEndRef} />
                      </div>
                    )
                  ) : currentWorkerSid && loadingWorkerSessionId === currentWorkerSid ? (
                    <div className="max-w-3xl w-full mx-auto flex flex-col gap-6 pt-4 animate-pulse select-none">
                      <div className="flex gap-3 items-start w-full">
                        <div className="w-7 h-7 rounded-full bg-zinc-800/50 [.light_&]:bg-[#C3C2B7]/60 flex-shrink-0" />
                        <div className="flex flex-col gap-2.5 flex-1">
                          <div className="h-3.5 rounded bg-zinc-800/50 [.light_&]:bg-[#C3C2B7]/60 w-1/3" />
                          <div className="h-3.5 rounded bg-zinc-800/50 [.light_&]:bg-[#C3C2B7]/60 w-2/3" />
                        </div>
                      </div>
                    </div>
                  ) : activeWorkerMessages.length === 0 ? (
                    <div className="flex-1 flex items-center justify-center px-4 select-none">
                      <p className="text-[14px] font-sans text-zinc-400 [.light_&]:text-[#6C6A64] text-center">
                        Begin chatting with{" "}
                        <span className="font-serif text-[#3A91EE]">{selectedBot.handle}</span>
                      </p>
                    </div>
                  ) : (
                    <div className="max-w-3xl w-full mx-auto flex flex-col gap-7 pb-6">
                      {activeWorkerMessages.map((msg) => (
                        <div key={msg.id} className="w-full">
                          {msg.role === "user" ? (
                            <div className="flex flex-col items-end w-full">
                              <UserBubble
                                messageId={msg.id}
                                content={msg.content}
                                onImageClick={onPreviewImage || (() => {})}
                                onDocumentClick={onPreviewDocument}
                                readOnly={true}
                              />
                            </div>
                          ) : (
                            <AssistantResponseBubble
                              sessionId={currentWorkerSid}
                              msg={msg}
                              setActiveFile={setManagerActiveFile || (() => {})}
                              onScrollToBottom={scrollToBottom}
                              messages={activeWorkerMessages}
                              activeFileVersions={managerActiveFileVersions}
                              setActiveFileVersions={setManagerActiveFileVersions || (() => {})}
                              showVoxKageBadge={true}
                            />
                          )}
                        </div>
                      ))}
                      <div ref={messagesEndRef} />
                    </div>
                  )}
                </div>

                {/* Composer OR Busy Worker Lock Banner */}
                <div className="px-0.5 md:px-6 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-1 pt-1.5 flex-shrink-0 w-full max-w-3xl mx-auto">
                  {isWorkerBusy ? (
                    <div className="w-full rounded-2xl border border-zinc-800 bg-[#0d0d13] [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#C3C2B7] px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                      <div className="flex items-center gap-2.5 text-[13px] text-zinc-300 [.light_&]:text-[#3D3D3A]">
                        <Loader2 className="w-4 h-4 text-[#3A91EE] animate-spin flex-shrink-0" />
                        <span>
                          <strong className="font-serif font-normal text-[#3A91EE]">
                            {selectedBot.handle}
                          </strong>{" "}
                          is actively working ({selectedBot.step_count}/{selectedBot.max_steps}). Messaging is paused until done.
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          const mgr = allBots.find((b) => b.isSystem);
                          if (mgr) onSelectBotId(mgr.id);
                        }}
                        className="px-3 py-1.5 rounded-lg text-[12px] font-medium bg-zinc-100 text-zinc-950 hover:bg-white [.light_&]:bg-[#141413] [.light_&]:text-[#FAF9F5] [.light_&]:hover:bg-[#252523] transition-colors cursor-pointer flex-shrink-0 self-end sm:self-auto"
                      >
                        Ask @Manager
                      </button>
                    </div>
                  ) : (
                    <PromptInput
                      key={selectedBot.id}
                      isSession={true}
                      compact={true}
                      placeholder={`Ask ${selectedBot.handle}, type / for commands, @ for agents`}
                      onSubmit={
                        isManagerSelected
                          ? onSendManagerMessage
                          : handleCustomBotPromptSubmit
                      }
                      isStreaming={isManagerSelected ? managerIsStreaming : false}
                      onStop={isManagerSelected ? onStopManagerGeneration : undefined}
                      selectedModel={
                        !isManagerSelected && selectedBot.assigned_model
                          ? selectedBot.assigned_model
                          : selectedModel
                      }
                      setSelectedModel={
                        !isManagerSelected
                          ? async (m) => {
                              await updateBotApi(selectedBot.id, { assigned_model: m });
                              await refreshBotsStore();
                            }
                          : setSelectedModel
                      }
                      selectedVariant={selectedVariant}
                      setSelectedVariant={setSelectedVariant}
                      modelsList={modelsList}
                      onOpenMoreModels={
                        !isManagerSelected
                          ? () => setModalState({ open: true, mode: "edit", bot: selectedBot })
                          : onOpenMoreModels
                      }
                      contextPercent={isManagerSelected ? managerContextPercent : 0}
                      comments={isManagerSelected ? managerComments : []}
                      onRemoveComment={isManagerSelected ? onRemoveManagerComment : undefined}
                      onClickComment={(fileName, line) => {
                        const matchingFile = sessionArtifacts.find((f) => f.name === fileName);
                        if (matchingFile && setManagerActiveFile) {
                          setManagerActiveFile({
                            name: fileName,
                            code: matchingFile.versions[matchingFile.versions.length - 1].code,
                          });
                          onSetJumpToLine?.(line);
                          onSetShowArtifactsPanel?.(false);
                        }
                      }}
                      attachments={attachments}
                      uploadingStates={uploadingStates}
                      onUpload={onUpload}
                      onRemoveAttachment={onRemoveAttachment}
                      onPreviewImage={onPreviewImage}
                      onPreviewDocument={onPreviewDocument}
                      editingFile={isManagerSelected ? managerEditingFile : null}
                      onRemoveEditingFile={
                        isManagerSelected ? onRemoveManagerEditingFile : undefined
                      }
                      buildMode={buildMode}
                      setBuildMode={setBuildMode}
                      tasks={isManagerSelected ? managerTasks : []}
                      availableBots={allBots}
                    />
                  )}
                </div>
              </div>

              {/* Real Working Per-Bot Todo List Side Drawer */}
              {showTodoDrawer && (
                <>
                  <div
                    onClick={() => setShowTodoDrawer(false)}
                    className="fixed inset-0 bg-black/50 backdrop-blur-[1px] z-40 md:hidden animate-fadeIn"
                  />
                  <div className="fixed inset-y-0 right-0 z-50 w-[285px] max-w-[82vw] md:static md:inset-auto md:z-auto md:w-[295px] lg:w-[315px] h-full md:rounded-2xl border-l md:border border-zinc-800/80 bg-[#09090e] [.light_&]:bg-[#FAF9F5] [.light_&]:border-[#C3C2B7] flex flex-col overflow-hidden flex-shrink-0">
                    <div className="h-14 px-4 flex items-center justify-between border-b border-zinc-800/70 [.light_&]:border-[#E2DFD7]">
                      <div className="flex items-center gap-2 text-[13.5px] font-medium text-zinc-100 [.light_&]:text-[#141413]">
                        <ListTodo className="w-4 h-4 text-zinc-400 [.light_&]:text-[#3D3D3A]" />
                        <span>{selectedBot.handle} Tasks</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowTodoDrawer(false)}
                        aria-label="Close tasks panel"
                        className="p-1 rounded-md text-zinc-400 hover:text-zinc-100 [.light_&]:text-[#6C6A64] [.light_&]:hover:text-[#141413] cursor-pointer"
                      >
                        <X className="w-4 h-4" />
                      </button>
                    </div>

                    <div className="flex-1 overflow-y-auto p-4 space-y-2.5">
                      {selectedBot.todos.length === 0 ? (
                        <div className="py-10 px-2 text-center">
                          <p className="text-[12.5px] text-zinc-500 [.light_&]:text-[#6C6A64]">
                            No active tasks assigned to {selectedBot.handle}.
                          </p>
                        </div>
                      ) : (
                        selectedBot.todos.map((todo) => (
                          <div
                            key={todo.id}
                            className="w-full flex items-start gap-2.5 p-2.5 rounded-xl border border-zinc-800/80 bg-[#121218] [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#C3C2B7] text-left"
                          >
                            {todo.status === "completed" ? (
                              <CheckCircle2 className="w-4 h-4 mt-0.5 flex-shrink-0 text-emerald-500 [.light_&]:text-[#141413]" />
                            ) : todo.status === "in_progress" ? (
                              <Loader2 className="w-4 h-4 mt-0.5 flex-shrink-0 text-[#3A91EE] animate-spin" />
                            ) : (
                              <Circle className="w-4 h-4 mt-0.5 flex-shrink-0 text-zinc-500 [.light_&]:text-[#6C6A64]" />
                            )}
                            <span
                              className={`text-[12.5px] leading-snug ${
                                todo.status === "completed"
                                  ? "line-through text-zinc-500 [.light_&]:text-[#6C6A64]"
                                  : todo.status === "in_progress"
                                  ? "text-zinc-100 font-medium [.light_&]:text-[#141413]"
                                  : "text-zinc-300 [.light_&]:text-[#3D3D3A]"
                              }`}
                            >
                              {todo.text}
                            </span>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </>
              )}

              {/* Responsive Right-Side Sessions Drawer for @Manager & All Permanent Bots */}
              {isPermanentBotSelected && (
                <BotSessionsDrawer
                  isOpen={showSessionsDrawer}
                  onClose={() => setShowSessionsDrawer(false)}
                  botHandle={selectedBot.handle}
                  sessions={isManagerSelected ? managerSessions : customBotVisibleSessions}
                  activeSessionId={isManagerSelected ? managerSessionId : currentWorkerSid}
                  onSelectSession={
                    isManagerSelected
                      ? onSelectManagerSession
                      : handleSelectCustomWorkerSession
                  }
                  onCreateNewChat={
                    isManagerSelected
                      ? onCreateNewManagerChat
                      : handleCreateNewCustomWorkerChat
                  }
                  onToggleStar={onToggleSessionStar}
                  onRenameSession={onRenameSession}
                  onDeleteSession={
                    isManagerSelected ? onDeleteSession : handleDeleteCustomWorkerSession
                  }
                />
              )}
            </div>
          </div>
        )}
      </div>

      {/* === LIGHT/DARK RESPONSIVE CREATE / EDIT BOT MODAL === */}
      {modalState.open && (
        <BotEditorModal
          mode={modalState.mode}
          initialBot={modalState.bot}
          modelsList={modelsList}
          defaultModel={selectedModel}
          onToggleFavourite={onToggleFavourite}
          onClose={() => setModalState({ open: false, mode: "create", bot: null })}
          onSave={handleSaveBotModal}
        />
      )}
    </section>
  );
}
