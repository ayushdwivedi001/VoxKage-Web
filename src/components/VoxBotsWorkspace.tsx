"use client";

import React, { useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Bot,
  Check,
  CheckCircle2,
  Circle,
  History,
  ListTodo,
  Lock,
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
import { HighlightedMentionText } from "@/components/HighlightedMentionText";
import { Attachment } from "@/components/MessageAttachmentsRow";
import { Message } from "@/lib/chatHelpers";
import { TaskItem } from "@/components/TaskListWidget";
import {
  BotLifecycle,
  BotPreviewMessage,
  BotTodoItem,
  DEFAULT_MANAGER_BOT,
  VoxBot,
  formatBotHandle,
  useVoxBotsRegistry,
  writeCustomBots,
} from "@/lib/botsRegistry";

interface ModelOption {
  name: string;
  desc: string;
  unavailable?: boolean;
  requiresUpgrade?: boolean;
  isFavourite?: boolean;
}

interface VoxBotsWorkspaceProps {
  onToggleSidebar?: () => void;
  selectedModel: string;
  setSelectedModel: (model: string) => void;
  selectedVariant: string;
  setSelectedVariant: (variant: string) => void;
  modelsList: ModelOption[];
  onOpenMoreModels: () => void;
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
  onManagerAssistantFeedback?: (messageId: string, feedbackType: "thumbs_up" | "thumbs_down", comments?: string) => Promise<void>;
  onManagerAssistantRetry?: (messageId: string) => void;
  onProceedManagerPlan?: (title: string, comments: string[]) => void;
  onToggleSessionStar: (sessionId: string, starred: boolean) => void;
  onRenameSession: (sessionId: string, newName: string) => void;
  onDeleteSession: (sessionId: string) => void;
  sessionArtifacts?: Array<{ name: string; type: string; versions: Array<{ version: number; code: string }> }>;
  onSetShowArtifactsPanel?: (show: boolean) => void;
  onSetJumpToLine?: (line: number | null) => void;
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
  selectedModel,
  setSelectedModel,
  selectedVariant,
  setSelectedVariant,
  modelsList,
  onOpenMoreModels,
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
  sessionArtifacts = [],
  onSetShowArtifactsPanel,
  onSetJumpToLine,
}: VoxBotsWorkspaceProps) {
  const { customBots } = useVoxBotsRegistry();

  const [managerTodosOverride, setManagerTodosOverride] = useState<BotTodoItem[] | null>(null);

  const managerBot = useMemo<VoxBot>(
    () => ({
      ...DEFAULT_MANAGER_BOT,
      status: managerIsStreaming ? "busy" : "idle",
      todos: managerTodosOverride ?? DEFAULT_MANAGER_BOT.todos,
    }),
    [managerIsStreaming, managerTodosOverride]
  );

  const allBots = useMemo(() => [managerBot, ...customBots], [managerBot, customBots]);

  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [filterTab, setFilterTab] = useState<"all" | "permanent" | "temporary">("all");
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showTodoDrawer, setShowTodoDrawer] = useState(false);
  const [showSessionsDrawer, setShowSessionsDrawer] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  // Create form state
  const [newName, setNewName] = useState("");
  const [newRole, setNewRole] = useState("");
  const [newPersonality, setNewPersonality] = useState("");
  const [newLifecycle, setNewLifecycle] = useState<BotLifecycle>("permanent");
  const [newModel, setNewModel] = useState("User Active Model");
  const [formError, setFormError] = useState<string | null>(null);

  const filteredBots = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allBots.filter((bot) => {
      if (filterTab === "permanent" && bot.lifecycle !== "permanent") return false;
      if (filterTab === "temporary" && bot.lifecycle !== "temporary") return false;
      if (!q) return true;
      return (
        bot.name.toLowerCase().includes(q) ||
        bot.role.toLowerCase().includes(q) ||
        bot.modelLabel.toLowerCase().includes(q)
      );
    });
  }, [allBots, searchQuery, filterTab]);

  const selectedBot = useMemo(
    () => allBots.find((b) => b.id === selectedBotId) || null,
    [allBots, selectedBotId]
  );

  const scrollToBottom = () => {
    requestAnimationFrame(() => {
      messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    });
  };

  const openCreateModal = () => {
    setNewName("");
    setNewRole("");
    setNewPersonality("");
    setNewLifecycle("permanent");
    setNewModel("User Active Model");
    setFormError(null);
    setShowCreateModal(true);
  };

  const handleCreateBot = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedCore = newName.trim().replace(/^@+/, "");
    if (!cleanedCore) {
      setFormError("Please enter a bot name.");
      return;
    }
    if (cleanedCore.toLowerCase() === "manager") {
      setFormError("@Manager is a permanent built-in role. Choose another name.");
      return;
    }
    const handle = formatBotHandle(cleanedCore);
    if (customBots.some((b) => formatBotHandle(b.name).toLowerCase() === handle.toLowerCase())) {
      setFormError("A bot with that handle already exists.");
      return;
    }

    const created: VoxBot = {
      id: `bot-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name: handle,
      role: newRole.trim() || "Specialist Assistant · Reports to @Manager",
      personality:
        newPersonality.trim() ||
        "Focused specialist agent collaborating under @Manager supervision.",
      lifecycle: newLifecycle,
      status: "idle",
      modelLabel: newModel.trim() || "User Active Model",
      isSystem: false,
      todos: [
        {
          id: `todo-${Date.now()}-1`,
          label: "Await task assignment from sir or @Manager",
          done: false,
        },
      ],
      messages: [],
    };

    const next = [...customBots, created];
    writeCustomBots(next);
    setShowCreateModal(false);
    setSelectedBotId(created.id);
    setShowTodoDrawer(false);
    setShowSessionsDrawer(false);
  };

  const handleDeleteBot = (botId: string) => {
    const target = allBots.find((b) => b.id === botId);
    if (!target || target.isSystem) return;
    const next = customBots.filter((b) => b.id !== botId);
    writeCustomBots(next);
    if (selectedBotId === botId) {
      setSelectedBotId(null);
      setShowTodoDrawer(false);
      setShowSessionsDrawer(false);
    }
    setConfirmDeleteId(null);
  };

  const handleToggleTodo = (bot: VoxBot, todoId: string) => {
    const updatedTodos = bot.todos.map((t) =>
      t.id === todoId ? { ...t, done: !t.done } : t
    );
    if (bot.isSystem) {
      setManagerTodosOverride(updatedTodos);
      return;
    }
    const next = customBots.map((b) =>
      b.id === bot.id ? { ...b, todos: updatedTodos } : b
    );
    writeCustomBots(next);
  };

  const handleCustomBotPromptSubmit = (text: string) => {
    if (!selectedBot || selectedBot.isSystem) return;
    const trimmed = text.trim();
    if (!trimmed) return;

    const nowLabel = new Date().toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });

    const handle = formatBotHandle(selectedBot.name);
    const userMsg: BotPreviewMessage = {
      id: `u-${Date.now()}`,
      sender: "user",
      text: trimmed,
      timestamp: nowLabel,
    };
    const previewReply: BotPreviewMessage = {
      id: `s-${Date.now() + 1}`,
      sender: "system",
      text: `${handle} specialist execution connects in the next orchestration phase. @Manager is live now for direct tasks and shared Home threads.`,
      timestamp: nowLabel,
    };

    const next = customBots.map((b) =>
      b.id === selectedBot.id
        ? { ...b, messages: [...b.messages, userMsg, previewReply] }
        : b
    );
    writeCustomBots(next);
    scrollToBottom();
  };

  const isManagerSelected = Boolean(selectedBot?.isSystem);
  const completedTodosCount = selectedBot
    ? selectedBot.todos.filter((t) => t.done).length
    : 0;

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
            onClick={openCreateModal}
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

        {/* Telegram-Style Filter Tabs */}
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
              const handle = formatBotHandle(bot.name);
              const isSelected = selectedBotId === bot.id;
              const pendingCount = bot.todos.filter((t) => !t.done).length;
              const isConfirmingDelete = confirmDeleteId === bot.id;

              return (
                <div
                  key={bot.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    setSelectedBotId(bot.id);
                    setShowTodoDrawer(false);
                    setShowSessionsDrawer(false);
                    setConfirmDeleteId(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedBotId(bot.id);
                      setShowTodoDrawer(false);
                      setShowSessionsDrawer(false);
                      setConfirmDeleteId(null);
                    }
                  }}
                  className={`group relative flex items-center gap-3 w-full px-3 py-2.5 rounded-xl border transition-colors cursor-pointer text-left ${
                    isSelected
                      ? "bg-[#15151d] border-zinc-700/80 [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#C3C2B7]"
                      : "bg-transparent border-transparent hover:bg-[#101016] [.light_&]:hover:bg-[#EFE9DE]/60"
                  }`}
                >
                  {/* Bot PFP Avatar */}
                  <div
                    className={`w-11 h-11 rounded-full flex-shrink-0 flex items-center justify-center border transition-colors ${
                      isSelected
                        ? "border-zinc-500 bg-[#1a1a24] text-zinc-100 [.light_&]:border-[#3D3D3A] [.light_&]:bg-[#FAF9F5] [.light_&]:text-[#141413]"
                        : "border-zinc-800 bg-[#111118] text-zinc-200 [.light_&]:border-[#C3C2B7] [.light_&]:bg-[#EFE9DE] [.light_&]:text-[#141413]"
                    }`}
                  >
                    {bot.isSystem ? (
                      <OutlinedVoxMascot
                        className="w-[24px] h-[24px]"
                        strokeWidth={5.8}
                      />
                    ) : (
                      <span className="text-[12.5px] font-medium tracking-wide font-mono">
                        {getInitials(handle)}
                      </span>
                    )}
                  </div>

                  {/* Handle + Subtitle + Status/Badge */}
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

                      <span className="text-[11px] font-mono text-zinc-500 [.light_&]:text-[#6C6A64] flex-shrink-0">
                        {bot.status === "busy" ? "Busy" : "Idle"}
                      </span>
                    </div>

                    <div className="flex items-center justify-between gap-2 mt-0.5">
                      <p className="text-[12.5px] truncate text-zinc-400 [.light_&]:text-[#3D3D3A]">
                        {bot.role}
                      </p>
                      {pendingCount > 0 && (
                        <span
                          title={`${pendingCount} open tasks`}
                          className="flex-shrink-0 min-w-[20px] h-[20px] px-1.5 inline-flex items-center justify-center rounded-full text-[11px] font-sans font-medium bg-[#3A91EE] text-white"
                        >
                          {pendingCount}
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Delete Action (strictly hidden for permanent @Manager) */}
                  {!bot.isSystem && (
                    <div
                      className="flex items-center gap-1 flex-shrink-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {isConfirmingDelete ? (
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => handleDeleteBot(bot.id)}
                            aria-label={`Confirm remove ${handle}`}
                            className="p-1.5 rounded-md bg-red-500/15 text-red-400 hover:bg-red-500/25 [.light_&]:bg-red-600/10 [.light_&]:text-red-700 [.light_&]:hover:bg-red-600/20 transition-colors cursor-pointer"
                          >
                            <Check className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            aria-label="Cancel remove"
                            className="p-1.5 rounded-md text-zinc-400 hover:text-zinc-200 [.light_&]:text-[#6C6A64] [.light_&]:hover:text-[#141413] cursor-pointer"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(bot.id)}
                          aria-label={`Remove ${handle}`}
                          className="opacity-100 md:opacity-0 md:group-hover:opacity-100 p-1.5 rounded-lg text-zinc-500 hover:text-red-400 hover:bg-zinc-800/70 [.light_&]:text-[#6C6A64] [.light_&]:hover:text-red-700 [.light_&]:hover:bg-[#DBDAD4] transition-all cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  )}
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
          /* Empty State: Centered Outlined Eye-Tracking + Blinking VoxKage Mascot */
          <div className="flex-1 w-full h-full flex flex-col items-center justify-center px-6 select-none">
            <OutlinedVoxMascot
              className="w-32 h-32 lg:w-36 lg:h-36 text-zinc-200 [.light_&]:text-[#141413]"
              strokeWidth={2.2}
              eyeStrokeWidth={2.4}
              trackCursor={true}
              blink={true}
            />
            <p className="mt-6 text-[13.5px] font-sans text-zinc-400 [.light_&]:text-[#3D3D3A] text-center max-w-sm">
              Select @Manager or add a specialist bot on the left to begin chatting.
            </p>
          </div>
        ) : (
          /* Active Bot Room */
          <div className="flex-1 flex flex-col h-full min-w-0 gap-2 relative">
            {/* Floating Room Header Card */}
            <header className="h-15 sm:h-16 px-3 sm:px-5 flex items-center justify-between gap-2 rounded-2xl border border-zinc-800/80 bg-[#09090e] [.light_&]:bg-[#FAF9F5] [.light_&]:border-[#C3C2B7] flex-shrink-0">
              <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
                <button
                  type="button"
                  onClick={() => {
                    setSelectedBotId(null);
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
                      {getInitials(selectedBot.name)}
                    </span>
                  )}
                </div>

                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h2 className="text-[14.5px] sm:text-[15px] font-medium truncate text-zinc-100 [.light_&]:text-[#141413]">
                      {formatBotHandle(selectedBot.name)}
                    </h2>
                    <span className="text-[10.5px] sm:text-[11px] font-mono px-1.5 py-0.5 rounded border border-zinc-800 text-zinc-400 [.light_&]:border-[#C3C2B7] [.light_&]:text-[#3D3D3A] flex-shrink-0">
                      {selectedBot.status === "busy" ? "Busy" : "Idle"}
                    </span>
                  </div>
                  <p className="text-[11.5px] sm:text-[12px] truncate text-zinc-400 [.light_&]:text-[#6C6A64]">
                    {selectedBot.role}
                  </p>
                </div>
              </div>

              {/* Right Controls: Tasks + Sessions (+ Delete if custom) */}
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

                {!selectedBot.isSystem && (
                  <button
                    type="button"
                    onClick={() => handleDeleteBot(selectedBot.id)}
                    aria-label={`Remove ${formatBotHandle(selectedBot.name)}`}
                    className="p-2 rounded-lg border border-zinc-800 text-zinc-400 hover:text-red-400 hover:border-red-500/40 [.light_&]:border-[#C3C2B7] [.light_&]:text-[#6C6A64] [.light_&]:hover:text-red-700 [.light_&]:hover:border-red-700/40 transition-colors cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </header>

            {/* Body: Messages Stream + Composer + Optional Right Drawers */}
            <div className="flex-1 flex min-h-0 gap-2.5 relative">
              {/* Stream + Composer Column */}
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
                  ) : selectedBot.messages.length === 0 ? (
                    <div className="flex-1 flex items-center justify-center px-4 select-none">
                      <p className="text-[14px] font-sans text-zinc-400 [.light_&]:text-[#6C6A64] text-center">
                        Begin chatting with{" "}
                        <span className="font-serif text-[#3A91EE]">
                          {formatBotHandle(selectedBot.name)}
                        </span>
                      </p>
                    </div>
                  ) : (
                    <div className="max-w-3xl w-full mx-auto space-y-3 pb-4">
                      {selectedBot.messages.map((msg) => {
                        if (msg.sender === "system") {
                          return (
                            <div key={msg.id} className="flex justify-center">
                              <div className="px-3.5 py-2 rounded-xl border border-zinc-800/70 bg-[#0d0d13] text-[12.5px] text-zinc-400 text-center max-w-lg [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#C3C2B7] [.light_&]:text-[#3D3D3A]">
                                <HighlightedMentionText text={msg.text} />
                              </div>
                            </div>
                          );
                        }
                        const isUser = msg.sender === "user";
                        return (
                          <div
                            key={msg.id}
                            className={`flex ${isUser ? "justify-end" : "justify-start"}`}
                          >
                            <div
                              className={`max-w-[82%] rounded-2xl px-4 py-2.5 text-[14px] leading-relaxed border ${
                                isUser
                                  ? "bg-[#202024] border-zinc-800/50 text-zinc-100"
                                  : "bg-[#121218] border-zinc-800 text-zinc-200 [.light_&]:bg-[#FAF9F5] [.light_&]:border-[#C3C2B7] [.light_&]:text-[#141413]"
                              }`}
                            >
                              <p className="whitespace-pre-wrap">
                                <HighlightedMentionText text={msg.text} />
                              </p>
                              <div className="mt-1 text-[10.5px] font-mono opacity-60 text-right">
                                {msg.timestamp}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                      <div ref={messagesEndRef} />
                    </div>
                  )}
                </div>

                {/* Compact Reused PromptInput with Mobile Bottom Clearance */}
                <div className="px-0.5 md:px-6 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-1 pt-1.5 flex-shrink-0 w-full max-w-3xl mx-auto">
                  <PromptInput
                    key={selectedBot.id}
                    isSession={true}
                    compact={true}
                    placeholder={`Ask ${formatBotHandle(selectedBot.name)}, type / for commands, @ for agents`}
                    onSubmit={
                      isManagerSelected
                        ? onSendManagerMessage
                        : handleCustomBotPromptSubmit
                    }
                    isStreaming={isManagerSelected ? managerIsStreaming : false}
                    onStop={isManagerSelected ? onStopManagerGeneration : undefined}
                    selectedModel={selectedModel}
                    setSelectedModel={setSelectedModel}
                    selectedVariant={selectedVariant}
                    setSelectedVariant={setSelectedVariant}
                    modelsList={modelsList}
                    onOpenMoreModels={onOpenMoreModels}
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
                </div>
              </div>

              {/* Per-Bot Todo List Side Drawer */}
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
                        <span>{formatBotHandle(selectedBot.name)} Todo List</span>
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
                      {selectedBot.todos.map((todo) => (
                        <button
                          key={todo.id}
                          type="button"
                          onClick={() => handleToggleTodo(selectedBot, todo.id)}
                          className="w-full flex items-start gap-2.5 p-2.5 rounded-xl border border-zinc-800/80 bg-[#121218] hover:border-zinc-700 [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#C3C2B7] [.light_&]:hover:border-[#3D3D3A]/60 text-left transition-colors cursor-pointer"
                        >
                          {todo.done ? (
                            <CheckCircle2 className="w-4 h-4 mt-0.5 flex-shrink-0 text-zinc-200 [.light_&]:text-[#141413]" />
                          ) : (
                            <Circle className="w-4 h-4 mt-0.5 flex-shrink-0 text-zinc-500 [.light_&]:text-[#6C6A64]" />
                          )}
                          <span
                            className={`text-[12.5px] leading-snug ${
                              todo.done
                                ? "line-through text-zinc-500 [.light_&]:text-[#6C6A64]"
                                : "text-zinc-200 [.light_&]:text-[#141413]"
                            }`}
                          >
                            {todo.label}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                </>
              )}

              {/* Responsive Right-Side Sessions Drawer */}
              <BotSessionsDrawer
                isOpen={showSessionsDrawer}
                onClose={() => setShowSessionsDrawer(false)}
                botHandle={formatBotHandle(selectedBot.name)}
                sessions={isManagerSelected ? managerSessions : []}
                activeSessionId={isManagerSelected ? managerSessionId : null}
                onSelectSession={(sid) => {
                  if (isManagerSelected) onSelectManagerSession(sid);
                }}
                onCreateNewChat={() => {
                  if (isManagerSelected) onCreateNewManagerChat();
                }}
                onToggleStar={onToggleSessionStar}
                onRenameSession={onRenameSession}
                onDeleteSession={onDeleteSession}
              />
            </div>
          </div>
        )}
      </div>

      {/* === CREATE NEW BOT MODAL === */}
      {showCreateModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/55"
          onClick={() => setShowCreateModal(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl border border-zinc-800 bg-[#0d0d13] text-zinc-100 p-5 [.light_&]:bg-[#FAF9F5] [.light_&]:border-[#C3C2B7] [.light_&]:text-[#141413]"
          >
            <div className="flex items-center justify-between pb-3 border-b border-zinc-800/80 [.light_&]:border-[#E2DFD7]">
              <div className="flex items-center gap-2">
                <Bot className="w-4 h-4 text-zinc-300 [.light_&]:text-[#3D3D3A]" />
                <h2
                  className="text-[18px] font-normal"
                  style={{ fontFamily: "Copernicus, Tiempos, Georgia, serif" }}
                >
                  Create Bot
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                aria-label="Close modal"
                className="p-1 rounded-lg text-zinc-400 hover:text-zinc-100 [.light_&]:text-[#6C6A64] [.light_&]:hover:text-[#141413] cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateBot} className="mt-4 space-y-3.5">
              {formError && (
                <div className="px-3 py-2 rounded-lg border border-red-500/40 bg-red-500/10 text-red-300 text-[12.5px] [.light_&]:border-red-700/30 [.light_&]:bg-red-500/10 [.light_&]:text-red-800">
                  {formError}
                </div>
              )}

              <div>
                <label className="block text-[12px] font-medium mb-1 text-zinc-300 [.light_&]:text-[#3D3D3A]">
                  Bot Handle
                </label>
                <input
                  type="text"
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="e.g. @Researcher, @Verifier, @JLPT"
                  className="w-full h-9 px-3 rounded-lg border border-zinc-800 bg-[#14141c] text-[13px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-zinc-600 [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#C3C2B7] [.light_&]:text-[#141413] [.light_&]:placeholder:text-[#6C6A64]"
                />
              </div>

              <div>
                <label className="block text-[12px] font-medium mb-1 text-zinc-300 [.light_&]:text-[#3D3D3A]">
                  Role / Specialty
                </label>
                <input
                  type="text"
                  value={newRole}
                  onChange={(e) => setNewRole(e.target.value)}
                  placeholder="e.g. Literature synthesis & Kumamoto lab tracker"
                  className="w-full h-9 px-3 rounded-lg border border-zinc-800 bg-[#14141c] text-[13px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-zinc-600 [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#C3C2B7] [.light_&]:text-[#141413] [.light_&]:placeholder:text-[#6C6A64]"
                />
              </div>

              <div>
                <label className="block text-[12px] font-medium mb-1 text-zinc-300 [.light_&]:text-[#3D3D3A]">
                  Personality & Instructions
                </label>
                <textarea
                  rows={3}
                  value={newPersonality}
                  onChange={(e) => setNewPersonality(e.target.value)}
                  placeholder="How should this bot work, communicate with @Manager, and handle tasks?"
                  className="w-full p-3 rounded-lg border border-zinc-800 bg-[#14141c] text-[13px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-zinc-600 resize-none [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#C3C2B7] [.light_&]:text-[#141413] [.light_&]:placeholder:text-[#6C6A64]"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[12px] font-medium mb-1 text-zinc-300 [.light_&]:text-[#3D3D3A]">
                    Retention
                  </label>
                  <select
                    value={newLifecycle}
                    onChange={(e) => setNewLifecycle(e.target.value as BotLifecycle)}
                    className="w-full h-9 px-2.5 rounded-lg border border-zinc-800 bg-[#14141c] text-[12.5px] text-zinc-100 focus:outline-none [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#C3C2B7] [.light_&]:text-[#141413]"
                  >
                    <option value="permanent">Permanent</option>
                    <option value="temporary">Temporary</option>
                  </select>
                </div>

                <div>
                  <label className="block text-[12px] font-medium mb-1 text-zinc-300 [.light_&]:text-[#3D3D3A]">
                    Model Assignment
                  </label>
                  <input
                    type="text"
                    value={newModel}
                    onChange={(e) => setNewModel(e.target.value)}
                    placeholder="User Active Model"
                    className="w-full h-9 px-2.5 rounded-lg border border-zinc-800 bg-[#14141c] text-[12.5px] text-zinc-100 focus:outline-none [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#C3C2B7] [.light_&]:text-[#141413]"
                  />
                </div>
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowCreateModal(false)}
                  className="px-3.5 py-2 rounded-lg text-[12.5px] font-medium border border-zinc-800 text-zinc-300 hover:bg-zinc-900 [.light_&]:border-[#C3C2B7] [.light_&]:text-[#3D3D3A] [.light_&]:hover:bg-[#EFE9DE] transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 rounded-lg text-[12.5px] font-medium bg-zinc-100 text-zinc-950 hover:bg-white [.light_&]:bg-[#141413] [.light_&]:text-[#FAF9F5] [.light_&]:hover:bg-[#252523] transition-colors cursor-pointer"
                >
                  Create Bot
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </section>
  );
}
