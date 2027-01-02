"use client";

import React, { useMemo, useRef, useState } from "react";
import {
  Check,
  Edit3,
  History,
  MoreHorizontal,
  Plus,
  Search,
  SlidersHorizontal,
  Star,
  Trash2,
  X,
} from "lucide-react";

export interface BotSessionRecord {
  id: string;
  name: string;
  created_at?: string;
  updated_at?: string;
  is_starred?: boolean;
  is_scheduled?: boolean;
  bot_id?: string | null;
  has_manager?: boolean;
  participating_bots?: string[];
}

interface BotSessionsDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  botHandle: string;
  sessions: BotSessionRecord[];
  activeSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  onCreateNewChat: () => void;
  onToggleStar: (sessionId: string, starred: boolean) => void;
  onRenameSession: (sessionId: string, newName: string) => void;
  onDeleteSession: (sessionId: string) => void;
}

export default function BotSessionsDrawer({
  isOpen,
  onClose,
  botHandle,
  sessions,
  activeSessionId,
  onSelectSession,
  onCreateNewChat,
  onToggleStar,
  onRenameSession,
  onDeleteSession,
}: BotSessionsDrawerProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [sortOrder, setSortOrder] = useState<"recent" | "alphabetical">("recent");
  const [showSortMenu, setShowSortMenu] = useState(false);
  const [activePopupSessionId, setActivePopupSessionId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [editingSessionId, setEditingSessionId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState("");

  const touchStartXRef = useRef<number | null>(null);

  const autoCloseMobile = () => {
    if (typeof window !== "undefined" && window.innerWidth < 768) {
      onClose();
    }
  };

  const handleTouchStart = (e: React.TouchEvent) => {
    touchStartXRef.current = e.touches[0].clientX;
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (touchStartXRef.current === null) return;
    const diffX = e.touches[0].clientX - touchStartXRef.current;
    // Swipe right dismisses the right-hand slide-over drawer
    if (diffX > 55) {
      touchStartXRef.current = null;
      onClose();
    }
  };

  const filteredSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = sessions.filter((s) =>
      !q ? true : (s.name || "").toLowerCase().includes(q)
    );
    if (sortOrder === "alphabetical") {
      return [...list].sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    }
    return list;
  }, [sessions, searchQuery, sortOrder]);

  const starredSessions = useMemo(
    () => filteredSessions.filter((s) => s.is_starred),
    [filteredSessions]
  );

  const directSessions = useMemo(
    () => filteredSessions.filter((s) => !s.is_starred && s.bot_id === botHandle),
    [filteredSessions, botHandle]
  );

  const sharedHomeSessions = useMemo(
    () =>
      filteredSessions.filter((s) => {
        if (s.is_starred || s.bot_id) return false;
        if (botHandle === "@Manager") {
          return (
            Boolean(s.has_manager) ||
            (Array.isArray(s.participating_bots) && s.participating_bots.includes("@Manager"))
          );
        }
        return Array.isArray(s.participating_bots) && s.participating_bots.includes(botHandle);
      }),
    [filteredSessions, botHandle]
  );

  if (!isOpen) return null;

  const commitRename = (sessionId: string) => {
    const trimmed = editingName.trim();
    if (trimmed) {
      onRenameSession(sessionId, trimmed);
    }
    setEditingSessionId(null);
    setEditingName("");
  };

  const renderSessionRow = (session: BotSessionRecord, showHomeBadge: boolean) => {
    const isActive = session.id === activeSessionId;
    const isStarred = Boolean(session.is_starred);
    const isPopupOpen = activePopupSessionId === session.id;
    const isConfirming = confirmDeleteId === session.id;
    const isRenaming = editingSessionId === session.id;

    return (
      <div key={session.id} className="relative group w-full">
        {isRenaming ? (
          <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border border-zinc-700 bg-[#18181c] [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#3D3D3A]">
            <input
              type="text"
              autoFocus
              value={editingName}
              onChange={(e) => setEditingName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitRename(session.id);
                if (e.key === "Escape") {
                  setEditingSessionId(null);
                  setEditingName("");
                }
              }}
              className="flex-1 min-w-0 bg-transparent text-[13px] text-white [.light_&]:text-[#141413] focus:outline-none"
            />
            <button
              type="button"
              onClick={() => commitRename(session.id)}
              aria-label="Save rename"
              className="p-1 rounded-md text-zinc-300 hover:text-white [.light_&]:text-[#141413] cursor-pointer"
            >
              <Check className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => {
                setEditingSessionId(null);
                setEditingName("");
              }}
              aria-label="Cancel rename"
              className="p-1 rounded-md text-zinc-400 hover:text-white [.light_&]:text-[#6C6A64] [.light_&]:hover:text-[#141413] cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => {
              onSelectSession(session.id);
              autoCloseMobile();
            }}
            className={`w-full flex items-center justify-between gap-2 py-2 pl-3 pr-8 rounded-xl text-[13.5px] transition-colors text-left cursor-pointer border ${
              isActive
                ? "bg-[#18181c] border-zinc-700/80 text-white font-medium [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#C3C2B7] [.light_&]:text-[#141413]"
                : "border-transparent text-zinc-400 hover:text-zinc-100 hover:bg-white/5 [.light_&]:text-[#3D3D3A] [.light_&]:hover:text-[#141413] [.light_&]:hover:bg-[#EFE9DE]/60"
            }`}
          >
            <div className="flex items-center gap-2 min-w-0">
              {isStarred && (
                <Star className="w-3.5 h-3.5 fill-current flex-shrink-0 text-zinc-200 [.light_&]:text-[#141413]" />
              )}
              <span className="truncate">{session.name || "New Chat"}</span>
            </div>
            {showHomeBadge && (
              <span className="flex-shrink-0 px-1.5 py-0.5 rounded text-[10px] font-mono border border-zinc-700/80 text-zinc-400 [.light_&]:border-[#C3C2B7] [.light_&]:text-[#6C6A64]">
                Home
              </span>
            )}
          </button>
        )}

        {!isRenaming && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setConfirmDeleteId(null);
              setActivePopupSessionId(isPopupOpen ? null : session.id);
            }}
            aria-label="Session options"
            className="absolute right-2 top-1/2 -translate-y-1/2 opacity-100 md:opacity-0 md:group-hover:opacity-100 flex items-center justify-center w-6 h-6 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-zinc-100 [.light_&]:text-[#6C6A64] [.light_&]:hover:text-[#141413] [.light_&]:hover:bg-[#DBDAD4] transition-all cursor-pointer z-10"
          >
            <MoreHorizontal className="w-3.5 h-3.5" />
          </button>
        )}

        {isPopupOpen && (
          <>
            <div
              className="fixed inset-0 z-40 cursor-default"
              onClick={(e) => {
                e.stopPropagation();
                setActivePopupSessionId(null);
                setConfirmDeleteId(null);
              }}
            />

            {isConfirming ? (
              <div className="absolute right-2 top-[38px] w-[195px] rounded-xl border border-zinc-700/70 bg-[#121215] p-3 z-50 flex flex-col gap-2.5 animate-fadeIn [.light_&]:bg-[#FAF9F5] [.light_&]:border-[#C3C2B7] [.light_&]:text-[#141413]">
                <p className="text-[12px] text-zinc-300 [.light_&]:text-[#3D3D3A] leading-snug">
                  Delete <span className="font-semibold text-white [.light_&]:text-[#141413]">&ldquo;{session.name}&rdquo;</span>?
                </p>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setConfirmDeleteId(null);
                      setActivePopupSessionId(null);
                    }}
                    className="flex-1 py-1.5 rounded-lg text-[11.5px] font-medium border border-zinc-700/60 text-zinc-300 hover:bg-zinc-800 [.light_&]:border-[#C3C2B7] [.light_&]:text-[#3D3D3A] [.light_&]:hover:bg-[#EFE9DE] cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setConfirmDeleteId(null);
                      setActivePopupSessionId(null);
                      onDeleteSession(session.id);
                    }}
                    className="flex-1 py-1.5 rounded-lg text-[11.5px] font-medium text-white bg-red-600 hover:bg-red-500 cursor-pointer"
                  >
                    Delete
                  </button>
                </div>
              </div>
            ) : (
              <div className="absolute right-2 top-[38px] w-[144px] rounded-xl border border-zinc-800 bg-[#121215] p-1 z-50 flex flex-col gap-0.5 animate-fadeIn [.light_&]:bg-[#FAF9F5] [.light_&]:border-[#C3C2B7]">
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onToggleStar(session.id, !isStarred);
                    setActivePopupSessionId(null);
                  }}
                  className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[12.5px] text-zinc-300 hover:text-white hover:bg-zinc-800/80 [.light_&]:text-[#3D3D3A] [.light_&]:hover:text-[#141413] [.light_&]:hover:bg-[#EFE9DE] text-left cursor-pointer"
                >
                  <Star className={`w-3.5 h-3.5 ${isStarred ? "fill-current" : ""}`} />
                  <span>{isStarred ? "Remove Star" : "Star"}</span>
                </button>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setActivePopupSessionId(null);
                    setEditingSessionId(session.id);
                    setEditingName(session.name || "");
                  }}
                  className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[12.5px] text-zinc-300 hover:text-white hover:bg-zinc-800/80 [.light_&]:text-[#3D3D3A] [.light_&]:hover:text-[#141413] [.light_&]:hover:bg-[#EFE9DE] text-left cursor-pointer"
                >
                  <Edit3 className="w-3.5 h-3.5" />
                  <span>Rename</span>
                </button>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setConfirmDeleteId(session.id);
                  }}
                  className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[12.5px] text-red-400 hover:text-red-300 hover:bg-red-950/25 [.light_&]:text-red-700 [.light_&]:hover:bg-red-500/10 text-left cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Delete</span>
                </button>
              </div>
            )}
          </>
        )}
      </div>
    );
  };

  return (
    <>
      {/* Mobile outside-click scrim: auto-closes drawer just like left navigation sidebar */}
      <div
        onClick={onClose}
        className="fixed inset-0 bg-black/55 backdrop-blur-[1px] z-40 md:hidden animate-fadeIn"
      />

      <aside
        aria-label={`${botHandle} Sessions`}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        className="fixed inset-y-0 right-0 z-50 w-[285px] max-w-[82vw] md:static md:inset-auto md:z-auto md:w-[295px] lg:w-[315px] h-full md:rounded-2xl border-l md:border border-zinc-800/85 bg-[#0e0e11] text-zinc-200 [.light_&]:bg-[#FAF9F5] [.light_&]:border-[#C3C2B7] [.light_&]:text-[#141413] flex flex-col overflow-hidden flex-shrink-0 select-none animate-fadeIn"
      >
        {/* Header */}
        <div className="h-14 px-4 flex items-center justify-between border-b border-zinc-800/80 [.light_&]:border-[#E2DFD7] flex-shrink-0">
          <div className="flex items-center gap-2 text-[14px] font-medium">
            <History className="w-4 h-4 text-zinc-400 [.light_&]:text-[#3D3D3A]" />
            <span>{botHandle} Sessions</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close sessions panel"
            className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-white/5 [.light_&]:text-[#6C6A64] [.light_&]:hover:text-[#141413] [.light_&]:hover:bg-black/5 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* + New Chat & Search + Sort */}
        <div className="p-3 pb-2.5 space-y-2.5 border-b border-zinc-800/70 [.light_&]:border-[#E2DFD7] flex-shrink-0">
          <button
            type="button"
            onClick={() => {
              onCreateNewChat();
              autoCloseMobile();
            }}
            className="w-full flex items-center justify-center gap-2 h-9 rounded-xl text-[13px] font-medium bg-zinc-100 text-zinc-950 hover:bg-white [.light_&]:bg-[#141413] [.light_&]:text-[#FAF9F5] [.light_&]:hover:bg-[#252523] transition-colors cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>New chat with {botHandle}</span>
          </button>

          <div className="flex items-center gap-1.5 relative">
            <div className="relative flex-1 flex items-center">
              <Search className="w-3.5 h-3.5 absolute left-2.5 text-zinc-500 [.light_&]:text-[#6C6A64] pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search sessions..."
                className="w-full h-8.5 pl-8 pr-7 rounded-lg text-[12.5px] border border-zinc-800 bg-[#14141c] text-zinc-100 placeholder:text-zinc-500 focus:outline-none [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#C3C2B7] [.light_&]:text-[#141413] [.light_&]:placeholder:text-[#6C6A64]"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  aria-label="Clear search"
                  className="absolute right-2 text-zinc-500 hover:text-zinc-200 [.light_&]:text-[#6C6A64] [.light_&]:hover:text-[#141413] cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={() => setShowSortMenu((p) => !p)}
              title="Sort sessions"
              aria-label="Sort sessions"
              className="w-8.5 h-8.5 flex items-center justify-center rounded-lg border border-zinc-800 bg-[#14141c] text-zinc-400 hover:text-white [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#C3C2B7] [.light_&]:text-[#3D3D3A] [.light_&]:hover:text-[#141413] cursor-pointer flex-shrink-0"
            >
              <SlidersHorizontal className="w-3.5 h-3.5" />
            </button>

            {showSortMenu && (
              <div className="absolute right-0 top-10 w-36 rounded-xl border border-zinc-800 bg-[#121215] p-1 z-50 [.light_&]:bg-[#FAF9F5] [.light_&]:border-[#C3C2B7]">
                <button
                  type="button"
                  onClick={() => {
                    setSortOrder("recent");
                    setShowSortMenu(false);
                  }}
                  className={`w-full text-left px-2.5 py-1.5 rounded-lg text-[12px] cursor-pointer ${
                    sortOrder === "recent"
                      ? "bg-white/10 text-white [.light_&]:bg-[#EFE9DE] [.light_&]:text-[#141413] font-medium"
                      : "text-zinc-400 hover:text-white [.light_&]:text-[#6C6A64] [.light_&]:hover:text-[#141413]"
                  }`}
                >
                  Most Recent
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSortOrder("alphabetical");
                    setShowSortMenu(false);
                  }}
                  className={`w-full text-left px-2.5 py-1.5 rounded-lg text-[12px] cursor-pointer ${
                    sortOrder === "alphabetical"
                      ? "bg-white/10 text-white [.light_&]:bg-[#EFE9DE] [.light_&]:text-[#141413] font-medium"
                      : "text-zinc-400 hover:text-white [.light_&]:text-[#6C6A64] [.light_&]:hover:text-[#141413]"
                  }`}
                >
                  Alphabetical (A–Z)
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Scrollable Session Lists */}
        <div className="flex-1 overflow-y-auto px-3 py-3 space-y-5 custom-sidebar-scrollbar">
          {filteredSessions.length === 0 ? (
            <div className="py-10 px-3 text-center">
              <p className="text-[12.5px] text-zinc-500 [.light_&]:text-[#6C6A64]">
                No sessions yet. Start chatting with {botHandle} to create one.
              </p>
            </div>
          ) : (
            <>
              {starredSessions.length > 0 && (
                <div className="space-y-1.5">
                  <div className="px-2 text-[11px] font-semibold tracking-wider uppercase text-zinc-500 [.light_&]:text-[#6C6A64]">
                    Starred
                  </div>
                  <div className="space-y-0.5">
                    {starredSessions.map((s) => renderSessionRow(s, !s.bot_id))}
                  </div>
                </div>
              )}

              {directSessions.length > 0 && (
                <div className="space-y-1.5">
                  <div className="px-2 text-[11px] font-semibold tracking-wider uppercase text-zinc-500 [.light_&]:text-[#6C6A64]">
                    {botHandle} Chats
                  </div>
                  <div className="space-y-0.5">
                    {directSessions.map((s) => renderSessionRow(s, false))}
                  </div>
                </div>
              )}

              {sharedHomeSessions.length > 0 && (
                <div className="space-y-1.5">
                  <div className="px-2 text-[11px] font-semibold tracking-wider uppercase text-zinc-500 [.light_&]:text-[#6C6A64]">
                    Home Chat Mentions
                  </div>
                  <div className="space-y-0.5">
                    {sharedHomeSessions.map((s) => renderSessionRow(s, true))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </aside>
    </>
  );
}
