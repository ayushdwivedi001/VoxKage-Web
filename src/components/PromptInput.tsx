"use client";

import React, { useState, useEffect, useRef, useMemo } from "react";
import { Plus, ChevronDown, ArrowUp, Square, X, CornerDownLeft, Zap, Compass } from "lucide-react";
import ModelSelectorDropdown from "./ModelSelectorDropdown";
import VariantSubPopup from "./VariantSubPopup";

import { getToken, BACKEND_URL } from "@/lib/api";
import { Attachment } from "./MessageAttachmentsRow";
import { Monitor, FileUp, Clock, Camera } from "lucide-react";
import PDFHoverCard from "./PDFHoverCard";
import PlanModeHeader from "./PlanModeHeader";
import TaskListWidget, { TaskItem } from "./TaskListWidget";
import { OutlinedVoxMascot } from "./OutlinedVoxMascot";
import { VoxBot, formatBotHandle, useVoxBotsRegistry } from "@/lib/botsRegistry";

interface ModelOption {
  name: string;
  desc: string;
  unavailable?: boolean;
  requiresUpgrade?: boolean;
  isFavourite?: boolean;
}

interface PromptInputProps {
  onSubmit?: (text: string) => void;
  selectedModel: string;
  setSelectedModel: (model: string) => void;
  selectedVariant: string;
  setSelectedVariant: (variant: string) => void;
  modelsList: ModelOption[];
  onOpenMoreModels: () => void;
  isStreaming?: boolean;
  onStop?: () => void;
  comments?: Array<{ id: string; fileName: string; line: number; text: string }>;
  onRemoveComment?: (id: string) => void;
  onClickComment?: (fileName: string, line: number) => void;
  contextPercent?: number;
  attachments?: Attachment[];
  uploadingStates?: Record<string, "uploading" | "failed">;
  onUpload?: (file: File) => Promise<void>;
  onRemoveAttachment?: (filename: string) => void;
  onPreviewImage?: (url: string, rect: DOMRect) => void;
  onPreviewDocument?: (file: Attachment) => void;
  editingFile?: string | null;
  onRemoveEditingFile?: () => void;
  isSession?: boolean;
  hideBoxStyling?: boolean;
  compact?: boolean;
  placeholder?: string;
  availableBots?: VoxBot[];
  buildMode?: "Work" | "Plan";
  setBuildMode?: (mode: "Work" | "Plan") => void;
  tasks?: TaskItem[];
}

type ActiveTrigger =
  | {
      type: "command";
      query: string;
      startOffset: number;
      endOffset: number;
      node: Text;
    }
  | {
      type: "mention";
      query: string;
      startOffset: number;
      endOffset: number;
      node: Text;
    };

type BrowserCaptureControllerCtor = new () => {
  setFocusBehavior?: (behavior: string) => void;
};

const SLASH_COMMANDS = ["/goal", "/drill", "/schedule"] as const;
const COMMAND_NAMES: Record<string, string> = {
  "/goal": "Goal",
  "/drill": "Drill",
  "/schedule": "Schedule",
};

