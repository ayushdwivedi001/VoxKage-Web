"use client";

import React, { useEffect, useState, useRef } from "react";
import { Plus, Layers, Search, X, ArrowLeft, Trash2, Edit3, Check, PanelLeft, RefreshCw } from "lucide-react";
import MemoryNeuronCanvas, { formatMemoryTitle } from "@/components/MemoryNeuronCanvas";
import {
  UserMemoryItem,
  fetchUserMemories,
  createUserMemory,
  updateUserMemory,
  deleteUserMemory,
} from "@/lib/api";

interface MemoryWorkspaceProps {
  memories: UserMemoryItem[];
  setMemories: React.Dispatch<React.SetStateAction<UserMemoryItem[]>>;
  onToggleSidebar?: () => void;
}

const DEFAULT_CATEGORIES = ["general", "identity", "prefers", "habit", "goals", "notes"];

export default function MemoryWorkspace({
  memories,
  setMemories,
  onToggleSidebar,
}: MemoryWorkspaceProps) {
  const [isLightMode, setIsLightMode] = useState(false);
  const [isMobileView, setIsMobileView] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [panelOpen, setPanelOpen] = useState(false);
  const [panelMode, setPanelMode] = useState<"list" | "create" | "edit">("list");
  const [selectedMemory, setSelectedMemory] = useState<UserMemoryItem | null>(null);
  const [highlightedMemoryId, setHighlightedMemoryId] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [selectedCategoryFilter, setSelectedCategoryFilter] = useState<string>("all");

  // Form states
  const [formTitle, setFormTitle] = useState("");
  const [formCategory, setFormCategory] = useState("general");
  const [formContent, setFormContent] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const titleInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const checkTheme = () => {
      setIsLightMode(document.documentElement.classList.contains("light"));
    };
    checkTheme();
    const observer = new MutationObserver(checkTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const mq = window.matchMedia("(max-width: 767px)");
    const syncMobile = () => setIsMobileView(mq.matches);
    syncMobile();
    mq.addEventListener("change", syncMobile);
    return () => mq.removeEventListener("change", syncMobile);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchUserMemories()
      .then((items) => {
        if (!cancelled) {
          setMemories(items);
          setLoadError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          console.error("Failed to fetch memories:", err);
          setLoadError(err instanceof Error ? err.message : "Failed to load memories.");
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [setMemories]);

  const openCreatePanel = () => {
    setSelectedMemory(null);
    setFormTitle("");
    setFormCategory("general");
    setFormContent("");
    setFormError(null);
    setConfirmDeleteId(null);
    setPanelMode("create");
    setPanelOpen(true);
    setTimeout(() => titleInputRef.current?.focus(), 60);
  };

  const openListPanel = () => {
    setFormError(null);
    setConfirmDeleteId(null);
    setPanelMode("list");
    setPanelOpen(true);
  };

  const openEditPanel = (mem: UserMemoryItem) => {
    setSelectedMemory(mem);
    setFormTitle(mem.key || "");
    setFormCategory((mem.category || "general").toLowerCase());
    setFormContent(mem.value || "");
    setFormError(null);
    setConfirmDeleteId(null);
    setPanelMode("edit");
    setPanelOpen(true);
  };

  const handleSaveForm = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTitle = formTitle.trim();
    const cleanContent = formContent.trim();
    const cleanCategory = (formCategory || "general").trim().toLowerCase() || "general";

    if (!cleanTitle || !cleanContent) {
      setFormError("Please enter both a memory title and description.");
      return;
    }

    setIsSaving(true);
    setFormError(null);
    try {
      if (panelMode === "create") {
        const created = await createUserMemory({
          category: cleanCategory,
          title: cleanTitle,
          content: cleanContent,
        });
        setMemories((prev) => {
          const filtered = prev.filter(
            (m) =>
              !(
                m.id === created.id ||
                (m.category.toLowerCase() === created.category.toLowerCase() &&
                  m.key.toLowerCase() === created.key.toLowerCase())
              )
          );
          return [created, ...filtered];
        });
        setSelectedMemory(created);
        setHighlightedMemoryId(created.id);
        setPanelMode("list");
      } else if (panelMode === "edit" && selectedMemory) {
        const updated = await updateUserMemory(selectedMemory.id, {
          category: cleanCategory,
          title: cleanTitle,
          content: cleanContent,
        });
        setMemories((prev) => prev.map((m) => (m.id === updated.id ? updated : m)));
        setSelectedMemory(updated);
        setHighlightedMemoryId(updated.id);
        setPanelMode("list");
      }
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : "Failed to save memory.");
    } finally {
      setIsSaving(false);
    }
  };

  const handleDeleteMemory = async (memId: string) => {
    setIsSaving(true);
    setFormError(null);
    try {
      await deleteUserMemory(memId);
      setMemories((prev) => prev.filter((m) => m.id !== memId));
      if (selectedMemory?.id === memId) {
        setSelectedMemory(null);
      }
      if (highlightedMemoryId === memId) {
        setHighlightedMemoryId(null);
      }
      setConfirmDeleteId(null);
      if (panelMode === "edit") {
        setPanelMode("list");
      }
    } catch (err: unknown) {
      setFormError(err instanceof Error ? err.message : "Failed to delete memory.");
    } finally {
      setIsSaving(false);
    }
  };

  const availableCategories = Array.from(
    new Set([
      ...DEFAULT_CATEGORIES,
      ...memories.map((m) => (m.category || "general").toLowerCase()),
    ])
  );

  const filterCategories = [
    "all",
    ...Array.from(new Set(memories.map((m) => (m.category || "general").toLowerCase()))).sort(),
  ];

  const filteredMemories = memories.filter((m) => {
    const matchesCat =
      selectedCategoryFilter === "all" ||
      (m.category || "general").toLowerCase() === selectedCategoryFilter;
    if (!matchesCat) return false;
    const q = searchQuery.trim().toLowerCase();
    if (!q) return true;
    return (
      (m.key || "").toLowerCase().includes(q) ||
      formatMemoryTitle(m.key).toLowerCase().includes(q) ||
      (m.value || "").toLowerCase().includes(q) ||
      (m.category || "").toLowerCase().includes(q)
    );
  });

  return (
    <div
      className={`relative flex w-full h-full overflow-hidden ${
        isLightMode ? "bg-[#DBDAD4] text-[#141413]" : "bg-[#05050a] text-zinc-100"
      }`}
    >
      {/* === LEFT / MAIN INTERACTIVE NEURON BRAIN CANVAS (Desktop / Laptop only) === */}
      {!isMobileView && (
        <div className="relative flex-grow h-full min-w-0 overflow-hidden">
          {/* Top-left editorial header */}
          <div className="pointer-events-none absolute top-0 left-0 right-0 z-20 flex items-center justify-between px-4 md:px-7 h-16">
            <div className="flex items-center gap-3 pointer-events-auto">
              {onToggleSidebar && (
                <button
                  type="button"
                  onClick={onToggleSidebar}
                  className={`flex md:hidden items-center justify-center w-9 h-9 rounded-xl active:scale-95 cursor-pointer transition-all duration-200 ${
                    isLightMode
                      ? "bg-[#3d3d3a] border border-[#252523] text-[#e6dfd8]"
                      : "bg-white/5 border border-white/10 text-zinc-300 hover:text-white"
                  }`}
                  aria-label="Open sidebar"
                >
                  <PanelLeft className="w-4 h-4" />
                </button>
              )}
              <div className="flex items-baseline gap-3">
                <h1
                  className={`text-[24px] font-normal tracking-tight ${
                    isLightMode ? "text-[#141413]" : "text-zinc-100"
                  }`}
                  style={{ fontFamily: "Copernicus, Tiempos, Georgia, serif" }}
                >
                  Memory
                </h1>
                <span
                  className={`text-[12.5px] font-sans ${
                    isLightMode ? "text-[#6c6a64]" : "text-zinc-400"
                  }`}
                >
                  {memories.length} {memories.length === 1 ? "neuron" : "neurons"}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-2 pointer-events-auto">
              {isLoading && (
                <span
                  className={`text-[12px] flex items-center gap-1.5 ${
                    isLightMode ? "text-[#6c6a64]" : "text-zinc-400"
                  }`}
                >
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  Syncing
                </span>
              )}
            </div>
          </div>

          {loadError && (
            <div className="absolute top-16 left-1/2 -translate-x-1/2 z-20 px-4 py-2 rounded-xl border border-red-500/30 bg-red-950/80 text-red-200 text-[12.5px]">
              {loadError}
            </div>
          )}

          <MemoryNeuronCanvas
            memories={memories}
            isLightMode={isLightMode}
            selectedMemoryId={selectedMemory?.id || null}
            highlightedMemoryId={highlightedMemoryId}
            onSelectMemory={(mem) => {
              setHighlightedMemoryId(mem.id);
              openEditPanel(mem);
            }}
            onHoverMemory={(mem) => setHighlightedMemoryId(mem?.id || null)}
          />

          {/* Bottom-right compact dark floating action box (when right panel is collapsed) */}
          {!panelOpen && (
            <div className="absolute bottom-5 right-5 z-20 flex items-center gap-1.5 rounded-2xl bg-[#141418] border border-zinc-800/80 p-1.5 shadow-none">
              <button
                type="button"
                onClick={openCreatePanel}
                className="flex items-center gap-2 px-3.5 py-2 rounded-xl text-[13px] font-medium text-zinc-200 hover:text-white hover:bg-zinc-800/75 transition-colors cursor-pointer"
              >
                <Plus className="w-4 h-4 text-zinc-300" />
                <span>Add Memory</span>
              </button>
              <div className="w-[1px] h-5 bg-zinc-800" />
              <button
                type="button"
                onClick={openListPanel}
                className="flex items-center gap-2 px-3.5 py-2 rounded-xl text-[13px] font-medium text-zinc-200 hover:text-white hover:bg-zinc-800/75 transition-colors cursor-pointer"
              >
                <Layers className="w-4 h-4 text-zinc-300" />
                <span>Show All Memories</span>
                <span className="ml-0.5 px-1.5 py-0.5 rounded-md bg-zinc-800 text-zinc-300 text-[11px] font-mono">
                  {memories.length}
                </span>
              </button>
            </div>
          )}
        </div>
      )}

      {/* === EXPANDED MEMORY INSPECTOR / EDITOR PANEL (Split on Desktop, Fullscreen All Memories on Mobile) === */}
      {(panelOpen || isMobileView) && (
        <aside
          className={`${
            isMobileView
              ? "relative w-full h-full flex-grow"
              : "fixed inset-0 z-40 md:relative md:inset-auto md:z-20 w-full md:w-[400px] lg:w-[430px] h-full flex-shrink-0 border-l"
          } flex flex-col transition-all duration-200 ${
            isLightMode
              ? "bg-[#FAF9F5] border-[#C3C2B7] text-[#141413]"
              : "bg-[#0d0d11] border-zinc-800/80 text-zinc-100"
          }`}
        >
          {/* Panel Header */}
          <div
            className={`flex items-center justify-between px-4 md:px-5 h-16 border-b flex-shrink-0 ${
              isLightMode
                ? "bg-[#EFE9DE] border-[#C3C2B7]"
                : "bg-[#111116] border-zinc-800/80"
            }`}
          >
            <div className="flex items-center gap-2.5 min-w-0">
              {panelMode !== "list" ? (
                <button
                  type="button"
                  onClick={() => {
                    setFormError(null);
                    setConfirmDeleteId(null);
                    setPanelMode("list");
                  }}
                  className={`flex items-center justify-center w-8 h-8 rounded-lg transition-colors cursor-pointer ${
                    isLightMode
                      ? "bg-[#e6dfd8] hover:bg-[#d9d2c9] text-[#141413]"
                      : "bg-zinc-800/60 hover:bg-zinc-800 text-zinc-300"
                  }`}
                  aria-label="Back to all memories"
                >
                  <ArrowLeft className="w-4 h-4" />
                </button>
              ) : (
                isMobileView && onToggleSidebar && (
                  <button
                    type="button"
                    onClick={onToggleSidebar}
                    className={`flex items-center justify-center w-9 h-9 rounded-xl active:scale-95 cursor-pointer transition-all duration-200 ${
                      isLightMode
                        ? "bg-[#3d3d3a] border border-[#252523] text-[#e6dfd8]"
                        : "bg-white/5 border border-white/10 text-zinc-300 hover:text-white"
                    }`}
                    aria-label="Open sidebar"
                  >
                    <PanelLeft className="w-4 h-4" />
                  </button>
                )
              )}
              <h2 className="text-[15px] font-medium font-sans truncate">
                {panelMode === "create"
                  ? "Add Memory"
                  : panelMode === "edit"
                  ? "Edit Memory"
                  : "All Memories"}
              </h2>
              {isMobileView && isLoading && (
                <RefreshCw
                  className={`w-3.5 h-3.5 animate-spin flex-shrink-0 ${
                    isLightMode ? "text-[#6c6a64]" : "text-zinc-400"
                  }`}
                />
              )}
            </div>

            <div className="flex items-center gap-2">
              {panelMode === "list" && (
                <button
                  type="button"
                  onClick={openCreatePanel}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-[#141418] hover:bg-[#252523] text-zinc-100 text-[12.5px] font-medium transition-colors cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add</span>
                </button>
              )}
              {!isMobileView && (
                <button
                  type="button"
                  onClick={() => {
                    setPanelOpen(false);
                    setSelectedMemory(null);
                    setHighlightedMemoryId(null);
                  }}
                  className={`flex items-center justify-center w-8 h-8 rounded-lg transition-colors cursor-pointer ${
                    isLightMode
                      ? "bg-[#e6dfd8] hover:bg-[#d9d2c9] text-[#141413]"
                      : "bg-zinc-800/50 hover:bg-zinc-800 text-zinc-300"
                  }`}
                  aria-label="Close memory panel"
                >
                  <X className="w-4 h-4" />
                </button>
              )}
            </div>
          </div>

          {isMobileView && loadError && (
            <div className="mx-4 mt-3 px-3.5 py-2 rounded-xl border border-red-500/30 bg-red-950/80 text-red-200 text-[12.5px]">
              {loadError}
            </div>
          )}

          {/* Panel Body */}
          {panelMode === "list" ? (
            <div className="flex flex-col flex-grow min-h-0">
              {/* Search & Category Pills */}
              <div
                className={`p-4 border-b space-y-3 flex-shrink-0 ${
                  isLightMode ? "border-[#e6dfd8]" : "border-zinc-800/60"
                }`}
              >
                <div
                  className={`flex items-center gap-2 px-3 py-2 rounded-xl border ${
                    isLightMode
                      ? "bg-[#EFE9DE] border-[#C3C2B7] text-[#141413]"
                      : "bg-[#141418] border-zinc-800 text-zinc-200"
                  }`}
                >
                  <Search
                    className={`w-4 h-4 flex-shrink-0 ${
                      isLightMode ? "text-[#6c6a64]" : "text-zinc-500"
                    }`}
                  />
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search title or memory details..."
                    className="w-full bg-transparent text-[13px] focus:outline-none placeholder:opacity-60"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      onClick={() => setSearchQuery("")}
                      className="text-zinc-500 hover:text-zinc-300 cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 custom-scrollbar">
                  {filterCategories.map((cat) => {
                    const active = selectedCategoryFilter === cat;
                    return (
                      <button
                        key={cat}
                        type="button"
                        onClick={() => setSelectedCategoryFilter(cat)}
                        className={`px-2.5 py-1 rounded-lg text-[11.5px] font-medium capitalize whitespace-nowrap border transition-colors cursor-pointer ${
                          active
                            ? isLightMode
                              ? "bg-[#141413] text-[#faf9f5] border-[#141413]"
                              : "bg-zinc-200 text-zinc-900 border-zinc-200"
                            : isLightMode
                            ? "bg-[#EFE9DE] text-[#3d3d3a] border-[#C3C2B7] hover:bg-[#e6dfd8]"
                            : "bg-[#141418] text-zinc-400 border-zinc-800 hover:text-zinc-200"
                        }`}
                      >
                        {cat}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Scrollable Memory Cards */}
              <div className="flex-grow overflow-y-auto p-4 space-y-2.5 custom-scrollbar">
                {filteredMemories.length === 0 ? (
                  <div className="py-12 text-center">
                    <p
                      className={`text-[13.5px] mb-3 ${
                        isLightMode ? "text-[#6c6a64]" : "text-zinc-400"
                      }`}
                    >
                      {memories.length === 0
                        ? "No memories stored yet."
                        : "No memories match this filter."}
                    </p>
                    {memories.length === 0 && (
                      <button
                        type="button"
                        onClick={openCreatePanel}
                        className="px-4 py-2 rounded-xl bg-[#141418] text-white text-[13px] font-medium cursor-pointer"
                      >
                        Add your first memory
                      </button>
                    )}
                  </div>
                ) : (
                  filteredMemories.map((mem) => {
                    const isFocused =
                      selectedMemory?.id === mem.id || highlightedMemoryId === mem.id;
                    return (
                      <div
                        key={mem.id}
                        onMouseEnter={() => setHighlightedMemoryId(mem.id)}
                        onMouseLeave={() => setHighlightedMemoryId(null)}
                        onClick={() => openEditPanel(mem)}
                        className={`group rounded-xl border p-3.5 transition-colors cursor-pointer ${
                          isLightMode
                            ? isFocused
                              ? "bg-[#EFE9DE] border-[#141413]"
                              : "bg-[#EFE9DE]/70 border-[#C3C2B7] hover:border-[#3d3d3a]"
                            : isFocused
                            ? "bg-[#18181f] border-zinc-500"
                            : "bg-[#141418] border-zinc-800/80 hover:border-zinc-700"
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2 mb-1.5">
                          <div className="min-w-0">
                            <h3
                              className={`text-[13.5px] font-semibold truncate ${
                                isLightMode ? "text-[#141413]" : "text-zinc-100"
                              }`}
                            >
                              {formatMemoryTitle(mem.key)}
                            </h3>
                            <span
                              className={`inline-block mt-0.5 text-[10.5px] uppercase tracking-wider px-1.5 py-0.5 rounded border ${
                                isLightMode
                                  ? "border-[#C3C2B7] bg-[#FAF9F5] text-[#525250]"
                                  : "border-zinc-800 bg-zinc-900 text-zinc-400"
                              }`}
                            >
                              {mem.category}
                            </span>
                          </div>

                          <div
                            className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-opacity flex-shrink-0"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <button
                              type="button"
                              onClick={() => openEditPanel(mem)}
                              className={`p-1.5 rounded-lg transition-colors cursor-pointer ${
                                isLightMode
                                  ? "hover:bg-[#e6dfd8] text-[#3d3d3a]"
                                  : "hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200"
                              }`}
                              title="Edit memory"
                            >
                              <Edit3 className="w-3.5 h-3.5" />
                            </button>
                            {confirmDeleteId === mem.id ? (
                              <button
                                type="button"
                                disabled={isSaving}
                                onClick={() => handleDeleteMemory(mem.id)}
                                className="px-2 py-1 rounded-lg bg-red-600 hover:bg-red-500 text-white text-[11px] font-medium cursor-pointer"
                              >
                                Confirm
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(mem.id)}
                                className={`p-1.5 rounded-lg transition-colors cursor-pointer ${
                                  isLightMode
                                    ? "hover:bg-red-100 text-[#6c6a64] hover:text-red-700"
                                    : "hover:bg-red-950/50 text-zinc-400 hover:text-red-400"
                                }`}
                                title="Delete memory"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </div>

                        <p
                          className={`text-[12.5px] leading-relaxed line-clamp-3 break-words ${
                            isLightMode ? "text-[#3d3d3a]" : "text-zinc-300"
                          }`}
                        >
                          {mem.value}
                        </p>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          ) : (
            /* Create / Edit Form View */
            <form onSubmit={handleSaveForm} className="flex flex-col flex-grow p-5 gap-4 overflow-y-auto">
              <div>
                <label
                  className={`block text-[12px] font-medium mb-1.5 ${
                    isLightMode ? "text-[#3d3d3a]" : "text-zinc-300"
                  }`}
                >
                  Memory Title
                </label>
                <input
                  ref={titleInputRef}
                  type="text"
                  value={formTitle}
                  onChange={(e) => setFormTitle(e.target.value)}
                  placeholder="e.g. Coding Stack, Learning Goal, Dietary Preference"
                  className={`w-full rounded-xl border px-3.5 py-2.5 text-[13.5px] focus:outline-none ${
                    isLightMode
                      ? "bg-[#EFE9DE] border-[#C3C2B7] focus:border-[#141413] text-[#141413]"
                      : "bg-[#141418] border-zinc-800 focus:border-zinc-500 text-zinc-100"
                  }`}
                />
              </div>

              <div>
                <label
                  className={`block text-[12px] font-medium mb-1.5 ${
                    isLightMode ? "text-[#3d3d3a]" : "text-zinc-300"
                  }`}
                >
                  Category
                </label>
                <div className="flex flex-wrap gap-1.5 mb-2">
                  {availableCategories.map((cat) => {
                    const selected = formCategory.toLowerCase() === cat;
                    return (
                      <button
                        key={cat}
                        type="button"
                        onClick={() => setFormCategory(cat)}
                        className={`px-2.5 py-1 rounded-lg text-[11.5px] font-medium capitalize border transition-colors cursor-pointer ${
                          selected
                            ? isLightMode
                              ? "bg-[#141413] text-[#faf9f5] border-[#141413]"
                              : "bg-zinc-200 text-zinc-900 border-zinc-200"
                            : isLightMode
                            ? "bg-[#EFE9DE] text-[#3d3d3a] border-[#C3C2B7] hover:bg-[#e6dfd8]"
                            : "bg-[#141418] text-zinc-400 border-zinc-800 hover:text-zinc-200"
                        }`}
                      >
                        {cat}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex-grow flex flex-col">
                <label
                  className={`block text-[12px] font-medium mb-1.5 ${
                    isLightMode ? "text-[#3d3d3a]" : "text-zinc-300"
                  }`}
                >
                  Description
                </label>
                <textarea
                  value={formContent}
                  onChange={(e) => setFormContent(e.target.value)}
                  rows={6}
                  placeholder="Write what VoxKage should always remember about this..."
                  className={`w-full flex-grow min-h-[140px] rounded-xl border p-3.5 text-[13.5px] leading-relaxed resize-y focus:outline-none ${
                    isLightMode
                      ? "bg-[#EFE9DE] border-[#C3C2B7] focus:border-[#141413] text-[#141413]"
                      : "bg-[#141418] border-zinc-800 focus:border-zinc-500 text-zinc-100"
                  }`}
                />
              </div>

              {formError && (
                <p className="text-[12.5px] text-red-500 font-medium">{formError}</p>
              )}

              <div className={`flex items-center justify-between gap-2 pt-2 border-t ${isLightMode ? "border-[#e6dfd8]" : "border-zinc-800"}`}>
                {panelMode === "edit" && selectedMemory ? (
                  confirmDeleteId === selectedMemory.id ? (
                    <button
                      type="button"
                      disabled={isSaving}
                      onClick={() => handleDeleteMemory(selectedMemory.id)}
                      className="px-3.5 py-2 rounded-xl bg-red-600 hover:bg-red-500 text-white text-[13px] font-medium cursor-pointer"
                    >
                      Confirm Delete
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={isSaving}
                      onClick={() => setConfirmDeleteId(selectedMemory.id)}
                      className={`flex items-center gap-1.5 px-3 py-2 rounded-xl border text-[13px] font-medium transition-colors cursor-pointer ${
                        isLightMode
                          ? "border-[#C3C2B7] text-[#3d3d3a] hover:border-red-500 hover:text-red-700"
                          : "border-zinc-800 text-zinc-400 hover:border-red-500/50 hover:text-red-400"
                      }`}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Delete</span>
                    </button>
                  )
                ) : (
                  <div />
                )}

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={isSaving}
                    onClick={() => {
                      setFormError(null);
                      setConfirmDeleteId(null);
                      setPanelMode("list");
                    }}
                    className={`px-4 py-2 rounded-xl border text-[13px] font-medium transition-colors cursor-pointer ${
                      isLightMode
                        ? "border-[#C3C2B7] bg-[#EFE9DE] hover:bg-[#e6dfd8] text-[#141413]"
                        : "border-zinc-800 bg-[#141418] hover:bg-zinc-800 text-zinc-300"
                    }`}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isSaving}
                    className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-[#141418] hover:bg-[#252523] text-white text-[13px] font-medium transition-colors cursor-pointer disabled:opacity-60"
                  >
                    <Check className="w-3.5 h-3.5" />
                    <span>{isSaving ? "Saving..." : "Save Memory"}</span>
                  </button>
                </div>
              </div>
            </form>
          )}
        </aside>
      )}
    </div>
  );
}
