"use client";

import React from "react";
import {
  Message,
  extractFilesFromContent,
  removeFileCodeBlocks,
  parseMessageContent,
  renderFormattedContent,
} from "@/lib/chatHelpers";
import { parseMessageAttachments } from "@/components/MessageAttachmentsRow";
import { BACKEND_URL } from "@/lib/api";

interface ChatPrintViewProps {
  chatTitle: string;
  sessionUrl: string;
  messages: Message[];
  wordArtifacts?: Map<string, string>;
}

const sanitizeThinkingForPrint = (raw: string): string => {
  if (!raw) return "";
  return raw
    .replace(/<\/?thinking>/gi, "")
    .replace(/<\/?think>/gi, "")
    .replace(/<task_list>[\s\S]*?<\/task_list>/gi, "")
    .replace(/\[TOOL_CALL[^\]]*\]/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
};

const stripUnprintableMarkup = (content: string): string => {
  if (!content) return "";
  return content
    .replace(/```mermaid[\s\S]*?```/gi, "")
    .replace(/<sources>[\s\S]*?<\/sources>/gi, "")
    .replace(/<image_gallery[\s\S]*?(?:\/>|<\/image_gallery>)/gi, "")
    .replace(/<images[\s\S]*?(?:\/>|<\/images>)/gi, "")
    .replace(/<Chart[\s\S]*?(?:\/>|<\/Chart>)/gi, "")
    .replace(/<Timeline[\s\S]*?(?:\/>|<\/Timeline>)/gi, "")
    .replace(/<FunctionPlot[\s\S]*?(?:\/>|<\/FunctionPlot>)/gi, "")
    .replace(/<Map[\s\S]*?(?:\/>|<\/Map>)/gi, "")
    .replace(/<Weather[\s\S]*?(?:\/>|<\/Weather>)/gi, "")
    .replace(/<ScheduleSetup[\s\S]*?(?:\/>|<\/ScheduleSetup>)/gi, "")
    .replace(/<CanvaPreview[\s\S]*?(?:\/>|<\/CanvaPreview>)/gi, "")
    .replace(/<GmailList[\s\S]*?(?:\/>|<\/GmailList>)/gi, "")
    .replace(/<GoogleCalendar[\s\S]*?(?:\/>|<\/GoogleCalendar>)/gi, "")
    .replace(/<task_list>[\s\S]*?<\/task_list>/gi, "")
    .trim();
};

const formatAttachmentUrl = (url: string) => {
  if (!url) return "";
  if (url.startsWith("http://") || url.startsWith("https://")) return url;
  return `${BACKEND_URL}${url.startsWith("/") ? "" : "/"}${url}`;
};

interface PrintSourceItem {
  url?: string;
  domain?: string;
  title?: string;
}

interface PrintMapPlace {
  name?: string;
  address?: string;
  rating?: string | number;
}

interface PrintTimelineEvent {
  date?: string;
  time?: string;
  title?: string;
  description?: string;
}

interface PrintEmailItem {
  subject?: string;
}

interface PrintCalendarEvent {
  summary?: string;
  start?: string;
}

