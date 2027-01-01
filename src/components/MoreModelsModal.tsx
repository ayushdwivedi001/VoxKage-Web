"use client";

import React, { useState } from "react";
import { Star, X, Check, Search, Layers } from "lucide-react";

export interface ModelOption {
  name: string;
  desc: string;
  api_key?: string;
  provider?: string;
  isFree?: boolean;
  unavailable?: boolean;
  requiresUpgrade?: boolean;
  isFavourite?: boolean;
}

interface MoreModelsModalProps {
  selectedModel: string;
  modelsList: ModelOption[];
  onSelectModel: (model: string) => void;
  onToggleFavourite: (modelKeyOrName: string) => void;
  onClose: () => void;
}

export default function MoreModelsModal({
  selectedModel,
  modelsList,
  onSelectModel,
  onToggleFavourite,
  onClose,
}: MoreModelsModalProps) {
  const [searchQuery, setSearchQuery] = useState("");

  const q = searchQuery.trim().toLowerCase();
  const searchFiltered = modelsList.filter((m) => {
    if (!q) return true;
    const matchesText =
      m.name.toLowerCase().includes(q) ||
      m.desc.toLowerCase().includes(q) ||
      (m.api_key || "").toLowerCase().includes(q);
    if (matchesText) return true;
    if (q === "free" && (m.isFree || !m.requiresUpgrade)) return true;
    return false;
  });

  const favourites = searchFiltered.filter((m) => m.isFavourite);
  const otherModels = searchFiltered.filter((m) => !m.isFavourite);

  return (
    <div className="fixed inset-0 z-[110] flex items-center justify-center p-4">
      {/* Backdrop overlay */}
      <div
        onClick={onClose}
        className="absolute inset-0 bg-black/60 backdrop-blur-sm transition-opacity duration-300 animate-fadeIn"
      />

      {/* Modal Container */}
      <div className="relative w-full max-w-lg bg-[#121216] border border-zinc-800 [.light_&]:bg-[#FAF9F5] [.light_&]:border-[#C3C2B7] rounded-2xl flex flex-col shadow-2xl [.light_&]:shadow-none z-10 max-h-[82dvh] overflow-hidden select-none font-sans text-zinc-300 [.light_&]:text-[#141413] animate-fadeIn">
        {/* Modal Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-zinc-800/80 [.light_&]:border-[#E2DFD7]">
          <span className="text-base font-semibold text-zinc-100 [.light_&]:text-[#141413]">Select Model</span>
          <button
            type="button"
            onClick={onClose}
            className="flex items-center justify-center w-8 h-8 rounded-lg hover:bg-zinc-800/80 [.light_&]:hover:bg-[#EFE9DE] text-zinc-400 hover:text-zinc-200 [.light_&]:text-[#6C6A64] [.light_&]:hover:text-[#141413] transition-all duration-200 cursor-pointer"
            aria-label="Close modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Search Bar & Provider Label Row */}
        <div className="px-5 py-3 border-b border-zinc-800/40 bg-zinc-900/20 [.light_&]:border-[#E2DFD7] [.light_&]:bg-[#EFE9DE]/45 flex flex-col gap-2.5">
          <div className="relative flex items-center">
            <Search className="absolute left-3 w-4 h-4 text-zinc-500 [.light_&]:text-[#6C6A64]" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search models..."
              className="w-full bg-zinc-900/40 border border-zinc-800/80 [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#C3C2B7] rounded-xl py-2 pl-9 pr-4 text-[13.5px] text-zinc-200 placeholder-zinc-500 [.light_&]:text-[#141413] [.light_&]:placeholder-[#6C6A64] outline-none focus:border-zinc-700/80 [.light_&]:focus:border-[#3D3D3A] transition-colors"
            />
          </div>

          <div className="flex items-center justify-between px-1">
            <span className="text-[11.5px] text-zinc-400 [.light_&]:text-[#6C6A64] font-medium flex items-center gap-1.5">
              <Layers className="w-3.5 h-3.5 text-zinc-500 [.light_&]:text-[#6C6A64]" />
              <span>Provider:</span>
            </span>
            <span className="px-3 py-1 rounded-lg bg-zinc-900 border border-zinc-800 text-[12px] font-medium text-zinc-200 [.light_&]:bg-[#EFE9DE] [.light_&]:border-[#C3C2B7] [.light_&]:text-[#141413]">
              Kilo Code
            </span>
          </div>
        </div>

        {/* Models Scroll Area */}
        <div className="flex-grow overflow-y-auto p-3.5 custom-vscode-scrollbar flex flex-col gap-4">
          {/* Favourites Section */}
          {favourites.length > 0 && (
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-semibold text-zinc-500 [.light_&]:text-[#6C6A64] tracking-wider uppercase">
                <Star className="w-3 h-3 text-zinc-400 [.light_&]:text-[#6C6A64]" />
                <span>Favourites</span>
              </div>
              <div className="flex flex-col gap-0.5">
                {favourites.map((model) => {
                  const isSelected = selectedModel === model.name || (model.api_key && selectedModel === model.api_key);
                  const isClickable = !model.unavailable;
                  const toggleKey = model.api_key || model.name;

                  return (
                    <button
                      key={toggleKey}
                      type="button"
                      disabled={model.unavailable}
                      onClick={() => {
                        if (isClickable) {
                          onSelectModel(model.name);
                          onClose();
                        }
                      }}
                      className={`flex w-full text-left px-3 py-2.5 rounded-xl transition-all duration-200 ${
                        model.unavailable
                          ? "opacity-40 cursor-not-allowed"
                          : "hover:bg-zinc-800/60 [.light_&]:hover:bg-[#EFE9DE] cursor-pointer"
                      }`}
                    >
                      <div className="flex items-start w-full">
                        <Star
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleFavourite(toggleKey);
                          }}
                          className="w-3.5 h-3.5 mr-2.5 mt-[3px] text-white fill-white [.light_&]:text-[#141413] [.light_&]:fill-[#141413] transition-all duration-150 active:scale-[0.85] flex-shrink-0 cursor-pointer"
                        />

                        <div className="flex-grow flex flex-col">
                          <div className="flex items-center justify-between w-full">
                            <span className="text-[13.5px] font-medium text-zinc-200 [.light_&]:text-[#141413]">
                              {model.name}
                            </span>
                            {isSelected ? (
                              <Check className="w-4 h-4 text-[#3A91EE] stroke-[2.5]" />
                            ) : model.requiresUpgrade ? (
                              <span className="px-2 py-0.5 rounded-full text-[9.5px] font-medium bg-zinc-800/80 text-zinc-400 border border-zinc-700/30 [.light_&]:bg-[#EFE9DE] [.light_&]:text-[#3D3D3A] [.light_&]:border-[#C3C2B7]">
                                Upgrade
                              </span>
                            ) : null}
                          </div>
                          <span className="text-[11.5px] text-zinc-500 [.light_&]:text-[#6C6A64] font-normal mt-0.5">
                            {model.desc}
                          </span>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* All Other Models Section */}
          {otherModels.length > 0 && (
            <div className="flex flex-col gap-1">
              <div className={`flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-semibold text-zinc-500 [.light_&]:text-[#6C6A64] tracking-wider uppercase ${favourites.length > 0 ? "border-t border-zinc-800/40 [.light_&]:border-[#E2DFD7] pt-4 mt-2" : ""}`}>
                <span>All Models</span>
              </div>
              <div className="flex flex-col gap-0.5">
                {otherModels.map((model) => {
                  const isSelected = selectedModel === model.name || (model.api_key && selectedModel === model.api_key);
                  const isClickable = !model.unavailable;
                  const toggleKey = model.api_key || model.name;

                  return (
                    <button
                      key={toggleKey}
                      type="button"
                      disabled={model.unavailable}
                      onClick={() => {
                        if (isClickable) {
                          onSelectModel(model.name);
                          onClose();
                        }
                      }}
                      className={`flex w-full text-left px-3 py-2.5 rounded-xl transition-all duration-200 ${
                        model.unavailable
                          ? "opacity-40 cursor-not-allowed"
                          : "hover:bg-zinc-800/60 [.light_&]:hover:bg-[#EFE9DE] cursor-pointer"
                      }`}
                    >
                      <div className="flex items-start w-full">
                        <Star
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleFavourite(toggleKey);
                          }}
                          className="w-3.5 h-3.5 mr-2.5 mt-[3px] text-zinc-600 hover:text-zinc-300 [.light_&]:text-[#8e8b82] [.light_&]:hover:text-[#141413] hover:scale-110 transition-all duration-150 active:scale-[0.85] flex-shrink-0 cursor-pointer"
                        />

                        <div className="flex-grow flex flex-col">
                          <div className="flex items-center justify-between w-full">
                            <span className="text-[13.5px] font-medium text-zinc-200 [.light_&]:text-[#141413]">
                              {model.name}
                            </span>
                            {isSelected ? (
                              <Check className="w-4 h-4 text-[#3A91EE] stroke-[2.5]" />
                            ) : model.requiresUpgrade ? (
                              <span className="px-2 py-0.5 rounded-full text-[9.5px] font-medium bg-zinc-800/80 text-zinc-400 border border-zinc-700/30 [.light_&]:bg-[#EFE9DE] [.light_&]:text-[#3D3D3A] [.light_&]:border-[#C3C2B7]">
                                Upgrade
                              </span>
                            ) : null}
                          </div>
                          <span className="text-[11.5px] text-zinc-500 [.light_&]:text-[#6C6A64] font-normal mt-0.5">
                            {model.desc}
                          </span>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Empty search results state */}
          {searchFiltered.length === 0 && (
            <div className="flex flex-col items-center justify-center py-10 text-zinc-500 [.light_&]:text-[#6C6A64]">
              <span className="text-[13.5px] font-normal">No models found for query</span>
            </div>
          )}
        </div>
      </div>

      {/* VS Code Scrollbar style overrides */}
      <style>{`
        .custom-vscode-scrollbar::-webkit-scrollbar {
          width: 6px;
          height: 6px;
        }
        .custom-vscode-scrollbar::-webkit-scrollbar-track {
          background: transparent;
        }
        .custom-vscode-scrollbar::-webkit-scrollbar-thumb {
          background: rgba(255, 255, 255, 0.08);
          border-radius: 4px;
        }
        .custom-vscode-scrollbar::-webkit-scrollbar-thumb:hover {
          background: rgba(255, 255, 255, 0.16);
        }
      `}</style>
    </div>
  );
}
