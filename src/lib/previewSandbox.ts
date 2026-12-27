"use client";

export interface SandboxSessionFile {
  name: string;
  type?: string;
  versions: Array<{ version: number; code: string }>;
}

export interface PreviewBuildOptions {
  fileName: string;
  code: string;
  sessionFiles?: SandboxSessionFile[];
  verifyMode?: boolean;
  verifyRunId?: string;
}

export interface PreviewVerificationResult {
  runtime_verified: boolean;
  entry_file: string;
  errors: string[];
  warnings: string[];
  dom_summary: {
    htmlLength: number;
    textLength: number;
    canvasCount: number;
    svgCount: number;
  };
}

function isExternalAssetUrl(url: string): boolean {
  return /^(?:https?:|\/\/|data:|blob:)/i.test(url.trim());
}

function resolveVirtualPath(baseFile: string, relativePath: string): string {
  const cleanRel = relativePath.split("?")[0].split("#")[0].trim();
  if (cleanRel.startsWith("/")) {
    return cleanRel.replace(/^\/+/, "");
  }
  const baseParts = baseFile.includes("/") ? baseFile.split("/").slice(0, -1) : [];
  for (const seg of cleanRel.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (baseParts.length > 0) baseParts.pop();
    } else {
      baseParts.push(seg);
    }
  }
  return baseParts.join("/");
}