export default function ChatPrintView({
  chatTitle,
  sessionUrl,
  messages,
  wordArtifacts,
}: ChatPrintViewProps) {
  const safeTitle =
    chatTitle && chatTitle !== "Greeting" && chatTitle.trim()
      ? chatTitle.trim()
      : "VoxKage Conversation";

  const exportTimestamp = new Date().toLocaleString(undefined, {
    dateStyle: "short",
    timeStyle: "short",
  });

  // Collect all sources across assistant turns so inline citation markers resolve
  const allSources: PrintSourceItem[] = [];
  const seenSourceUrls = new Set<string>();
  for (const m of messages) {
    if (m.role === "assistant" && m.content) {
      const parsed = parseMessageContent(m.content);
      if (parsed.sources) {
        for (const s of parsed.sources) {
          if (s.url && !seenSourceUrls.has(s.url)) {
            seenSourceUrls.add(s.url);
            allSources.push(s);
          }
        }
      }
    }
  }

  return (
    <div id="voxkage-print-view" className="hidden print:block light w-full bg-white text-[#141413] font-sans text-[13.5px] leading-[1.6]">
      {/* Document Header */}
      <header className="mb-5 pb-3 border-b border-[#d4d2cb]">
        <div className="flex items-center justify-between text-[10.5px] text-[#6c6a64] mb-2">
          <span>{exportTimestamp}</span>
          <span>{safeTitle}</span>
        </div>
        <h1 className="text-[22px] font-bold tracking-tight text-[#141413] leading-tight">
          {safeTitle}
        </h1>
        {sessionUrl && (
          <p className="text-[11px] text-[#525250] mt-1 break-all">
            {sessionUrl}
          </p>
        )}
      </header>

      {/* Conversation Turns */}
      <main className="flex flex-col gap-5">
        {messages.map((msg, idx) => {
          if (msg.role === "user") {
            const { text, attachments } = parseMessageAttachments(msg.content || "");
            return (
              <section
                key={msg.id || `user-${idx}`}
                className={idx > 0 ? "pt-4 border-t border-[#d4d2cb]" : ""}
              >
                <div className="text-[13.5px] text-[#141413] whitespace-pre-wrap break-words">
                  <span className="italic font-medium text-[#3d3d3a]">User prompt: </span>
                  <span>{text || "(Attachment only)"}</span>
                </div>

                {attachments.length > 0 && (
                  <div className="mt-2.5 flex flex-col gap-2">
                    <div className="text-[11.5px] font-medium text-[#525250]">
                      Attached files: {attachments.map((a) => a.original_name || a.filename).join(", ")}
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {attachments
                        .filter((a) => a.type?.startsWith("image/"))
                        .map((img, i) => (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img
                            key={i}
                            src={formatAttachmentUrl(img.url)}
                            alt={img.original_name || "Attachment"}
                            className="max-h-48 max-w-xs rounded border border-[#d4d2cb] object-contain"
                          />
                        ))}
                    </div>
                  </div>
                )}
              </section>
            );
          }

          // Assistant turn
          const parsed = parseMessageContent(msg.content || "");
          const extractedFiles = extractFilesFromContent(parsed.finalContent || "");
          const withoutFiles = removeFileCodeBlocks(parsed.finalContent || "", extractedFiles);
          const cleanBody = stripUnprintableMarkup(withoutFiles);
          const cleanThinking = sanitizeThinkingForPrint(
            parsed.thinkingContent || msg.thinkingContent || ""
          );

          const hasMermaid = /```mermaid[\s\S]*?```/i.test(parsed.finalContent || "");
          const hasInteractiveSummary =
            Boolean(parsed.map) ||
            Boolean(parsed.weather) ||
            Boolean(parsed.chart) ||
            Boolean(parsed.timeline) ||
            Boolean(parsed.plot) ||
            Boolean(parsed.imageGalleryQuery) ||
            (parsed.images && parsed.images.length > 0) ||
            Boolean(parsed.scheduleSetup) ||
            Boolean(parsed.canva) ||
            Boolean(parsed.gmail) ||
            Boolean(parsed.calendar) ||
            hasMermaid;

          return (
            <section
              key={msg.id || `assistant-${idx}`}
              className="flex flex-col gap-3"
            >
              {/* Thinking / Reasoning Note */}
              {cleanThinking && (
                <div className="border-l-2 border-[#c3c2b7] pl-3 py-0.5 text-[12px] text-[#525250] whitespace-pre-wrap break-words">
                  <div className="font-semibold text-[#3d3d3a] text-[11.5px] mb-0.5">
                    Thinking
                  </div>
                  {cleanThinking}
                </div>
              )}

              {/* Primary Formatted Response */}
              <div className="text-[13.5px] text-[#141413] break-words">
                <span className="font-medium text-[#3d3d3a]">Response: </span>
                <div className="mt-1 space-y-2 whitespace-pre-wrap">
                  {cleanBody
                    ? renderFormattedContent(cleanBody, allSources)
                    : !hasInteractiveSummary && extractedFiles.length === 0
                    ? "(No text content)"
                    : null}
                </div>
              </div>

              {/* Static Printable Summaries for Non-Printable Interactive Widgets */}
              {parsed.map && (
                <div className="print-card border border-[#d4d2cb] rounded px-3 py-2 text-[12px] bg-[#faf9f5]">
                  <div className="font-semibold text-[#141413]">
                    Map Location: {parsed.map.label || `${parsed.map.lat}, ${parsed.map.lng}`}
                  </div>
                  <div className="text-[#525250] text-[11.5px]">
                    Coordinates: {parsed.map.lat}, {parsed.map.lng}
                  </div>
                  {parsed.map.places && parsed.map.places.length > 0 && (
                    <ul className="mt-1 list-disc pl-5 space-y-0.5 text-[#3d3d3a]">
                      {parsed.map.places.map((p: PrintMapPlace, pIdx: number) => (
                        <li key={pIdx}>
                          <span className="font-medium">{p.name}</span>
                          {p.address ? ` — ${p.address}` : ""}
                          {p.rating ? ` (${p.rating}★)` : ""}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {parsed.weather && (
                <div className="print-card border border-[#d4d2cb] rounded px-3 py-2 text-[12px] bg-[#faf9f5]">
                  <span className="font-semibold text-[#141413]">Weather Widget: </span>
                  <span className="text-[#525250]">
                    {parsed.weather.lat !== undefined && parsed.weather.lng !== undefined
                      ? `Forecast for coordinates (${parsed.weather.lat}, ${parsed.weather.lng})`
                      : "Local weather forecast view"}
                  </span>
                </div>
              )}

              {parsed.chart && (() => {
                const chart = parsed.chart;
                const columns = Array.isArray(chart.data) && chart.data.length > 0 ? Object.keys(chart.data[0]) : [];
                return (
                  <div className="print-card border border-[#d4d2cb] rounded px-3 py-2 text-[12px] bg-[#faf9f5]">
                    <div className="font-semibold text-[#141413] mb-1">
                      Chart: {chart.title || "Analytics Data"} ({chart.type})
                    </div>
                    {columns.length > 0 && (
                      <table className="w-full text-left border-collapse text-[11.5px] mt-1">
                        <thead>
                          <tr className="border-b border-[#d4d2cb]">
                            {columns.map((col) => (
                              <th key={col} className="py-1 pr-3 font-semibold text-[#141413]">
                                {col}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {chart.data.map((row, rIdx) => {
                            const rowMap = row as unknown as Record<string, unknown>;
                            return (
                              <tr key={rIdx} className="border-b border-[#e6dfd8]">
                                {columns.map((col) => (
                                  <td key={col} className="py-1 pr-3 text-[#3d3d3a]">
                                    {String(rowMap[col] ?? "")}
                                  </td>
                                ))}
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    )}
                  </div>
                );
              })()}

              {parsed.timeline && (
                <div className="print-card border border-[#d4d2cb] rounded px-3 py-2 text-[12px] bg-[#faf9f5]">
                  <div className="font-semibold text-[#141413] mb-1">
                    Timeline: {parsed.timeline.title || "Chronology"}
                  </div>
                  <ul className="list-disc pl-5 space-y-0.5 text-[#3d3d3a]">
                    {(parsed.timeline.events || []).map((ev: PrintTimelineEvent, evIdx: number) => (
                      <li key={evIdx}>
                        <span className="font-medium">{ev.date || ev.time}: </span>
                        {ev.title}
                        {ev.description ? ` — ${ev.description}` : ""}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {parsed.plot && (
                <div className="print-card border border-[#d4d2cb] rounded px-3 py-2 text-[12px] bg-[#faf9f5]">
                  <span className="font-semibold text-[#141413]">Function Graph: </span>
                  <code>y = {parsed.plot.formula}</code>
                  {parsed.plot.minX !== undefined && parsed.plot.maxX !== undefined && (
                    <span className="text-[#525250]">
                      {" "}(domain {parsed.plot.minX} to {parsed.plot.maxX})
                    </span>
                  )}
                </div>
              )}

              {(parsed.imageGalleryQuery || (parsed.images && parsed.images.length > 0)) && (
                <div className="print-card border border-[#d4d2cb] rounded px-3 py-2 text-[12px] bg-[#faf9f5]">
                  <div className="font-semibold text-[#141413]">
                    {parsed.imageGalleryQuery
                      ? `Visual Search Gallery: "${parsed.imageGalleryQuery}"`
                      : `Attached Image Gallery (${parsed.images?.length || 0} items)`}
                  </div>
                </div>
              )}

              {hasMermaid && (
                <div className="print-card border border-[#d4d2cb] rounded px-3 py-2 text-[12px] bg-[#faf9f5]">
                  <div className="font-semibold text-[#141413]">Diagram Specification</div>
                  <pre className="mt-1 text-[11px] font-mono text-[#3d3d3a] whitespace-pre-wrap break-words">
                    {((parsed.finalContent || "").match(/```mermaid\s*([\s\S]*?)```/i) || [])[1]?.trim() || ""}
                  </pre>
                </div>
              )}

              {parsed.scheduleSetup && (
                <div className="print-card border border-[#d4d2cb] rounded px-3 py-2 text-[12px] bg-[#faf9f5]">
                  <div className="font-semibold text-[#141413]">
                    Scheduled Task Configuration: {parsed.scheduleSetup.suggested_name}
                  </div>
                  <div className="text-[#525250]">
                    Cadence: {parsed.scheduleSetup.timings} ({parsed.scheduleSetup.cron})
                  </div>
                </div>
              )}

              {(parsed.gmail || parsed.calendar || parsed.canva) && (
                <div className="print-card border border-[#d4d2cb] rounded px-3 py-2 text-[12px] bg-[#faf9f5] space-y-1">
                  {parsed.canva && (
                    <div>
                      <span className="font-semibold">Canva Design: </span>
                      <span>{parsed.canva.name || parsed.canva.designId}</span>
                    </div>
                  )}
                  {parsed.gmail && (
                    <div>
                      <span className="font-semibold">Gmail Messages ({parsed.gmail.emails?.length || 0}): </span>
                      <span>
                        {(parsed.gmail.emails || [])
                          .slice(0, 5)
                          .map((e: PrintEmailItem) => e.subject)
                          .join("; ")}
                      </span>
                    </div>
                  )}
                  {parsed.calendar && (
                    <div>
                      <span className="font-semibold">Calendar Events ({parsed.calendar.events?.length || 0}): </span>
                      <span>
                        {(parsed.calendar.events || [])
                          .slice(0, 5)
                          .map((e: PrintCalendarEvent) => `${e.summary} (${e.start})`)
                          .join("; ")}
                      </span>
                    </div>
                  )}
                </div>
              )}

              {/* Created Workspace Files & Code Artifacts */}
              {extractedFiles.length > 0 && (
                <div className="flex flex-col gap-2.5 mt-1">
                  <div className="text-[12px] font-semibold text-[#3d3d3a]">
                    Created Files ({extractedFiles.length})
                  </div>
                  {extractedFiles.map((file, fIdx) => {
                    const realWordContent =
                      file.name.toLowerCase().endsWith(".docx") && wordArtifacts?.get(file.name);
                    const fileCode = realWordContent || file.code || "";
                    return (
                      <div
                        key={fIdx}
                        className="border border-[#d4d2cb] rounded overflow-hidden bg-[#faf9f5]"
                      >
                        <div className="px-3 py-1.5 bg-[#efe9de] border-b border-[#d4d2cb] flex items-center justify-between text-[11.5px] font-mono font-medium text-[#141413]">
                          <span>{file.name}</span>
                          {file.type && <span className="text-[#525250]">{file.type}</span>}
                        </div>
                        {fileCode && (
                          <pre className="p-3 text-[11px] font-mono leading-[1.45] text-[#141413] whitespace-pre-wrap break-words bg-white m-0">
                            {fileCode}
                          </pre>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Consulted Web Sources */}
              {parsed.sources && parsed.sources.length > 0 && (
                <div className="pt-1.5 text-[11.5px] text-[#525250]">
                  <div className="font-semibold text-[#3d3d3a] mb-0.5">Sources:</div>
                  <ol className="list-decimal pl-5 space-y-0.5">
                    {parsed.sources.map((src: PrintSourceItem, sIdx: number) => (
                      <li key={sIdx} className="break-all">
                        <span className="text-[#141413]">{src.title || src.domain}</span>
                        {src.url ? ` — ${src.url}` : ""}
                      </li>
                    ))}
                  </ol>
                </div>
              )}
            </section>
          );
        })}
      </main>
    </div>
  );
}
