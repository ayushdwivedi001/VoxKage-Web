"use client";

import React, { useState } from "react";
import { Bot, ChevronRight, Layers, Loader2, X } from "lucide-react";
import MoreModelsModal, { ModelOption } from "@/components/MoreModelsModal";
import { VoxBot, formatBotHandle, stripLeadingAt } from "@/lib/botsRegistry";

interface BotEditorModalProps {
  mode: "create" | "edit";
  initialBot?: VoxBot | null;
  modelsList: ModelOption[];
  defaultModel: string;
  onToggleFavourite: (modelKeyOrName: string) => void;
  onClose: () => void;
  onSave: (payload: {
    name: string;
    instructions: string;
    assigned_model: string;
  }) => Promise<void>;
}

/**
 * Light/Dark and mobile-responsive modal for creating permanent VoxBots or editing existing bot settings.
 */
export default function BotEditorModal({
  mode,
  initialBot,
  modelsList,
  defaultModel,
  onToggleFavourite,
  onClose,
  onSave,
}: BotEditorModalProps) {
  const [rawName, setRawName] = useState(
    initialBot ? stripLeadingAt(initialBot.handle) : ""
  );
  const [instructions, setInstructions] = useState(
    initialBot?.instructions || ""
  );
  const [selectedModel, setSelectedModel] = useState(
    initialBot?.assigned_model || defaultModel || "Auto Free"
  );
  const [showModelPicker, setShowModelPicker] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const normalizedPreview = formatBotHandle(rawName);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedHandle = formatBotHandle(rawName);
    if (!cleanedHandle) {
      setErrorMsg("Please enter a bot name.");
      return;
    }
    if (cleanedHandle.toLowerCase() === "@manager") {
      setErrorMsg("@Manager is the permanent system orchestrator. Please pick another name.");
      return;
    }
    if (!instructions.trim()) {
      setErrorMsg("Please describe what this bot should do.");
      return;
    }

    setErrorMsg(null);
    setIsSubmitting(true);
    try {
      await onSave({
        name: cleanedHandle,
        instructions: instructions.trim(),
        assigned_model: selectedModel || "Auto Free",
      });
      onClose();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to save bot.");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <>
      <div
        className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/55 backdrop-blur-[1px]"
        onClick={onClose}
      >
        <div
          onClick={(e) => e.stopPropagation()}
          className="w-full max-w-lg max-h-[90dvh] overflow-y-auto rounded-2xl border border-zinc-800 bg-[#0d0d13] text-zinc-100 p-4 sm:p-5 [.light_&]:bg-[#FAF9F5] [.light_&]:border-[#C3C2B7] [.light_&]:text-[#141413] animate-fadeIn"
        >
          {/* Header */}
          <div className="flex items-center justify-between pb-3 border-b border-zinc-800/80 [.light_&]:border-[#E2DFD7]">
            <div className="flex items-center gap-2">
              <Bot className="w-4 h-4 text-zinc-300 [.light_&]:text-[#3D3D3A]" />
              <h2
                className="text-[18px] font-normal"
                style={{ fontFamily: "Copernicus, Tiempos, Georgia, serif" }}
              >
                {mode === "edit" ? "Edit Bot Settings" : "Create Bot"}
              </h2>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close modal"
              className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-100 [.light_&]:text-[#6C6A64] [.light_&]:hover:text-[#141413] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <form onSubmit={handleSubmit} className="mt-4 space-y-4">
            {errorMsg && (
              <div className="px-3 py-2 rounded-lg border border-red-500/40 bg-red-500/10 text-red-300 text-[12.5px] [.light_&]:border-red-700/30 [.light_&]:bg-red-500/10 [.light_&]:text-red-800">
                {errorMsg}
              </div>
            )}

            {/* Bot Name (auto-@ without duplicate @@) */}
            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[12px] font-medium text-zinc-300 [.light_&]:text-[#3D3D3A]">
                  Bot Name
                </label>
                {normalizedPreview && (
                  <span className="text-[11px] font-serif text-[#3A91EE]">
                    Handle: {normalizedPreview}
                  </span>
                )}
              </div>
              <input
                type="text"
                value={rawName}
                onChange={(e) => setRawName(e.target.value)}
                placeholder="e.g. Researcher, Verifier, Analyst (@ added automatically)"
                className="w-full h-10 px-3 rounded-xl border border-zinc-800 bg-[#14141c] text-[13.5px] text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-zinc-600 [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#C3C2B7] [.light_&]:text-[#141413] [.light_&]:placeholder:text-[#6C6A64] [.light_&]:focus:border-[#3D3D3A]"
              />
            </div>

            {/* Single Freeform Instruction Prompt */}
            <div>
              <label className="block text-[12px] font-medium mb-1 text-zinc-300 [.light_&]:text-[#3D3D3A]">
                What should this bot do?
              </label>
              <textarea
                rows={5}
                value={instructions}
                onChange={(e) => setInstructions(e.target.value)}
                placeholder="You are the prime researcher, your job will be to do all the research work on the web and provide a detailed, verified summary..."
                className="w-full p-3 rounded-xl border border-zinc-800 bg-[#14141c] text-[13.5px] leading-relaxed text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-zinc-600 resize-y min-h-[115px] [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#C3C2B7] [.light_&]:text-[#141413] [.light_&]:placeholder:text-[#6C6A64] [.light_&]:focus:border-[#3D3D3A]"
              />
            </div>

            {/* Clickable Kilo Code Model Selector Button */}
            <div>
              <label className="block text-[12px] font-medium mb-1 text-zinc-300 [.light_&]:text-[#3D3D3A]">
                Assigned Model (Kilo Code)
              </label>
              <button
                type="button"
                onClick={() => setShowModelPicker(true)}
                className="w-full flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl border border-zinc-800 bg-[#14141c] hover:border-zinc-600 text-[13px] text-zinc-100 [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#C3C2B7] [.light_&]:hover:border-[#3D3D3A] [.light_&]:text-[#141413] transition-colors cursor-pointer text-left"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <Layers className="w-4 h-4 text-zinc-400 [.light_&]:text-[#3D3D3A] flex-shrink-0" />
                  <span className="truncate font-medium">{selectedModel || "Auto Free"}</span>
                </div>
                <div className="flex items-center gap-1 text-[11.5px] text-zinc-400 [.light_&]:text-[#6C6A64] flex-shrink-0">
                  <span>Change</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </div>
              </button>
              <p className="mt-1.5 text-[11px] text-zinc-500 [.light_&]:text-[#6C6A64]">
                Permanent bot — always runs exclusively on this chosen Kilo Code model.
              </p>
            </div>

            {/* Footer */}
            <div className="pt-2 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                disabled={isSubmitting}
                className="px-3.5 py-2 rounded-xl text-[12.5px] font-medium border border-zinc-800 text-zinc-300 hover:bg-zinc-900 [.light_&]:border-[#C3C2B7] [.light_&]:text-[#3D3D3A] [.light_&]:hover:bg-[#EFE9DE] transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSubmitting}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-[12.5px] font-medium bg-zinc-100 text-zinc-950 hover:bg-white disabled:opacity-60 [.light_&]:bg-[#141413] [.light_&]:text-[#FAF9F5] [.light_&]:hover:bg-[#252523] transition-colors cursor-pointer"
              >
                {isSubmitting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{mode === "edit" ? "Save Changes" : "Create Bot"}</span>
              </button>
            </div>
          </form>
        </div>
      </div>

      {/* Kilo Code Model Picker */}
      {showModelPicker && (
        <MoreModelsModal
          selectedModel={selectedModel}
          modelsList={modelsList}
          onSelectModel={(modelName) => setSelectedModel(modelName)}
          onToggleFavourite={onToggleFavourite}
          onClose={() => setShowModelPicker(false)}
        />
      )}
    </>
  );
}
