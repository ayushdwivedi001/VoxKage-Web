"use client";

import React, { useState } from "react";
import { CheckSquare, ChevronUp, ChevronDown, CheckCircle2, Circle, Loader2 } from "lucide-react";

export interface TaskItem {
  id: string;
  text: string;
  status: "pending" | "in_progress" | "completed";
}

interface TaskListWidgetProps {
  tasks: TaskItem[];
  isLightMode?: boolean;
}

export default function TaskListWidget({ tasks, isLightMode = false }: TaskListWidgetProps) {
  const [isExpanded, setIsExpanded] = useState(false);

  if (!tasks || tasks.length === 0) return null;

  const completedCount = tasks.filter((t) => t.status === "completed").length;
  const totalCount = tasks.length;
  const progressPercent = Math.round((completedCount / totalCount) * 100);
  const isAllComplete = completedCount === totalCount && totalCount > 0;

  return (
    <div
      className={`w-full mb-2.5 rounded-2xl overflow-hidden border transition-all duration-300 ${
        isLightMode
          ? "bg-[#EFE9DE] border-[#C3C2B7] text-[#3D3D3A]"
          : "bg-[#181715]/90 border-white/10 text-zinc-200 shadow-md shadow-black/40 backdrop-blur-md"
      } animate-fadeIn select-none`}
    >
      {/* Compact Header Pill Bar */}
      <div
        onClick={() => setIsExpanded(!isExpanded)}
        className={`w-full px-4 py-2.5 flex items-center justify-between cursor-pointer transition-colors ${
          isLightMode ? "hover:bg-black/[0.03]" : "hover:bg-white/5"
        }`}
      >
        <div className="flex items-center gap-2.5">
          <div
            className={`p-1.5 rounded-lg ${
              isLightMode
                ? "bg-[#3D3D3A]/10 text-[#3D3D3A]"
                : isAllComplete
                ? "bg-emerald-500/15 text-emerald-500"
                : "bg-blue-500/15 text-blue-400"
            }`}
          >
            {isAllComplete ? (
              <CheckCircle2 className="w-4 h-4" />
            ) : (
              <CheckSquare className="w-4 h-4" />
            )}
          </div>

          <div className="flex items-center gap-2">
            <span
              className={`text-[13px] font-semibold ${
                isLightMode ? "text-[#141413]" : "text-white"
              }`}
            >
              Tasks ({completedCount}/{totalCount})
            </span>
            <div
              className={`w-16 h-1.5 rounded-full overflow-hidden ${
                isLightMode ? "bg-[#C3C2B7]" : "bg-white/10"
              }`}
            >
              <div
                className={`h-full transition-all duration-500 ${
                  isLightMode
                    ? "bg-[#3D3D3A]"
                    : isAllComplete
                    ? "bg-emerald-500"
                    : "bg-[#3A91EE]"
                }`}
                style={{ width: `${progressPercent}%` }}
              />
            </div>
            <span
              className={`text-[11.5px] font-mono font-medium ${
                isLightMode ? "text-[#6c6a64]" : "text-zinc-400"
              }`}
            >
              {progressPercent}%
            </span>
          </div>
        </div>

        <div className={`flex items-center gap-1 ${isLightMode ? "text-[#3D3D3A]" : "text-zinc-400"}`}>
          {isExpanded ? (
            <ChevronUp className="w-4 h-4 opacity-75" />
          ) : (
            <ChevronDown className="w-4 h-4 opacity-75" />
          )}
        </div>
      </div>

      {/* Expanded Task List View */}
      {isExpanded && (
        <div
          className={`px-4 py-3 border-t flex flex-col gap-2 max-h-56 overflow-y-auto ${
            isLightMode ? "border-[#C3C2B7] bg-[#EFE9DE]" : "border-white/10 bg-[#252320]/40"
          }`}
        >
          {tasks.map((task) => {
            const cleanText = (task.text || "").replace(/^\]\s*/, "");
            return (
              <div key={task.id} className="flex items-start gap-2.5 text-[13px] leading-snug">
                <div className="mt-0.5 flex-shrink-0">
                  {task.status === "completed" ? (
                    <CheckCircle2 className={`w-4 h-4 ${isLightMode ? "text-[#3D3D3A]" : "text-emerald-500"}`} />
                  ) : task.status === "in_progress" ? (
                    <Loader2 className={`w-4 h-4 animate-spin ${isLightMode ? "text-[#3D3D3A]" : "text-blue-400"}`} />
                  ) : (
                    <Circle className={`w-4 h-4 ${isLightMode ? "text-[#6c6a64]" : "text-zinc-500"}`} />
                  )}
                </div>
                <span
                  className={`flex-1 ${
                    task.status === "completed"
                      ? isLightMode
                        ? "line-through text-[#6c6a64]"
                        : "line-through text-zinc-400"
                      : task.status === "in_progress"
                      ? isLightMode
                        ? "text-[#141413] font-medium"
                        : "text-white font-medium"
                      : isLightMode
                      ? "text-[#3D3D3A]"
                      : "text-zinc-300"
                  }`}
                >
                  {cleanText}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
