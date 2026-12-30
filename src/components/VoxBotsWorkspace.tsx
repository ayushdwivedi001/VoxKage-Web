"use client";

import React, { useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Bot,
  Check,
  CheckCircle2,
  Circle,
  ListTodo,
  Lock,
  PanelLeft,
  Plus,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { OutlinedVoxMascot } from "@/components/OutlinedVoxMascot";
import PromptInput from "@/components/PromptInput";
import { HighlightedMentionText } from "@/components/HighlightedMentionText";
import { Attachment } from "@/components/MessageAttachmentsRow";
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
}: VoxBotsWorkspaceProps) {
  const { customBots } = useVoxBotsRegistry();

  const [managerOverrides, setManagerOverrides] = useState<{
    todos?: BotTodoItem[];
    messages?: BotPreviewMessage[];
  }>({});

  const managerBot = useMemo<VoxBot>(
    () => ({
      ...DEFAULT_MANAGER_BOT,
      todos: managerOverrides.todos ?? DEFAULT_MANAGER_BOT.todos,
      messages: managerOverrides.messages ?? DEFAULT_MANAGER_BOT.messages,
    }),
    [managerOverrides]
  );

  const allBots = useMemo(() => [managerBot, ...customBots], [managerBot, customBots]);

  const [selectedBotId, setSelectedBotId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [filterTab, setFilterTab] = useState<"all" | "permanent" | "temporary">("all");
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showTodoDrawer, setShowTodoDrawer] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement | null>(null);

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
      role: newRole.trim() || `Specialist Assistant · Reports to @Manager`,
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
      messages: [
        {
          id: `msg-${Date.now()}-1`,
          sender: "system",
          text: `${handle} created (${newLifecycle}). Reports directly to @Manager and logs execution steps here.`,
          timestamp: "Just now",
        },
      ],
    };

    const next = [...customBots, created];
    writeCustomBots(next);
    setShowCreateModal(false);
    setSelectedBotId(created.id);
    setShowTodoDrawer(false);
  };

  const handleDeleteBot = (botId: string) => {
    const target = allBots.find((b) => b.id === botId);
    if (!target || target.isSystem) return;
    const next = customBots.filter((b) => b.id !== botId);
    writeCustomBots(next);
    if (selectedBotId === botId) {
      setSelectedBotId(null);
      setShowTodoDrawer(false);
    }
    setConfirmDeleteId(null);
  };

  const handleToggleTodo = (bot: VoxBot, todoId: string) => {
    const updatedTodos = bot.todos.map((t) =>
      t.id === todoId ? { ...t, done: !t.done } : t
    );
    if (bot.isSystem) {
      setManagerOverrides((prev) => ({ ...prev, todos: updatedTodos }));
      return;
    }
    const next = customBots.map((b) =>
      b.id === bot.id ? { ...b, todos: updatedTodos } : b
    );
    writeCustomBots(next);
  };

  const handleSendBotPrompt = (text: string) => {
    if (!selectedBot) return;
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

    const infoReply: BotPreviewMessage = {
      id: `s-${Date.now() + 1}`,
      sender: "system",
      text: `UI Preview: direct messaging to ${handle} will connect once the backend agent orchestrator is wired.`,
      timestamp: nowLabel,
    };

    const nextMessages = [...selectedBot.messages, userMsg, infoReply];
    if (selectedBot.isSystem) {
      setManagerOverrides((prev) => ({ ...prev, messages: nextMessages }));
    } else {
      const next = customBots.map((b) =>
        b.id === selectedBot.id ? { ...b, messages: nextMessages } : b
      );
      writeCustomBots(next);
    }

    requestAnimationFrame(() => {
      messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    });
  };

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
        } flex-col w-full md:w-[330px] lg:w-[360px] h-full flex-shrink-0 rounded-2xl border border-zinc-800/80 bg-[#09090e] [.light_&]:bg-[#FAF9F5] [.light_&]:border-[#C3C2B7] overflow-hidden select-none`}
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
                    setConfirmDeleteId(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedBotId(bot.id);
                      setShowTodoDrawer(false);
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

                  {/* Handle + Subtitle + Lifecycle/Status */}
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
              Select @Manager or add a specialist bot on the left to inspect its stream and todo list.
            </p>
          </div>
        ) : (
          /* Active Bot Room */
          <div className="flex-1 flex flex-col h-full min-w-0 gap-2">
            {/* Floating Room Header Card matching Roster Geometry */}
            <header className="h-16 px-4 md:px-5 flex items-center justify-between gap-3 rounded-2xl border border-zinc-800/80 bg-[#09090e] [.light_&]:bg-[#FAF9F5] [.light_&]:border-[#C3C2B7] flex-shrink-0">
              <div className="flex items-center gap-3 min-w-0">
                <button
                  type="button"
                  onClick={() => {
                    setSelectedBotId(null);
                    setShowTodoDrawer(false);
                  }}
                  aria-label="Back to VoxBots list"
                  className="p-1.5 -ml-1 rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-white/5 [.light_&]:text-[#3D3D3A] [.light_&]:hover:text-[#141413] [.light_&]:hover:bg-black/5 transition-colors cursor-pointer"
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
                    <h2 className="text-[15px] font-medium truncate text-zinc-100 [.light_&]:text-[#141413]">
                      {formatBotHandle(selectedBot.name)}
                    </h2>
                    <span className="text-[11px] font-mono px-1.5 py-0.5 rounded border border-zinc-800 text-zinc-400 [.light_&]:border-[#C3C2B7] [.light_&]:text-[#3D3D3A]">
                      {selectedBot.status === "busy" ? "Busy" : "Idle"}
                    </span>
                  </div>
                  <p className="text-[12px] truncate text-zinc-400 [.light_&]:text-[#6C6A64]">
                    {selectedBot.role}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 flex-shrink-0">
                <button
                  type="button"
                  onClick={() => setShowTodoDrawer((prev) => !prev)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-[12px] font-medium border transition-colors cursor-pointer ${
                    showTodoDrawer
                      ? "border-zinc-600 bg-zinc-800 text-zinc-100 [.light_&]:border-[#141413] [.light_&]:bg-[#141413] [.light_&]:text-[#FAF9F5]"
                      : "border-zinc-800 text-zinc-300 hover:bg-zinc-900 [.light_&]:border-[#C3C2B7] [.light_&]:text-[#3D3D3A] [.light_&]:hover:bg-[#EFE9DE]"
                  }`}
                >
                  <ListTodo className="w-3.5 h-3.5" />
                  <span>
                    Tasks ({completedTodosCount}/{selectedBot.todos.length})
                  </span>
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

            {/* Body: Messages + Compact PromptInput + Optional Collapsible Todo Drawer */}
            <div className="flex-1 flex min-h-0 gap-2.5">
              {/* Room Stream & Composer Column */}
              <div className="flex-1 flex flex-col min-w-0 min-h-0">
                <div className="flex-1 overflow-y-auto px-2 md:px-6 py-4 space-y-4 custom-chat-scrollbar">
                  {/* Clean Spec Overview Card inside Room */}
                  <div className="max-w-3xl mx-auto rounded-2xl border border-zinc-800/80 bg-[#0d0d13] p-4 [.light_&]:bg-[#FAF9F5] [.light_&]:border-[#C3C2B7]">
                    <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-zinc-800/70 [.light_&]:border-[#E2DFD7]">
                      <div className="flex items-center gap-2 text-[12px] font-mono text-zinc-400 [.light_&]:text-[#3D3D3A]">
                        <ShieldCheck className="w-3.5 h-3.5" />
                        <span>
                          {selectedBot.isSystem
                            ? "Permanent Orchestrator"
                            : `${selectedBot.lifecycle === "permanent" ? "Permanent Bot" : "Temporary Bot"}`}
                        </span>
                      </div>
                      <span className="text-[11.5px] font-mono text-zinc-500 [.light_&]:text-[#6C6A64]">
                        Model: {selectedBot.modelLabel}
                      </span>
                    </div>
                    <p className="mt-2.5 text-[13px] leading-relaxed text-zinc-300 [.light_&]:text-[#3D3D3A]">
                      <HighlightedMentionText text={selectedBot.personality} />
                    </p>
                  </div>

                  {/* Conversation / Activity Bubbles */}
                  <div className="max-w-3xl mx-auto space-y-3 pt-1">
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
                                ? "bg-zinc-800 border-zinc-700 text-zinc-100 [.light_&]:bg-[#141413] [.light_&]:border-[#141413] [.light_&]:text-[#FAF9F5]"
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
                </div>

                {/* Reused Full-Featured Compact VoxKage PromptInput */}
                <div className="px-1 md:px-6 pb-0.5 pt-1 flex-shrink-0 w-full max-w-3xl mx-auto">
                  <PromptInput
                    key={selectedBot.id}
                    isSession={true}
                    compact={true}
                    placeholder={`Ask ${formatBotHandle(selectedBot.name)}, type / for commands, @ for agents`}
                    onSubmit={handleSendBotPrompt}
                    selectedModel={selectedModel}
                    setSelectedModel={setSelectedModel}
                    selectedVariant={selectedVariant}
                    setSelectedVariant={setSelectedVariant}
                    modelsList={modelsList}
                    onOpenMoreModels={onOpenMoreModels}
                    attachments={attachments}
                    uploadingStates={uploadingStates}
                    onUpload={onUpload}
                    onRemoveAttachment={onRemoveAttachment}
                    onPreviewImage={onPreviewImage}
                    onPreviewDocument={onPreviewDocument}
                    buildMode={buildMode}
                    setBuildMode={setBuildMode}
                    availableBots={allBots}
                  />
                </div>
              </div>

              {/* Per-Bot Todo List Side Drawer */}
              {showTodoDrawer && (
                <div className="fixed inset-0 z-30 md:static md:inset-auto md:z-auto w-full md:w-[300px] lg:w-[320px] md:rounded-2xl border border-zinc-800/80 bg-[#09090e] [.light_&]:bg-[#FAF9F5] [.light_&]:border-[#C3C2B7] flex flex-col overflow-hidden">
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
              )}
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