function inlineHtmlAssets(
  htmlTemplate: string,
  entryName: string,
  virtualFilesMap: Record<string, { content: string }>
): { html: string; missingAssets: string[] } {
  const missingAssets: string[] = [];

  const lookupFile = (targetPath: string): string | undefined => {
    const targetLower = targetPath.toLowerCase();
    const matchKey = Object.keys(virtualFilesMap).find((k) => k.toLowerCase() === targetLower);
    return matchKey ? virtualFilesMap[matchKey].content : undefined;
  };

  let out = htmlTemplate.replace(
    /<link\b[^>]*rel\s*=\s*["']stylesheet["'][^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>|<link\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*rel\s*=\s*["']stylesheet["'][^>]*>/gi,
    (fullTag, href1, href2) => {
      const href = (href1 || href2 || "").trim();
      if (!href || isExternalAssetUrl(href)) return fullTag;
      const resolved = resolveVirtualPath(entryName, href);
      const cssContent = lookupFile(resolved) ?? lookupFile(href);
      if (cssContent !== undefined) {
        return `<style data-vk-inlined="${resolved}">\n${cssContent}\n</style>`;
      }
      missingAssets.push(`Missing local stylesheet: ${href} (resolved: ${resolved})`);
      return fullTag;
    }
  );

  out = out.replace(
    /<script\b([^>]*)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>\s*<\/script>/gi,
    (fullTag, preAttrs, src, postAttrs) => {
      const cleanSrc = (src || "").trim();
      if (!cleanSrc || isExternalAssetUrl(cleanSrc)) return fullTag;
      const allAttrs = `${preAttrs} ${postAttrs}`;
      const isModule = /\btype\s*=\s*["']module["']/i.test(allAttrs);
      if (isModule) return fullTag;
      const resolved = resolveVirtualPath(entryName, cleanSrc);
      const jsContent = lookupFile(resolved) ?? lookupFile(cleanSrc);
      if (jsContent !== undefined) {
        const safeJs = jsContent.replace(/<\/script>/gi, "<\\/script>");
        return `<script data-vk-inlined="${resolved}"${preAttrs}${postAttrs}>\n${safeJs}\n</script>`;
      }
      missingAssets.push(`Missing local script: ${cleanSrc} (resolved: ${resolved})`);
      return fullTag;
    }
  );

  return { html: out, missingAssets };
}

export function buildPreviewSrcDoc({
  fileName,
  code,
  sessionFiles = [],
  verifyMode = false,
  verifyRunId = "",
}: PreviewBuildOptions): string {
  const virtualFilesMap: Record<string, { content: string }> = {};

  sessionFiles.forEach((sf) => {
    if (sf.versions && sf.versions.length > 0) {
      virtualFilesMap[sf.name] = { content: sf.versions[sf.versions.length - 1].code };
    }
  });

  virtualFilesMap[fileName] = { content: code };

  const filesJson = JSON.stringify(virtualFilesMap).replace(/<\/script>/gi, "<\\/script>");
  const isHtml = /\.html?$/i.test(fileName);

  let entryHtmlName = fileName;
  let baseHtmlTemplate = "";
  if (isHtml) {
    baseHtmlTemplate = code;
  } else {
    const sessionHtmlKey = Object.keys(virtualFilesMap).find((k) => /\.html?$/i.test(k));
    if (sessionHtmlKey) {
      entryHtmlName = sessionHtmlKey;
      baseHtmlTemplate = virtualFilesMap[sessionHtmlKey].content;
    } else {
      baseHtmlTemplate = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>VoxKage Sandbox Preview</title>
</head>
<body class="bg-zinc-950 text-zinc-100 min-h-screen overflow-x-hidden">
  <div id="root"></div>
</body>
</html>`;
    }
  }

  const { html: inlinedHtml, missingAssets } = inlineHtmlAssets(
    baseHtmlTemplate,
    entryHtmlName,
    virtualFilesMap
  );
  const missingAssetsJson = JSON.stringify(missingAssets);

  const consoleAndCompilerScript = `
  <!-- Load Babel Standalone CDN -->
  <script src="https://unpkg.com/@babel/standalone/babel.min.js"></script>
  <!-- Load Tailwind Play CDN for premium responsive layouts -->
  <script src="https://cdn.tailwindcss.com"></script>
  <script>
    if (window.tailwind) {
      tailwind.config = {
        darkMode: 'class',
        theme: {
          extend: {
            colors: {
              canvas: "#faf9f5",
              ink: "#141413",
              primary: "#cc785c",
              hairline: "#e6dfd8",
              primaryActive: "#a9583e"
            }
          }
        }
      };
    }
  </script>
  <!-- Import Map -->
  <script type="importmap">
    {
      "imports": {
        "react": "https://esm.sh/react@18.2.0?dev",
        "react-dom": "https://esm.sh/react-dom@18.2.0?dev",
        "react-dom/client": "https://esm.sh/react-dom@18.2.0/client?dev",
        "lucide-react": "https://esm.sh/lucide-react@0.400.0"
      }
    }
  </script>
  <script>
    (function () {
      const VERIFY_MODE = ${verifyMode ? "true" : "false"};
      const VERIFY_RUN_ID = ${JSON.stringify(verifyRunId)};
      const recordedErrors = [];
      const recordedWarnings = [];

      const sendLog = (type, data) => {
        const text = String(data ?? "");
        if (type === "error") {
          recordedErrors.push(text);
        } else if (type === "warn") {
          if (text.includes("cdn.tailwindcss.com should not be used in production")) {
            return;
          }
          recordedWarnings.push(text);
        }
        window.parent.postMessage({ type: "PREVIEW_LOG", logType: type, data: text, runId: VERIFY_RUN_ID }, "*");
      };

      window.__vkSendLog = sendLog;

      if (VERIFY_MODE) {
        window.alert = (msg) => sendLog("info", "[alert suppressed]: " + msg);
        window.confirm = () => true;
        window.prompt = (_msg, def) => def || "";
      }

      const missingAssets = ${missingAssetsJson};
      missingAssets.forEach((msg) => sendLog("error", msg));

      const formatArgs = (args) => args.map((a) => {
        if (a instanceof Error) return a.stack || a.message;
        if (typeof a === "object" && a !== null) {
          try { return JSON.stringify(a); } catch (_) { return String(a); }
        }
        return String(a);
      }).join(" ");

      const _log = console.log;
      const _error = console.error;
      const _warn = console.warn;

      console.log = (...args) => {
        sendLog("log", formatArgs(args));
        _log.apply(console, args);
      };
      console.error = (...args) => {
        sendLog("error", formatArgs(args));
        _error.apply(console, args);
      };
      console.warn = (...args) => {
        sendLog("warn", formatArgs(args));
        _warn.apply(console, args);
      };

      window.onerror = (message, _source, lineno, colno, error) => {
        const errStr = message + " at line " + lineno + ":" + colno;
        sendLog("error", errStr);
        if (!VERIFY_MODE) {
          const root = document.getElementById("root") || document.body;
          if (root) {
            root.innerHTML =
              '<div style="background-color: rgba(220, 38, 38, 0.1); border: 1px solid rgba(220, 38, 38, 0.3); padding: 1.25rem; border-radius: 8px; font-family: monospace; color: #f87171; margin: 1rem; max-width: 100%;">' +
              '<div style="font-weight: bold; margin-bottom: 0.5rem;">Runtime Error</div>' +
              '<pre style="white-space: pre-wrap; margin: 0; font-size: 0.85rem; line-height: 1.5;">' +
              String(message) + '\\n\\nStack:\\n' + String(error ? error.stack : 'No stack trace available') +
              '</pre></div>';
          }
        }
        return true;
      };

      window.addEventListener("unhandledrejection", (event) => {
        const reason = event.reason;
        const msg = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
        sendLog("error", "Unhandled Promise Rejection: " + msg);
      });

      window.addEventListener("error", (event) => {
        const target = event.target;
        if (target && target !== window && (target.tagName === "SCRIPT" || target.tagName === "LINK")) {
          const url = target.src || target.href || "unknown resource";
          sendLog("error", "Failed to load resource (" + target.tagName + "): " + url);
        }
      }, true);

      const signalReady = () => {
        setTimeout(() => {
          requestAnimationFrame(() => {
            const body = document.body;
            const htmlLength = body ? body.innerHTML.trim().length : 0;
            const textLength = body ? (body.innerText || "").trim().length : 0;
            const canvasCount = document.querySelectorAll("canvas").length;
            const svgCount = document.querySelectorAll("svg").length;
            window.parent.postMessage({
              type: "PREVIEW_SANDBOX_READY",
              runId: VERIFY_RUN_ID,
              errors: recordedErrors,
              warnings: recordedWarnings,
              domSummary: { htmlLength, textLength, canvasCount, svgCount }
            }, "*");
          });
        }, 350);
      };

      if (document.readyState === "complete") {
        signalReady();
      } else {
        window.addEventListener("load", signalReady, { once: true });
      }

      document.addEventListener("click", (e) => {
        const link = e.target && e.target.closest ? e.target.closest("a") : null;
        if (link) {
          const href = link.getAttribute("href");
          if (href) {
            if (href.startsWith("#") || href.startsWith("/#") || href.includes("#")) {
              e.preventDefault();
              const parts = href.split("#");
              const targetId = parts[parts.length - 1];
              if (targetId) {
                const targetEl = document.getElementById(targetId) || document.querySelector('[name="' + targetId + '"]');
                if (targetEl) {
                  targetEl.scrollIntoView({ behavior: "smooth" });
                  return;
                }
              }
            }
            const isRelative = !href.includes("://");
            const isSameHost = href.includes(window.location.host);
            if (isRelative || isSameHost) {
              e.preventDefault();
              sendLog("info", "[Navigation Intercepted] Prevented redirect to: " + href);
              window.parent.postMessage({ type: "PREVIEW_NAVIGATE_HREF", href }, "*");
            }
          }
        }
      });
    })();
  </script>

  <script type="module">
    const files = ${filesJson};
    const sendLog = window.__vkSendLog || (() => {});
    sendLog("info", "Compiling virtual file workspace...");

    const blobUrls = {};

    const resolvePath = (base, relative) => {
      const baseParts = base.split('/').slice(0, -1);
      const relativeParts = relative.split('/');
      for (const part of relativeParts) {
        if (part === '..') baseParts.pop();
        else if (part !== '.' && part !== '') baseParts.push(part);
      }
      return baseParts.join('/');
    };

    const compileModule = (path) => {
      if (blobUrls[path]) return blobUrls[path];

      const fileKey = Object.keys(files).find((k) =>
        k.toLowerCase() === path.toLowerCase() ||
        k.toLowerCase() === (path + '.tsx').toLowerCase() ||
        k.toLowerCase() === (path + '.ts').toLowerCase() ||
        k.toLowerCase() === (path + '.jsx').toLowerCase() ||
        k.toLowerCase() === (path + '.js').toLowerCase() ||
        k.toLowerCase() === (path + '.css').toLowerCase()
      );

      const file = files[fileKey];
      if (!file) {
        throw new Error("Module not found: " + path);
      }

      let blobCode = "";
      if (fileKey.toLowerCase().endsWith(".css")) {
        const escapedCss = file.content
          .split('\\\\').join('\\\\\\\\')
          .split("'").join("\\\\'")
          .split('\\n').join('\\\\n')
          .split('\\r').join('\\\\r');
        blobCode = "const style = document.createElement('style'); style.textContent = '" + escapedCss + "'; document.head.appendChild(style); export default {};";
      } else {
        if (!window.Babel) {
          throw new Error("Babel compiler failed to load in sandbox.");
        }
        let transpiled = "";
        try {
          transpiled = window.Babel.transform(file.content, {
            presets: [
              ["typescript", { allExtensions: true, isTSX: true }],
              "react"
            ],
            filename: path
          }).code;
        } catch (err) {
          sendLog("error", "Transpile Error in " + path + ": " + err.message);
          throw err;
        }

        blobCode = transpiled.replace(/(from\\s+['"])(\\.\\.?\\/[^'"]+)(['"])/g, (_match, p1, p2, p3) => {
          const resolvedPath = resolvePath(path, p2);
          const resolvedBlob = compileModule(resolvedPath);
          return p1 + resolvedBlob + p3;
        });
      }

      const blob = new Blob([blobCode], { type: "application/javascript" });
      const blobUrl = URL.createObjectURL(blob);
      blobUrls[path] = blobUrl;
      return blobUrl;
    };

    try {
      Object.keys(files).forEach((path) => {
        if (/\\.(js|jsx|ts|tsx)$/i.test(path)) {
          compileModule(path);
        }
      });

      document.querySelectorAll("script[src]").forEach((script) => {
        const src = script.getAttribute("src");
        if (src && (src.startsWith(".") || !src.includes("://"))) {
          const cleanSrc = src.split("?")[0].split("#")[0];
          const resolvedPath = resolvePath(${JSON.stringify(entryHtmlName)}, cleanSrc);
          const blobUrl = blobUrls[resolvedPath] || blobUrls[cleanSrc.replace(/^\\//, "")];
          if (blobUrl) {
            const newScript = document.createElement("script");
            newScript.type = "module";
            newScript.src = blobUrl;
            script.parentNode.replaceChild(newScript, script);
          }
        }
      });

      const isReactActive = ${!isHtml ? "true" : "false"};
      if (isReactActive) {
        let entryKey = Object.keys(blobUrls).find((k) => {
          const lk = k.toLowerCase();
          return lk === 'app.tsx' || lk === 'app.jsx' || lk === 'index.tsx' || lk === 'index.jsx' || lk === 'index.js' ||
            lk.endsWith('/app.tsx') || lk.endsWith('/app.jsx') || lk.endsWith('/index.tsx') || lk.endsWith('/index.jsx') || lk.endsWith('/index.js');
        });
        if (!entryKey && /\\.(jsx?|tsx?)$/i.test(${JSON.stringify(fileName)})) {
          entryKey = Object.keys(blobUrls).find((k) => k.toLowerCase() === ${JSON.stringify(fileName.toLowerCase())});
        }
        if (entryKey) {
          sendLog("info", "Mounting entry component: " + entryKey);
          const entryUrl = blobUrls[entryKey];
          const entryScript = document.createElement("script");
          entryScript.type = "module";
          entryScript.textContent = \`
            import React from 'react';
            import ReactDOM from 'react-dom/client';
            import App from '\${entryUrl}';
            const rootEl = document.getElementById('root');
            if (rootEl) {
              const root = ReactDOM.createRoot(rootEl);
              root.render(React.createElement(App));
            }
          \`;
          document.body.appendChild(entryScript);
          sendLog("info", "Sandbox build complete. Live hot-reload active.");
        } else {
          sendLog("error", "No mountable React entry file (.tsx, .jsx, .html) found in project.");
        }
      }
    } catch (err) {
      sendLog("error", "Build Failed: " + (err && err.message ? err.message : String(err)));
    }
  </script>
  `;

  let finalHtml = inlinedHtml;
  if (finalHtml.includes("</head>")) {
    finalHtml = finalHtml.replace("</head>", consoleAndCompilerScript + "</head>");
  } else if (finalHtml.includes("<head>")) {
    finalHtml = finalHtml.replace("<head>", "<head>" + consoleAndCompilerScript);
  } else {
    finalHtml = consoleAndCompilerScript + finalHtml;
  }

  return finalHtml;
}

export async function runHiddenPreviewVerification(options: {
  entryFile?: string;
  filesMap: Record<string, string>;
  timeoutMs?: number;
}): Promise<PreviewVerificationResult> {
  const { entryFile, filesMap, timeoutMs = 4500 } = options;
  const fileNames = Object.keys(filesMap);

  const chosenEntry =
    (entryFile && fileNames.find((f) => f.toLowerCase() === entryFile.trim().toLowerCase())) ||
    fileNames.find((f) => /\.html?$/i.test(f)) ||
    fileNames.find((f) => /\.(tsx|jsx|js|ts)$/i.test(f)) ||
    fileNames[0] ||
    "";

  if (!chosenEntry || !filesMap[chosenEntry]) {
    return {
      runtime_verified: false,
      entry_file: entryFile || "",
      errors: ["No runnable web file (.html, .jsx, .tsx, .js) found in the session workspace."],
      warnings: [],
      dom_summary: { htmlLength: 0, textLength: 0, canvasCount: 0, svgCount: 0 },
    };
  }

  if (typeof document === "undefined") {
    return {
      runtime_verified: true,
      entry_file: chosenEntry,
      errors: [],
      warnings: ["Skipped browser DOM verification in SSR environment."],
      dom_summary: { htmlLength: 0, textLength: 0, canvasCount: 0, svgCount: 0 },
    };
  }

  const runId = `vk-verify-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const sessionFiles: SandboxSessionFile[] = fileNames.map((name) => ({
    name,
    versions: [{ version: 1, code: filesMap[name] }],
  }));

  const srcDoc = buildPreviewSrcDoc({
    fileName: chosenEntry,
    code: filesMap[chosenEntry],
    sessionFiles,
    verifyMode: true,
    verifyRunId: runId,
  });

  return new Promise((resolve) => {
    const errors: string[] = [];
    const warnings: string[] = [];
    let domSummary = { htmlLength: 0, textLength: 0, canvasCount: 0, svgCount: 0 };
    let settled = false;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const iframe = document.createElement("iframe");

    const cleanup = () => {
      if (timerId) {
        clearTimeout(timerId);
        timerId = null;
      }
      window.removeEventListener("message", onMessage);
      if (iframe.parentNode) {
        iframe.parentNode.removeChild(iframe);
      }
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const uniqueErrors = Array.from(new Set(errors));
      const uniqueWarnings = Array.from(new Set(warnings));
      const hasRenderedOutput =
        domSummary.htmlLength > 0 &&
        (domSummary.textLength > 0 || domSummary.canvasCount > 0 || domSummary.svgCount > 0);
      if (uniqueErrors.length === 0 && !hasRenderedOutput) {
        uniqueErrors.push(
          "Page rendered an empty body/root with no visible text, canvas, or SVG content."
        );
      }
      resolve({
        runtime_verified: uniqueErrors.length === 0,
        entry_file: chosenEntry,
        errors: uniqueErrors,
        warnings: uniqueWarnings,
        dom_summary: domSummary,
      });
    };

    const onMessage = (event: MessageEvent) => {
      const payload = event.data;
      if (!payload || payload.runId !== runId) return;

      if (payload.type === "PREVIEW_LOG") {
        if (payload.logType === "error" && payload.data) {
          errors.push(String(payload.data));
        } else if (payload.logType === "warn" && payload.data) {
          warnings.push(String(payload.data));
        }
      } else if (payload.type === "PREVIEW_SANDBOX_READY") {
        if (Array.isArray(payload.errors)) {
          payload.errors.forEach((e: unknown) => e && errors.push(String(e)));
        }
        if (Array.isArray(payload.warnings)) {
          payload.warnings.forEach((w: unknown) => w && warnings.push(String(w)));
        }
        if (payload.domSummary) {
          domSummary = payload.domSummary;
        }
        finish();
      }
    };

    window.addEventListener("message", onMessage);

    iframe.style.position = "fixed";
    iframe.style.left = "-9999px";
    iframe.style.top = "-9999px";
    iframe.style.width = "1280px";
    iframe.style.height = "720px";
    iframe.style.opacity = "0";
    iframe.style.pointerEvents = "none";
    iframe.style.border = "0";
    iframe.setAttribute("sandbox", "allow-scripts allow-same-origin allow-modals allow-forms");
    iframe.srcdoc = srcDoc;
    document.body.appendChild(iframe);

    timerId = setTimeout(() => {
      finish();
    }, timeoutMs);
  });
}