export default function PromptInput({
  onSubmit,
  selectedModel,
  setSelectedModel,
  selectedVariant,
  setSelectedVariant,
  modelsList,
  onOpenMoreModels,
  isStreaming = false,
  onStop,
  comments = [],
  onRemoveComment,
  onClickComment,
  contextPercent = 0,
  attachments = [],
  uploadingStates = {},
  onUpload,
  onRemoveAttachment,
  onPreviewImage,
  onPreviewDocument,
  editingFile,
  onRemoveEditingFile,
  isSession = false,
  hideBoxStyling = false,
  compact = false,
  placeholder,
  availableBots,
  buildMode: buildModeProp = "Work",
  setBuildMode: setBuildModeProp,
  tasks = [],
}: PromptInputProps) {
  const { mentionableBots } = useVoxBotsRegistry();
  const resolvedBots = useMemo(
    () => (availableBots && availableBots.length > 0 ? availableBots : mentionableBots),
    [availableBots, mentionableBots]
  );

  const [value, setValue] = useState("");
  const [isFocused, setIsFocused] = useState(false);
  const [isLightMode, setIsLightMode] = useState(false);
  const [activeTrigger, setActiveTrigger] = useState<ActiveTrigger | null>(null);

  // Fallback local mode state if parent didn't pass state
  const [localBuildMode, setLocalBuildMode] = useState<"Work" | "Plan">(() => {
    if (typeof window !== "undefined") {
      const saved = localStorage.getItem("voxkage_build_mode");
      if (saved === "Plan" || saved === "Work") return saved;
    }
    return "Work";
  });
  const buildMode = setBuildModeProp ? buildModeProp : localBuildMode;
  const setBuildMode = setBuildModeProp || setLocalBuildMode;

  // Theme detection mutation observer
  useEffect(() => {
    const checkTheme = () => {
      const isL = document.documentElement.classList.contains("light");
      setIsLightMode(isL);
    };
    checkTheme();
    const observer = new MutationObserver(checkTheme);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);
  const editorRef = useRef<HTMLDivElement | null>(null);

  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);

  // Plus button attachment menu states
  const [plusPopupOpen, setPlusPopupOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const plusButtonRef = useRef<HTMLButtonElement | null>(null);
  const plusPopupRef = useRef<HTMLDivElement | null>(null);

  // Hover states for Variant sub-popup
  const [isHoveringVariantRow, setIsHoveringVariantRow] = useState(false);
  const [isHoveringVariantPopup, setIsHoveringVariantPopup] = useState(false);
  const showVariantPopup = modelDropdownOpen && (isHoveringVariantRow || isHoveringVariantPopup);

  const dropdownRef = useRef<HTMLDivElement | null>(null);

  // Work / Plan mode dropdown state
  const [buildDropdownOpen, setBuildDropdownOpen] = useState(false);
  const buildDropdownRef = useRef<HTMLDivElement | null>(null);

  // Context window HUD popup state
  const [contextHudOpen, setContextHudOpen] = useState(false);
  const contextHudRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const handleClickOutsideHud = (event: MouseEvent) => {
      if (contextHudRef.current && !contextHudRef.current.contains(event.target as Node)) {
        setContextHudOpen(false);
      }
    };
    if (contextHudOpen) {
      document.addEventListener("mousedown", handleClickOutsideHud);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutsideHud);
    };
  }, [contextHudOpen]);

  useEffect(() => {
    const handleClickOutsideBuild = (event: MouseEvent) => {
      if (buildDropdownRef.current && !buildDropdownRef.current.contains(event.target as Node)) {
        setBuildDropdownOpen(false);
      }
    };
    if (buildDropdownOpen) {
      document.addEventListener("mousedown", handleClickOutsideBuild);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutsideBuild);
    };
  }, [buildDropdownOpen]);

  // Click outside listener for plus button popup
  useEffect(() => {
    const handleClickOutsidePlus = (event: MouseEvent) => {
      if (
        plusPopupRef.current && 
        !plusPopupRef.current.contains(event.target as Node) &&
        plusButtonRef.current &&
        !plusButtonRef.current.contains(event.target as Node)
      ) {
        setPlusPopupOpen(false);
      }
    };
    if (plusPopupOpen) {
      document.addEventListener("mousedown", handleClickOutsidePlus);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutsidePlus);
    };
  }, [plusPopupOpen]);

  // Auto-focus prompt input when user clicks Edit in FileInspectorPanel
  useEffect(() => {
    if (editingFile) {
      const timer = setTimeout(() => {
        editorRef.current?.focus();
      }, 60);
      return () => clearTimeout(timer);
    }
  }, [editingFile]);

  const handleTakeScreenshot = async () => {
    try {
      setPlusPopupOpen(false);

      // Detect mobile/touch — use camera instead of screen capture
      const isMobile = typeof window !== "undefined" && ("ontouchstart" in window || navigator.maxTouchPoints > 0);

      if (isMobile) {
        // Mobile: open camera via <input type="file" capture>
        const input = document.createElement("input");
        input.type = "file";
        input.accept = "image/*";
        input.capture = "environment"; // rear camera by default
        input.onchange = () => {
          const file = input.files?.[0];
          if (file && onUpload) {
            onUpload(file);
          }
        };
        input.click();
        return;
      }

      // Desktop: screen capture flow
      const win = window as Window & { CaptureController?: BrowserCaptureControllerCtor };
      const gbl = globalThis as typeof globalThis & { CaptureController?: BrowserCaptureControllerCtor };
      const CaptureControllerClass = win.CaptureController || gbl.CaptureController;
      const controller = CaptureControllerClass ? new CaptureControllerClass() : null;

      const displayOptions: DisplayMediaStreamOptions & { controller?: unknown } = {
        video: { displaySurface: "browser" },
        audio: false,
        ...(controller ? { controller } : {}),
      };
      const stream = await navigator.mediaDevices.getDisplayMedia(displayOptions);

      if (controller && controller.setFocusBehavior) {
        try {
          controller.setFocusBehavior("no-focus-change");
        } catch (focusErr) {
          console.warn("Failed to set focus behavior:", focusErr);
        }
      }

      const video = document.createElement("video");
      video.autoplay = true;
      video.playsInline = true;
      video.srcObject = stream;

      video.onloadedmetadata = () => {
        const canvas = document.createElement("canvas");
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;

        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

          stream.getTracks().forEach((track) => track.stop());
          setTimeout(() => {
            window.focus();
            editorRef.current?.focus();
          }, 150);

          canvas.toBlob((blob) => {
            if (blob && onUpload) {
              const file = new File([blob], "screenshot.png", { type: "image/png" });
              onUpload(file);
            }
          }, "image/png");
        }
      };
    } catch (err) {
      console.error("Screen capture screenshot failed:", err);
    }
  };


  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0 && onUpload) {
      setPlusPopupOpen(false);
      for (let i = 0; i < e.target.files.length; i++) {
        onUpload(e.target.files[i]);
      }
    }
  };


  // --- / Commands & @ Mentions Popup States ---
  const [selectedIndex, setSelectedIndex] = useState(0);

  // Cleanly strip phantom <br> nodes left after Backspace/Delete so placeholder returns reliably
  const normalizeEditorValue = (el: HTMLElement): string => {
    const hasChip = Boolean(el.querySelector("[data-vox-chip]"));
    const strippedText = (el.textContent || "").replace(/[\r\n\u200B]/g, "");
    if (!hasChip && strippedText.length === 0) {
      if (el.innerHTML !== "") {
        el.innerHTML = "";
      }
      return "";
    }
    return (el.innerText || "").replace(/\u200B/g, "");
  };

  // Detect active /command or @mention trigger right at the current caret position (anywhere in text)
  const getCaretTrigger = (el: HTMLElement): ActiveTrigger | null => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return null;
    const range = sel.getRangeAt(0);
    if (!range.collapsed || !el.contains(range.startContainer)) return null;
    if (range.startContainer.nodeType !== Node.TEXT_NODE) return null;

    const textNode = range.startContainer as Text;
    const beforeCaret = (textNode.textContent || "").slice(0, range.startOffset);

    const mentionMatch = beforeCaret.match(/(?:^|[\s\u00A0])(@[^\s@/]*)$/);
    if (mentionMatch) {
      const token = mentionMatch[1];
      return {
        type: "mention",
        query: token,
        startOffset: range.startOffset - token.length,
        endOffset: range.startOffset,
        node: textNode,
      };
    }

    const commandMatch = beforeCaret.match(/(?:^|[\s\u00A0])(\/[^\s@/]*)$/);
    if (commandMatch) {
      const token = commandMatch[1];
      return {
        type: "command",
        query: token,
        startOffset: range.startOffset - token.length,
        endOffset: range.startOffset,
        node: textNode,
      };
    }

    return null;
  };

  const replaceTokenWithChip = (
    el: HTMLElement,
    textNode: Text,
    startOffset: number,
    endOffset: number,
    chipText: string,
    colorHex: string,
    chipKind: "command" | "mention",
    appendNbsp: boolean
  ) => {
    if (!el.contains(textNode)) return;
    const sel = window.getSelection();
    const range = document.createRange();
    range.setStart(textNode, startOffset);
    range.setEnd(textNode, endOffset);
    range.deleteContents();

    const span = document.createElement("span");
    span.contentEditable = "false";
    span.setAttribute("data-vox-chip", chipKind);
    span.setAttribute("style", `color: ${colorHex}; font-family: serif; font-weight: normal; user-select: none;`);
    span.className = "font-serif select-none";
    span.textContent = chipText;

    const frag = document.createDocumentFragment();
    frag.appendChild(span);

    let caretAnchor: Node = span;
    if (appendNbsp) {
      const spaceNode = document.createTextNode("\u00A0");
      frag.appendChild(spaceNode);
      caretAnchor = spaceNode;
    }

    range.insertNode(frag);

    if (sel) {
      const nextRange = document.createRange();
      if (caretAnchor.nodeType === Node.TEXT_NODE) {
        nextRange.setStart(caretAnchor, caretAnchor.textContent?.length || 1);
        nextRange.setEnd(caretAnchor, caretAnchor.textContent?.length || 1);
      } else {
        nextRange.setStartAfter(caretAnchor);
        nextRange.setEndAfter(caretAnchor);
      }
      sel.removeAllRanges();
      sel.addRange(nextRange);
    }
  };

  const syncTriggerAtCaret = (el: HTMLElement) => {
    const trigger = getCaretTrigger(el);
    setActiveTrigger((prev) => {
      if (
        prev?.type !== trigger?.type ||
        prev?.query !== trigger?.query ||
        prev?.startOffset !== trigger?.startOffset
      ) {
        setSelectedIndex(0);
      }
      return trigger;
    });
  };

  const filteredCommands = useMemo(() => {
    if (activeTrigger?.type !== "command") return [];
    const q = activeTrigger.query.toLowerCase();
    return SLASH_COMMANDS.filter((c) => c.toLowerCase().startsWith(q));
  }, [activeTrigger]);

  const filteredMentions = useMemo(() => {
    if (activeTrigger?.type !== "mention") return [];
    const q = activeTrigger.query.slice(1).toLowerCase();
    return resolvedBots.filter((bot) => {
      const handle = formatBotHandle(bot.name).toLowerCase();
      return handle.slice(1).includes(q) || bot.role.toLowerCase().includes(q);
    });
  }, [activeTrigger, resolvedBots]);

  const showCommandPopup = activeTrigger?.type === "command" && filteredCommands.length > 0;
  const showMentionPopup = activeTrigger?.type === "mention" && filteredMentions.length > 0;
  const showPopup = showCommandPopup || showMentionPopup;

  // Click outside listener for main dropdown
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setModelDropdownOpen(false);
      }
    };
    if (modelDropdownOpen) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [modelDropdownOpen]);

  const handleSelectModel = (modelName: string) => {
    setSelectedModel(modelName);
    setModelDropdownOpen(false);
    if (typeof window !== "undefined") {
      localStorage.setItem("voxkage_selected_model", modelName);
    }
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
          body: JSON.stringify({ selected_model: modelName })
        }).catch((err) => console.error("Failed to sync model choice:", err));
      }
    } catch (err) {
      console.warn("Model sync error:", err);
    }
  };

  const handleSelectVariant = (variantName: string) => {
    setSelectedVariant(variantName);
    setIsHoveringVariantRow(false);
    setIsHoveringVariantPopup(false);
    if (typeof window !== "undefined") {
      localStorage.setItem("voxkage_selected_variant", variantName);
    }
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
          body: JSON.stringify({ selected_variant: variantName })
        }).catch((err) => console.error("Failed to sync variant choice:", err));
      }
    } catch (err) {
      console.warn("Variant sync error:", err);
    }
  };

  const handleOpenMoreModels = () => {
    setModelDropdownOpen(false);
    onOpenMoreModels();
  };

  const handleMouseEnterVariant = () => setIsHoveringVariantRow(true);
  const handleMouseLeaveVariant = () => {
    setTimeout(() => {
      setIsHoveringVariantRow(false);
    }, 120);
  };

  const handleMouseEnterVariantPopup = () => setIsHoveringVariantPopup(true);
  const handleMouseLeaveVariantPopup = () => setIsHoveringVariantPopup(false);

  // Auto-resize height based on value without synchronous layout thrashing
  const resizeRafRef = useRef<number | null>(null);
  const adjustHeight = () => {
    if (resizeRafRef.current) {
      cancelAnimationFrame(resizeRafRef.current);
    }
    const maxHeight = compact ? 150 : 220;
    const minHeight = compact ? 22 : 28;
    resizeRafRef.current = requestAnimationFrame(() => {
      const editor = editorRef.current;
      if (editor) {
        editor.style.height = "auto";
        const scrollHeight = editor.scrollHeight;
        const newHeight = scrollHeight > maxHeight ? maxHeight : Math.max(minHeight, scrollHeight);
        
        editor.style.height = `${newHeight}px`;
        editor.style.overflowY = scrollHeight > maxHeight ? "auto" : "hidden";
      }
    });
  };

  // Adjust height on text change
  useEffect(() => {
    adjustHeight();
    return () => {
      if (resizeRafRef.current) cancelAnimationFrame(resizeRafRef.current);
    };
  }, [value]);

  // Adjust height on window resize to ensure responsiveness
  useEffect(() => {
    window.addEventListener("resize", adjustHeight);
    return () => {
      window.removeEventListener("resize", adjustHeight);
    };
  }, []);

  // Auto-focus on load
  useEffect(() => {
    const editor = editorRef.current;
    if (editor) {
      editor.focus();
    }
  }, []);

  const handleSubmit = () => {
    const el = editorRef.current;
    const rawText = el ? normalizeEditorValue(el) : value;
    if (rawText.trim().length > 0) {
      let finalValue = rawText.trim();
      // If it starts with Goal, Schedule, or Drill, prefix with slash for the backend
      finalValue = finalValue.replace(/^(Goal|Schedule|Drill)\b/i, (m, cmd) => `/${cmd.toLowerCase()}`);
      if (buildMode === "Plan" && !finalValue.startsWith("/plan") && !finalValue.startsWith("[PLAN MODE]")) {
        finalValue = `[PLAN MODE] ${finalValue}`;
      }
      if (onSubmit) {
        onSubmit(finalValue);
      }
      if (el) {
        el.innerHTML = "";
      }
      setActiveTrigger(null);
      setValue("");
    }
  };

  const handleInput = () => {
    const el = editorRef.current;
    if (!el) return;

    // Auto-highlight typed slash command or known @bot handle followed by space directly inside active text node
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0);
      if (range.collapsed && el.contains(range.startContainer) && range.startContainer.nodeType === Node.TEXT_NODE) {
        const textNode = range.startContainer as Text;
        const beforeCaret = (textNode.textContent || "").slice(0, range.startOffset);

        const cmdDone = beforeCaret.match(/(?:^|[\s\u00A0])(\/(?:goal|drill|schedule))([\s\u00A0])$/i);
        if (cmdDone) {
          const rawCmd = cmdDone[1].toLowerCase();
          const displayName = COMMAND_NAMES[rawCmd] || rawCmd.slice(1);
          const startIdx = range.startOffset - cmdDone[1].length - cmdDone[2].length;
          const endIdx = range.startOffset - cmdDone[2].length;
          replaceTokenWithChip(el, textNode, startIdx, endIdx, displayName, "#4A99EE", "command", false);
        } else {
          const mentionDone = beforeCaret.match(/(?:^|[\s\u00A0])(@[A-Za-z0-9_.-]+)([\s\u00A0])$/);
          if (mentionDone) {
            const matchedBot = resolvedBots.find(
              (b) => formatBotHandle(b.name).toLowerCase() === mentionDone[1].toLowerCase()
            );
            if (matchedBot) {
              const handle = formatBotHandle(matchedBot.name);
              const startIdx = range.startOffset - mentionDone[1].length - mentionDone[2].length;
              const endIdx = range.startOffset - mentionDone[2].length;
              replaceTokenWithChip(el, textNode, startIdx, endIdx, handle, "#3A91EE", "mention", false);
            }
          }
        }
      }
    }

    const cleaned = normalizeEditorValue(el);
    setValue(cleaned);
    syncTriggerAtCaret(el);
    adjustHeight();
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    const items = e.clipboardData.items;
    let fileFound = false;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file && onUpload) {
          fileFound = true;
          onUpload(file);
        }
      }
    }
    if (fileFound) {
      e.preventDefault();
      return;
    }

    // Insert plain text to prevent foreign HTML styles
    e.preventDefault();
    const text = e.clipboardData.getData("text/plain");
    document.execCommand("insertText", false, text);
    if (editorRef.current) {
      setValue(normalizeEditorValue(editorRef.current));
      syncTriggerAtCaret(editorRef.current);
    }
    adjustHeight();
  };

  const handleSelectCommand = (command: string) => {
    const el = editorRef.current;
    if (!el) return;

    const rawCmd = command.replace(/^\//, "").toLowerCase();
    const displayName = COMMAND_NAMES[`/${rawCmd}`] || (rawCmd.charAt(0).toUpperCase() + rawCmd.slice(1));

    const trigger = activeTrigger?.type === "command" ? activeTrigger : getCaretTrigger(el);
    if (trigger && el.contains(trigger.node)) {
      replaceTokenWithChip(el, trigger.node, trigger.startOffset, trigger.endOffset, displayName, "#4A99EE", "command", true);
    } else {
      el.focus();
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0) {
        const r = sel.getRangeAt(0);
        if (r.startContainer.nodeType === Node.TEXT_NODE) {
          const tn = r.startContainer as Text;
          const idx = (tn.textContent || "").lastIndexOf("/");
          if (idx !== -1) {
            replaceTokenWithChip(el, tn, idx, r.endOffset, displayName, "#4A99EE", "command", true);
          }
        }
      }
    }

    setValue(normalizeEditorValue(el));
    setActiveTrigger(null);
    adjustHeight();
  };

  const handleSelectMention = (bot: VoxBot) => {
    const el = editorRef.current;
    if (!el) return;

    const handle = formatBotHandle(bot.name);
    const trigger = activeTrigger?.type === "mention" ? activeTrigger : getCaretTrigger(el);
    if (trigger && el.contains(trigger.node)) {
      replaceTokenWithChip(el, trigger.node, trigger.startOffset, trigger.endOffset, handle, "#3A91EE", "mention", true);
    } else {
      el.focus();
      const sel = window.getSelection();
      if (sel && sel.rangeCount > 0) {
        const r = sel.getRangeAt(0);
        if (r.startContainer.nodeType === Node.TEXT_NODE) {
          const tn = r.startContainer as Text;
          const idx = (tn.textContent || "").lastIndexOf("@");
          if (idx !== -1) {
            replaceTokenWithChip(el, tn, idx, r.endOffset, handle, "#3A91EE", "mention", true);
          }
        }
      }
    }

    setValue(normalizeEditorValue(el));
    setActiveTrigger(null);
    adjustHeight();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (showPopup) {
      const listLen = showMentionPopup ? filteredMentions.length : filteredCommands.length;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIndex((prev) => (prev + 1) % listLen);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIndex((prev) => (prev - 1 + listLen) % listLen);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        if (showMentionPopup) {
          const bot = filteredMentions[selectedIndex] || filteredMentions[0];
          if (bot) handleSelectMention(bot);
        } else {
          const cmd = filteredCommands[selectedIndex] || filteredCommands[0];
          if (cmd) handleSelectCommand(cmd);
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setActiveTrigger(null);
        return;
      }
    }

    if (e.key === "Enter" && !e.shiftKey) {
      const isMobile = typeof window !== "undefined" && (window.innerWidth < 768 || "ontouchstart" in window || navigator.maxTouchPoints > 0);
      if (isMobile) {
        // On mobile devices, Enter key inserts a newline (\n); submission requires tapping Send button.
        return;
      }
      e.preventDefault();
      handleSubmit();
    }
  };

  const handleKeyUp = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const el = editorRef.current;
    if (!el) return;
    if (e.key === "Backspace" || e.key === "Delete") {
      const cleaned = normalizeEditorValue(el);
      if (cleaned !== value) {
        setValue(cleaned);
      }
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Escape") {
      syncTriggerAtCaret(el);
    }
  };

  const resolvedPlaceholder = placeholder || "Ask VoxKage, type / for commands, @ for agents";
  const showPlaceholder = value.replace(/[\r\n\u200B]/g, "").length === 0;
  const hasText = value.trim().length > 0;

  return (
    <PlanModeHeader isPlanMode={buildMode === "Plan"} isLightMode={isLightMode} compact={compact}>
      <TaskListWidget tasks={tasks} isLightMode={isLightMode} />
      <div className={`w-full flex flex-col relative transition-all duration-500 ease-out ${
        compact ? "px-4 py-3 pb-2.5" : "p-5 pb-4"
      } ${
        hideBoxStyling
          ? "bg-transparent border-t border-white/10"
          : `${compact ? "rounded-[22px]" : "rounded-[28px]"} fluid-glass-box-frosty`
      }`}>
      {/* / Commands Popup */}
      {showCommandPopup && (
        <div 
          className="absolute bottom-full left-0 right-0 mb-3 fluid-glass-popup rounded-2xl overflow-hidden z-50 animate-fadeIn"
          style={{
            width: "100%",
          }}
        >
          <div className="px-4 py-2 border-b border-white/10 flex justify-between items-center select-none bg-white/[0.03]">
            <span className="text-[11px] font-mono text-zinc-400 uppercase tracking-wider">Available Commands</span>
            <span className="text-[10px] text-zinc-500 font-sans">Use arrow keys & enter to select</span>
          </div>
          <div className="flex flex-col max-h-[220px] overflow-y-auto p-1.5 custom-scrollbar">
            {filteredCommands.map((cmd, idx) => {
              const isSelected = idx === selectedIndex;
              return (
                <div
                  key={cmd}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleSelectCommand(cmd)}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  className={`flex items-center justify-between px-3.5 py-2.5 rounded-xl text-[14.5px] cursor-pointer transition-all duration-150 ${
                    isSelected 
                      ? "bg-white/10 border border-white/20 text-white shadow-sm" 
                      : "border border-transparent text-zinc-300 hover:bg-white/5 hover:text-zinc-100"
                  }`}
                >
                  <span className="font-mono font-medium">{cmd}</span>
                  {isSelected && (
                    <CornerDownLeft className="w-3.5 h-3.5 text-blue-400 stroke-[2.5] animate-pulse" />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* @ Agent Mentions Popup */}
      {showMentionPopup && (
        <div
          className="absolute bottom-full left-0 right-0 mb-3 fluid-glass-popup rounded-2xl overflow-hidden z-50 animate-fadeIn"
          style={{
            width: "100%",
          }}
        >
          <div className="px-4 py-2 border-b border-white/10 flex justify-between items-center select-none bg-white/[0.03]">
            <span className="text-[11px] font-mono text-zinc-400 uppercase tracking-wider">Mention Agent</span>
            <span className="text-[10px] text-zinc-500 font-sans">Use arrow keys & enter to select</span>
          </div>
          <div className="flex flex-col max-h-[220px] overflow-y-auto p-1.5 custom-scrollbar">
            {filteredMentions.map((bot, idx) => {
              const isSelected = idx === selectedIndex;
              const handle = formatBotHandle(bot.name);
              return (
                <div
                  key={bot.id}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => handleSelectMention(bot)}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  className={`flex items-center justify-between gap-3 px-3.5 py-2 rounded-xl text-[14px] cursor-pointer transition-all duration-150 ${
                    isSelected
                      ? "bg-white/10 border border-white/20 text-white shadow-sm"
                      : "border border-transparent text-zinc-300 hover:bg-white/5 hover:text-zinc-100"
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div className="w-6 h-6 rounded-full flex items-center justify-center border border-zinc-700 bg-zinc-900/90 text-zinc-200 flex-shrink-0">
                      {bot.isSystem ? (
                        <OutlinedVoxMascot className="w-3.5 h-3.5" strokeWidth={6.5} />
                      ) : (
                        <span className="text-[10px] font-mono font-medium">
                          {handle.slice(1, 3).toUpperCase()}
                        </span>
                      )}
                    </div>
                    <span className="font-serif font-medium text-[#3A91EE] flex-shrink-0">
                      {handle}
                    </span>
                    <span className="text-[12px] text-zinc-400 truncate">
                      {bot.role}
                    </span>
                  </div>
                  {isSelected && (
                    <CornerDownLeft className="w-3.5 h-3.5 text-[#3A91EE] stroke-[2.5] flex-shrink-0" />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Pinned Comments Context Attachment Pills inside Prompt Box */}
      {(comments.length > 0 || editingFile) && (
        <div className="flex flex-wrap gap-2 mb-3.5 animate-fadeIn">
          {editingFile && (
            <div 
              className="flex items-center gap-2 px-3 py-1.5 rounded-xl fluid-glass-pill text-blue-300 border-blue-400/30 transition-all duration-200 cursor-default select-none"
            >
              <div className="w-1.5 h-1.5 rounded-full bg-blue-400 animate-pulse" />
              <span className="text-[12.5px] font-sans font-medium">
                Editing: {editingFile}
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (onRemoveEditingFile) {
                    onRemoveEditingFile();
                  }
                }}
                className="flex items-center justify-center w-4 h-4 rounded-full bg-blue-500/20 hover:bg-blue-500/40 text-blue-300 hover:text-white transition-colors cursor-pointer"
                title="Remove file context"
              >
                <X className="w-2.5 h-2.5" />
              </button>
            </div>
          )}
          {comments.map((comment) => (
            <div 
              key={comment.id}
              onClick={() => {
                if (onClickComment) {
                  onClickComment(comment.fileName, comment.line);
                }
              }}
              className="flex items-center gap-2 px-3.5 py-1.5 rounded-xl fluid-glass-pill transition-all duration-200 cursor-pointer select-none max-w-[280px]"
            >
              <div className="w-1.5 h-1.5 rounded-full bg-zinc-400" />
              <span className="text-[12.5px] text-zinc-200 font-sans truncate font-medium">
                {comment.fileName}:{comment.line} - {comment.text}
              </span>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  if (onRemoveComment) {
                    onRemoveComment(comment.id);
                  }
                }}
                className="flex items-center justify-center w-4 h-4 rounded-full bg-white/10 hover:bg-white/20 text-zinc-400 hover:text-white transition-colors cursor-pointer"
              >
                <X className="w-2.5 h-2.5" />
              </button>
            </div>
          ))}
        </div>
      )}

      {attachments.length > 0 && (
        <div className="flex flex-row flex-nowrap overflow-x-auto overflow-y-hidden w-full max-w-full pb-2 pt-1.5 px-0.5 custom-horizontal-scrollbar gap-3 mb-2 animate-fadeIn select-none">
          {attachments.map((file) => {
            const isUploading = uploadingStates[file.filename] === "uploading";
            const isFailed = uploadingStates[file.filename] === "failed";
            const isImage = file.type.startsWith("image/");
            const backendUrl = process.env.NEXT_PUBLIC_BACKEND_URL || "https://shinayush-voxkage-web-backend.hf.space";
            const fileUrl = file.url.startsWith("http") ? file.url : `${backendUrl}${file.url}`;

            if (isUploading) {
              return (
                <div key={file.filename} className="flex items-center justify-center rounded-xl fluid-glass-pill w-[90px] h-[60px] animate-pulse flex-shrink-0">
                  <div className="w-5 h-5 rounded bg-white/10" />
                </div>
              );
            }

            if (isFailed) {
              return (
                <div key={file.filename} className="relative group/failed w-[90px] h-[60px] flex-shrink-0 select-none">
                  <div className="w-full h-full flex flex-col items-center justify-center rounded-xl bg-red-950/20 border border-red-500/30">
                    <span className="text-[10px] font-mono font-bold text-red-400">ERR</span>
                    <span className="text-[8.5px] text-zinc-400 truncate mt-0.5 w-full text-center px-1">
                      Failed
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onRemoveAttachment?.(file.filename);
                    }}
                    className="absolute -top-1.5 -right-1.5 opacity-100 md:opacity-0 md:group-hover/failed:opacity-100 flex items-center justify-center w-5 h-5 rounded-full bg-zinc-950 border border-white/20 text-zinc-400 hover:text-white transition-all duration-200 cursor-pointer shadow-md z-20"
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                </div>
              );
            }

            if (isImage) {
              return (
                <ImageAttachmentPreviewItem 
                  key={file.filename}
                  src={fileUrl}
                  filename={file.filename}
                  onRemove={onRemoveAttachment}
                  onPreview={onPreviewImage}
                />
              );
            }

            return (
              <DocumentAttachmentPreviewItem
                key={file.filename}
                file={file}
                onRemove={onRemoveAttachment}
                onClick={onPreviewDocument}
              />
            );
          })}
        </div>
      )}

      {/* Input Field with ContentEditable for Rich Inline Commands & @Agent Mentions */}
      <div className={`relative w-full ${compact ? "min-h-[22px]" : "min-h-[28px]"}`}>
        {showPlaceholder && (
          <div
            className={`absolute top-0 left-0 text-zinc-400/60 [.light_&]:text-[#8e8b82] font-sans pointer-events-none select-none truncate max-w-full ${
              compact
                ? "text-[14.5px] md:text-[15px] leading-[22px]"
                : "text-[16px] md:text-[17px] leading-[1.55]"
            }`}
          >
            {resolvedPlaceholder}
          </div>
        )}

        <div
          ref={editorRef}
          contentEditable
          role="textbox"
          aria-multiline="true"
          data-gramm="false"
          onInput={handleInput}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onClick={() => {
            if (editorRef.current) syncTriggerAtCaret(editorRef.current);
          }}
          onFocus={() => setIsFocused(true)}
          onBlur={() => setIsFocused(false)}
          onPaste={handlePaste}
          className={`w-full bg-transparent border-none outline-none focus:outline-none focus:ring-0 text-zinc-100 [.light_&]:text-[#141413] caret-blue-400 [.light_&]:caret-[#141413] font-sans p-0 m-0 border-0 custom-scrollbar relative z-10 overflow-y-auto whitespace-pre-wrap break-words ${
            compact
              ? "prompt-textarea-compact text-[14.5px] md:text-[15px] leading-[22px] min-h-[22px] max-h-[150px]"
              : "prompt-textarea text-[16px] md:text-[17px] leading-[1.55] min-h-[28px] max-h-[220px]"
          }`}
          style={{
            wordBreak: "break-word",
            overflowWrap: "break-word",
            boxSizing: "border-box",
            touchAction: "manipulation",
          }}
        />
      </div>

      {/* Bottom Actions Bar */}
      <div className={`flex items-center justify-between w-full border-t border-transparent ${compact ? "mt-2.5 pt-0.5" : "mt-4 pt-1"}`}>
        {/* Left Side: Plus Button */}
        <div className="relative">
          <button
            ref={plusButtonRef}
            type="button"
            onClick={() => setPlusPopupOpen(!plusPopupOpen)}
            className={`flex items-center justify-center w-8 h-8 rounded-full transition-all duration-200 active:scale-95 cursor-pointer ${
              isLightMode 
                ? "prompt-btn-dark-gray" 
                : "fluid-glass-pill text-zinc-300 hover:text-white"
            }`}
            aria-label="Add attachment"
          >
            <Plus className={`w-[20px] h-[20px] stroke-[2.2] transition-transform duration-200 ${plusPopupOpen ? "rotate-45" : ""}`} />
          </button>

          {/* Hidden File Input */}
          <input 
            type="file" 
            ref={fileInputRef} 
            onChange={handleFileChange} 
            multiple 
            style={{ display: "none" }} 
          />

          {/* Hovering Popup Menu */}
          {plusPopupOpen && (
            <div 
              ref={plusPopupRef}
              className="absolute bottom-11 left-0 fluid-glass-popup rounded-2xl p-1.5 z-40 w-[210px] flex flex-col animate-fadeIn select-none"
            >
              <button
                type="button"
                onClick={() => {
                  fileInputRef.current?.click();
                }}
                className="flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-[13.5px] text-zinc-200 hover:bg-white/10 hover:text-white transition-colors text-left cursor-pointer"
              >
                <FileUp className="w-4 h-4 text-zinc-300" />
                <span>Add files or Images</span>
              </button>
              
              <button
                type="button"
                onClick={handleTakeScreenshot}
                className="flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-[13.5px] text-zinc-200 hover:bg-white/10 hover:text-white transition-colors text-left cursor-pointer"
              >
                {/* Show Camera on mobile, Monitor on desktop */}
                <Camera className="w-4 h-4 text-zinc-300 md:hidden" />
                <Monitor className="w-4 h-4 text-zinc-300 hidden md:block" />
                <span className="md:hidden">Take a Photo</span>
                <span className="hidden md:inline">Take a Screenshot</span>
              </button>
              
              <button
                type="button"
                onClick={() => {
                  setPlusPopupOpen(false);
                  window.dispatchEvent(new CustomEvent("open-schedules-modal"));
                }}
                className="flex items-center gap-2.5 px-3 py-2.5 rounded-xl text-[13.5px] text-zinc-200 hover:bg-white/10 hover:text-white transition-colors text-left cursor-pointer"
              >
                <Clock className="w-4 h-4 text-zinc-300" />
                <span>Check Schedules</span>
              </button>
            </div>
          )}
        </div>

        {/* Right Side: Options and Submit */}
        <div className="flex items-center gap-1.5 sm:gap-3 min-w-0">
          {/* Model Selector Dropdown & Button Wrapper */}
          <div ref={dropdownRef} className="relative min-w-0">
            <button
              type="button"
              onClick={() => setModelDropdownOpen(!modelDropdownOpen)}
              className={`flex items-center gap-1 sm:gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-xl transition-all duration-200 text-[12.5px] sm:text-[13.5px] font-medium select-none cursor-pointer max-w-[130px] sm:max-w-none ${
                isLightMode
                  ? "prompt-btn-dark-gray"
                  : "fluid-glass-pill text-zinc-300 hover:text-white"
              }`}
            >
              <span className="truncate max-w-[75px] sm:max-w-none">{selectedModel}</span>
              <span className="text-zinc-400 font-normal text-[11.5px] sm:text-[12.5px] ml-0.5 hidden xs:inline sm:inline">{selectedVariant}</span>
              <ChevronDown className="w-3.5 h-3.5 opacity-70 ml-0.5 flex-shrink-0" />
            </button>

            {/* Main Dropdown */}
            {modelDropdownOpen && (
              <ModelSelectorDropdown
                selectedModel={selectedModel}
                selectedVariant={selectedVariant}
                modelsList={modelsList}
                onSelectModel={handleSelectModel}
                onOpenMoreModels={handleOpenMoreModels}
                onMouseEnterVariant={handleMouseEnterVariant}
                onMouseLeaveVariant={handleMouseLeaveVariant}
              />
            )}

            {/* Variant Sub-Popup */}
            {showVariantPopup && (
              <VariantSubPopup
                selectedVariant={selectedVariant}
                onSelectVariant={handleSelectVariant}
                onMouseEnter={handleMouseEnterVariantPopup}
                onMouseLeave={handleMouseLeaveVariantPopup}
              />
            )}
          </div>

          {/* Context Window HUD indicator */}
          <div ref={contextHudRef} className="relative flex items-center flex-shrink-0">
            <button 
              type="button"
              onClick={() => setContextHudOpen((prev) => !prev)}
              className="flex items-center justify-center w-[32px] h-[32px] sm:w-[34px] sm:h-[34px] rounded-full hover:bg-white/10 [.light_&]:hover:bg-black/5 select-none cursor-pointer transition-all duration-200 active:scale-95 group/hud"
              aria-label={`Context Window: ${contextPercent}% used`}
              title={`Context Window: ${contextPercent}% used`}
            >
              <svg className="w-[24px] h-[24px] sm:w-[26px] sm:h-[26px] transform -rotate-90" viewBox="0 0 28 28">
                {/* Background Track Ring */}
                <circle
                  cx="14"
                  cy="14"
                  r="11"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.8"
                  className="text-white/20 [.light_&]:text-[#252523]/20 transition-colors"
                />
                {/* Foreground Dynamic Progress Ring */}
                <circle
                  cx="14"
                  cy="14"
                  r="11"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.8"
                  strokeLinecap="round"
                  strokeDasharray={2 * Math.PI * 11}
                  strokeDashoffset={(2 * Math.PI * 11) - (Math.min(100, Math.max(0, contextPercent)) / 100) * (2 * Math.PI * 11)}
                  className={`transition-all duration-500 ease-out ${
                    contextPercent >= 95
                      ? "text-red-500 [.light_&]:text-red-600 drop-shadow-[0_0_6px_rgba(239,68,68,0.4)]"
                      : contextPercent >= 85
                      ? "text-amber-400 [.light_&]:text-amber-600 drop-shadow-[0_0_5px_rgba(245,158,11,0.3)]"
                      : "text-zinc-300 group-hover/hud:text-white [.light_&]:text-[#3d3d3a] [.light_&]:group-hover/hud:text-[#141413]"
                  }`}
                />
              </svg>
            </button>
            
            {/* Click/Tap Toggleable Popup */}
            {contextHudOpen && (
              <div className="absolute bottom-full mb-2.5 left-1/2 -translate-x-1/2 w-[230px] fluid-glass-popup text-zinc-200 text-[11.5px] font-sans p-3 rounded-2xl shadow-2xl z-50 select-none flex flex-col gap-2.5 animate-fadeIn border border-white/10">
                <div className="flex flex-col gap-0.5">
                  <span className="text-[12px] font-medium text-white font-sans">Context Window</span>
                  <span className="text-[11px] text-zinc-400 leading-snug">
                    {contextPercent}% used. Compact context to summarize history and free up space.
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setContextHudOpen(false);
                    onSubmit?.("/compact");
                  }}
                  className="flex items-center justify-center gap-1.5 w-full py-1.5 px-3 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-[12px] font-medium transition-all duration-200 active:scale-95 cursor-pointer shadow-md shadow-blue-500/20"
                >
                  <Square className="w-3 h-3 fill-current rotate-45" />
                  <span>Compact Context</span>
                </button>
              </div>
            )}
          </div>
          {/* Work / Plan Mode Dropdown */}
          <div ref={buildDropdownRef} className="relative animate-fadeIn flex-shrink-0 z-[60]">
            <button
              type="button"
              onClick={() => setBuildDropdownOpen(!buildDropdownOpen)}
              className={`flex items-center gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-xl transition-all duration-200 text-[12.5px] sm:text-[13.5px] font-sans font-medium select-none cursor-pointer ${
                isLightMode
                  ? "prompt-btn-dark-gray"
                  : "fluid-glass-pill text-zinc-300 hover:text-white"
              }`}
            >
              <span>{buildMode}</span>
              <ChevronDown className="w-3.5 h-3.5 opacity-70 ml-0.5 flex-shrink-0" />
            </button>

            {buildDropdownOpen && (
              <div className="absolute bottom-full mb-2.5 right-0 min-w-[240px] sm:w-[270px] fluid-glass-popup rounded-2xl p-2.5 z-[9999] flex flex-col gap-1.5 shadow-2xl animate-fadeIn select-none pointer-events-auto border border-white/10">
                <div className="px-3 py-1.5 border-b border-white/10 flex items-center justify-between text-[11px] font-mono text-zinc-400 uppercase tracking-wider pointer-events-none">
                  <span>Execution Mode</span>
                </div>

                {/* Option 1: Work Mode */}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setBuildMode("Work");
                    setBuildDropdownOpen(false);
                  }}
                  className={`w-full flex flex-col items-start p-2.5 rounded-xl text-left transition-all duration-150 cursor-pointer select-none border border-transparent ${
                    buildMode === "Work"
                      ? "bg-white/10 border border-white/15 text-white font-medium shadow-sm"
                      : "text-zinc-300 hover:bg-white/5 hover:text-white"
                  }`}
                >
                  <div className="w-full flex items-center justify-between pointer-events-none">
                    <span className="text-[13px] font-sans font-semibold text-white pointer-events-none">Work</span>
                    {buildMode === "Work" && <div className="w-1.5 h-1.5 rounded-full bg-blue-400 pointer-events-none" />}
                  </div>
                  <span className="text-[11px] font-sans text-zinc-400 font-normal leading-snug mt-1 pointer-events-none">
                    VoxKage will directly start working on the tasks.
                  </span>
                </button>

                {/* Option 2: Plan Mode */}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setBuildMode("Plan");
                    setBuildDropdownOpen(false);
                  }}
                  className={`w-full flex flex-col items-start p-2.5 rounded-xl text-left transition-all duration-150 cursor-pointer select-none border border-transparent ${
                    buildMode === "Plan"
                      ? "bg-white/10 border border-white/15 text-white font-medium shadow-sm"
                      : "text-zinc-300 hover:bg-white/5 hover:text-white"
                  }`}
                >
                  <div className="w-full flex items-center justify-between pointer-events-none">
                    <span className="text-[13px] font-sans font-semibold text-white pointer-events-none">Plan</span>
                    {buildMode === "Plan" && <div className="w-1.5 h-1.5 rounded-full bg-blue-400 pointer-events-none" />}
                  </div>
                  <span className="text-[11px] font-sans text-zinc-400 font-normal leading-snug mt-1 pointer-events-none">
                    VoxKage will create a plan before working.
                  </span>
                </button>
              </div>
            )}
          </div>

          {/* Submit / Stop Button */}
          {isStreaming ? (
            <button
              type="button"
              onClick={onStop}
              className="flex items-center justify-center w-8 h-8 sm:w-9 sm:h-9 rounded-full bg-[#18181b] [.light_&]:bg-[#3D3D3A] hover:bg-zinc-800 [.light_&]:hover:bg-[#252523] border border-zinc-700/60 [.light_&]:border-[#3D3D3A] text-white active:scale-95 cursor-pointer ml-0.5 sm:ml-1 transition-all duration-200 flex-shrink-0 shadow-md"
              aria-label="Stop generation"
              title="Stop generation"
            >
              <Square className="w-3.5 h-3.5 sm:w-4 sm:h-4 fill-white [.light_&]:fill-[#faf9f5] stroke-none" />
            </button>
          ) : (
            <button
              type="button"
              onClick={handleSubmit}
              className={`flex items-center justify-center w-8 h-8 sm:w-9 sm:h-9 rounded-full transition-all duration-300 ml-0.5 sm:ml-1 flex-shrink-0 ${
                hasText
                  ? "bg-[#3A91EE] border border-[#3A91EE] hover:bg-[#3282d8] hover:border-[#3282d8] text-white shadow-md shadow-[#3A91EE]/20 active:scale-95 cursor-pointer"
                  : "bg-white/[0.04] [.light_&]:bg-[#e6dfd8] border border-white/[0.08] [.light_&]:border-[#d9d2c9] text-white/30 [.light_&]:text-[#8e8b82] cursor-default"
              }`}
              aria-label="Submit prompt"
            >
              <ArrowUp className="w-4 h-4 sm:w-5 sm:h-5 stroke-[2.5]" />
            </button>
          )}
        </div>
      </div>

      {/* Sleek custom scrollbar style tag */}
      <style>{`
        .custom-scrollbar::-webkit-scrollbar {
          width: 5px;
        }
        .custom-scrollbar::-webkit-scrollbar-track {
          background: transparent;
        }
        .custom-scrollbar::-webkit-scrollbar-thumb {
          background: rgba(255, 255, 255, 0.15);
          border-radius: 99px;
        }
        .custom-scrollbar::-webkit-scrollbar-thumb:hover {
          background: rgba(255, 255, 255, 0.28);
        }
        .custom-horizontal-scrollbar::-webkit-scrollbar {
          height: 4px;
        }
        .custom-horizontal-scrollbar::-webkit-scrollbar-track {
          background: transparent;
        }
        .custom-horizontal-scrollbar::-webkit-scrollbar-thumb {
          background: rgba(255, 255, 255, 0.08);
          border-radius: 99px;
        }
        .custom-horizontal-scrollbar::-webkit-scrollbar-thumb:hover {
          background: rgba(255, 255, 255, 0.16);
        }
        .prompt-textarea {
          font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif !important;
          font-size: 17px !important;
          line-height: 27.625px !important;
          padding: 0px !important;
          margin: 0px !important;
          border: 0px !important;
          letter-spacing: normal !important;
          word-break: break-word !important;
          white-space: pre-wrap !important;
          overflow-wrap: break-word !important;
          box-sizing: border-box !important;
        }
        .prompt-textarea-compact {
          font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif !important;
          font-size: 15px !important;
          line-height: 22px !important;
          padding: 0px !important;
          margin: 0px !important;
          border: 0px !important;
          letter-spacing: normal !important;
          word-break: break-word !important;
          white-space: pre-wrap !important;
          overflow-wrap: break-word !important;
          box-sizing: border-box !important;
        }
      `}</style>
    </div>
    </PlanModeHeader>
  );
}

function DocumentAttachmentPreviewItem({
  file,
  onRemove,
  onClick
}: {
  file: Attachment;
  onRemove?: (filename: string) => void;
  onClick?: (file: Attachment) => void;
}) {
  const isPDF = file.type === "application/pdf";
  const ext = file.original_name.split(".").pop()?.toUpperCase() || "FILE";
  const backendUrl = process.env.NEXT_PUBLIC_BACKEND_URL || "https://shinayush-voxkage-web-backend.hf.space";
  const fileUrl = file.url.startsWith("http") ? file.url : `${backendUrl}${file.url}`;

  return (
    <div className="relative group/doc w-[90px] h-[60px] flex-shrink-0 select-none">
      <div 
        className="w-full h-full rounded-xl overflow-hidden border border-zinc-800/80 bg-zinc-950/40 cursor-pointer relative"
        onClick={() => onClick?.(file)}
      >
        {isPDF ? (
          <div className="w-full h-full relative overflow-hidden bg-zinc-950">
            <iframe 
              src={`${fileUrl}#page=1&toolbar=0&navpanes=0&scrollbar=0`} 
              className="w-full h-full pointer-events-none select-none opacity-80 scale-[1.3] origin-center"
              title="PDF Thumbnail"
              scrolling="no"
            />
            <div className="absolute inset-0 z-10 bg-transparent" />
          </div>
        ) : (
          <div className="w-full h-full flex items-center justify-center bg-zinc-900/60">
            <span className="text-[14px] font-bold text-zinc-550 font-mono tracking-wider">
              .{ext.toLowerCase()}
            </span>
          </div>
        )}

        {/* Pill Badge */}
        <div className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded bg-zinc-950/80 border border-zinc-850/70 text-[9.5px] font-mono font-bold text-zinc-350 pointer-events-none">
          {ext}
        </div>
      </div>

      {/* Remove button */}
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onRemove?.(file.filename);
        }}
        className="absolute -top-1.5 -right-1.5 opacity-100 md:opacity-0 md:group-hover/doc:opacity-100 flex items-center justify-center w-5 h-5 rounded-full bg-zinc-950 border border-zinc-800 text-zinc-400 hover:text-zinc-200 transition-all duration-200 cursor-pointer shadow-md z-20"
      >
        <X className="w-2.5 h-2.5" />
      </button>
    </div>
  );
}

function ImageAttachmentPreviewItem({ 
  src, 
  filename, 
  onRemove, 
  onPreview 
}: { 
  src: string; 
  filename: string; 
  onRemove?: (filename: string) => void; 
  onPreview?: (url: string, rect: DOMRect) => void;
}) {
  const imgRef = useRef<HTMLImageElement>(null);

  const handleClick = (e: React.MouseEvent) => {
    e.preventDefault();
    if (imgRef.current && onPreview) {
      const rect = imgRef.current.getBoundingClientRect();
      onPreview(src, rect);
    }
  };

  return (
    <div className="relative group/img w-[90px] h-[60px] flex-shrink-0 select-none">
      <div className="w-full h-full rounded-xl overflow-hidden border border-zinc-800/80 bg-zinc-950/40">
        <img
          ref={imgRef}
          src={src}
          alt="Attachment Thumbnail"
          className="w-full h-full object-cover cursor-zoom-in transition-all duration-300 hover:scale-105 group-hover/img:brightness-90"
          onClick={handleClick}
        />
      </div>
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          onRemove?.(filename);
        }}
        className="absolute -top-1.5 -right-1.5 opacity-100 md:opacity-0 md:group-hover/img:opacity-100 flex items-center justify-center w-5 h-5 rounded-full bg-zinc-950 border border-zinc-800 text-zinc-400 hover:text-zinc-200 transition-all duration-200 cursor-pointer shadow-md z-20"
      >
        <X className="w-2.5 h-2.5" />
      </button>
    </div>
  );
}
