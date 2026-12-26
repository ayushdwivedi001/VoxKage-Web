"use client";

import React from "react";
import { X } from "lucide-react";

interface SettingsModalProps {
  customProxyUrl: string;
  setCustomProxyUrl: (url: string) => void;
  loginEmail: string;
  onClose: () => void;
  onSave: () => void;
  onLogout: () => void;
}

export default function SettingsModal({
  customProxyUrl,
  loginEmail,
  onClose,
  onSave,
  onLogout,
}: SettingsModalProps) {
  const defaultProxy = (() => {
    if (!loginEmail) return "https://voxkage-proxy.user.workers.dev";
    const prefix = loginEmail.split("@")[0].toLowerCase();
    const subdomain = prefix.replace(/[^a-z0-9]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 30);
    return `https://voxkage-proxy.${subdomain || "user"}.workers.dev`;
  })();

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
      {/* Outer Backdrop */}
      <div
        onClick={onClose}
        className="absolute inset-0 bg-black/60 backdrop-blur-sm transition-opacity duration-200"
      />

      {/* Main Settings Modal Card */}
      <div className="relative w-full max-w-xl bg-[#121216] border border-zinc-800 rounded-2xl p-6 shadow-2xl z-10 flex flex-col gap-6 font-sans text-zinc-300 animate-fadeIn max-h-[90vh] overflow-y-auto custom-vscode-scrollbar">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-zinc-800/80 pb-3.5">
          <div className="flex flex-col">
            <h3 className="text-zinc-100 text-lg font-semibold">VoxKage Settings</h3>
            <span className="text-[12px] text-zinc-400">Manage your account and network proxy configuration.</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex items-center justify-center w-8 h-8 rounded-lg hover:bg-zinc-800 text-zinc-400 hover:text-zinc-200 transition-colors cursor-pointer"
          >
            <X className="w-4.5 h-4.5" />
          </button>
        </div>

        {/* SECTION: CLOUDFLARE CORS PROXY URL (Read-Only) */}
        <div className="flex flex-col gap-2">
          <label className="text-[12.5px] font-medium text-zinc-400 flex items-center gap-1.5">
            <span>Cloudflare CORS Proxy URL</span>
            <span className="text-[10px] text-zinc-500 font-mono bg-zinc-900 px-1.5 py-0.5 rounded border border-zinc-800">
              Auto-Generated
            </span>
          </label>
          <input
            type="text"
            readOnly
            value={customProxyUrl || defaultProxy}
            className="w-full h-10 bg-zinc-950/50 border border-zinc-800/60 rounded-xl px-3.5 text-zinc-400 text-[13.5px] cursor-not-allowed select-all font-mono"
          />
          <span className="text-[11px] text-zinc-500">
            Dynamically assigned Cloudflare worker edge proxy to prevent browser CORS restrictions.
          </span>
        </div>

        {/* Modal Footer Controls */}
        <div className="flex gap-2 justify-between mt-2 pt-3 border-t border-zinc-800/80">
          <button
            type="button"
            onClick={() => {
              onClose();
              onLogout();
            }}
            className="px-4 py-2 rounded-xl border border-zinc-800 text-zinc-400 hover:text-zinc-200 hover:bg-zinc-800 text-[13.5px] font-medium transition-colors cursor-pointer"
          >
            Log Out
          </button>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl border border-zinc-800 text-[13.5px] hover:bg-zinc-800/80 transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={onSave}
              className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-500 hover:shadow-[0_0_12px_rgba(37,99,235,0.45)] text-white border border-blue-500/30 transition-colors text-[13.5px] font-medium cursor-pointer"
            >
              Save Settings
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
