export const BACKEND_URL = process.env.NEXT_PUBLIC_BACKEND_URL || "https://shinayush-voxkage-web-backend.hf.space";
export const WS_BACKEND_URL = BACKEND_URL.replace(/^http/, "ws");

export function getToken(): string | null {
  if (typeof window !== "undefined") {
    return localStorage.getItem("voxkage_web_token");
  }
  return null;
}

export function getRefreshToken(): string | null {
  if (typeof window !== "undefined") {
    return localStorage.getItem("voxkage_web_refresh_token");
  }
  return null;
}

export function saveToken(token: string, email: string, avatarUrl?: string, userName?: string, refreshToken?: string) {
  if (typeof window !== "undefined") {
    localStorage.setItem("voxkage_web_token", token);
    localStorage.setItem("voxkage_web_email", email);
    localStorage.setItem("voxkage_last_used_email", email);
    if (refreshToken) {
      localStorage.setItem("voxkage_web_refresh_token", refreshToken);
    }
    if (avatarUrl && avatarUrl.trim()) {
      localStorage.setItem("voxkage_web_avatar_url", avatarUrl.trim());
    } else {
      localStorage.removeItem("voxkage_web_avatar_url");
    }
    if (userName && userName.trim()) {
      localStorage.setItem("voxkage_user_name", userName.trim());
    } else {
      localStorage.removeItem("voxkage_user_name");
    }
  }
}

export function getLastUsedEmail(): string {
  if (typeof window !== "undefined") {
    return localStorage.getItem("voxkage_last_used_email") || "";
  }
  return "";
}

export function getAvatarUrl(): string {
  if (typeof window !== "undefined") {
    return localStorage.getItem("voxkage_web_avatar_url") || "";
  }
  return "";
}

export function clearToken() {
  if (typeof window !== "undefined") {
    localStorage.removeItem("voxkage_web_token");
    localStorage.removeItem("voxkage_web_refresh_token");
    localStorage.removeItem("voxkage_web_email");
    localStorage.removeItem("voxkage_web_avatar_url");
    localStorage.removeItem("voxkage_user_name");
    localStorage.removeItem("voxkage_cached_models");
    localStorage.removeItem("voxkage_custom_proxy_url");
  }
}

let activeRefreshPromise: Promise<string> | null = null;

async function refreshAccessToken(): Promise<string> {
  const refreshToken = getRefreshToken();
  const email = typeof window !== "undefined" ? localStorage.getItem("voxkage_web_email") : null;

  if (!refreshToken || !email) {
    clearToken();
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("voxkage_unauthorized"));
    }
    throw new Error("Unauthorized");
  }

  if (!activeRefreshPromise) {
    activeRefreshPromise = (async () => {
      try {
        const refreshRes = await fetch(`${BACKEND_URL}/auth/refresh`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, refresh_token: refreshToken }),
        });

        if (refreshRes.ok) {
          const data = await refreshRes.json();
          saveToken(
            data.access_token,
            email,
            localStorage.getItem("voxkage_web_avatar_url") || "",
            localStorage.getItem("voxkage_user_name") || "",
            data.refresh_token
          );
          return data.access_token as string;
        } else if (refreshRes.status === 401) {
          clearToken();
          if (typeof window !== "undefined") {
            window.dispatchEvent(new Event("voxkage_unauthorized"));
          }
          throw new Error("Session expired. Please sign in again.");
        } else {
          const text = await refreshRes.text();
          throw new Error("Backend service unavailable (" + refreshRes.status + "). Please try again.");
        }
      } catch (err: any) {
        if (err.message === "Session expired. Please sign in again." || err.message === "Unauthorized") {
          throw err;
        }
        throw new Error("Network error during token refresh: " + err.message);
      }
    })().finally(() => {
      activeRefreshPromise = null;
    });
  }

  return activeRefreshPromise;
}

async function apiRequest(endpoint: string, method: string = "GET", body: any = null) {
  let token = getToken();
  const headers: HeadersInit = {
    "Content-Type": "application/json",
  };
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  let response = await fetch(`${BACKEND_URL}${endpoint}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  if (response.status === 401) {
    try {
      const newAccessToken = await refreshAccessToken();
      headers["Authorization"] = `Bearer ${newAccessToken}`;
      response = await fetch(`${BACKEND_URL}${endpoint}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (refreshError: any) {
      if (refreshError.message === "Session expired. Please sign in again." || refreshError.message === "Unauthorized") {
        throw refreshError;
      }
      throw new Error("FastAPI backend is restarting on Hugging Face. Please retry in 5 seconds.");
    }
  }

  if (!response.ok) {
    const errorText = await response.text();
    if (errorText.includes("<!DOCTYPE html>") || errorText.includes("<html") || response.status === 500) {
      throw new Error("FastAPI backend is restarting on Hugging Face. Please retry in 5 seconds.");
    }
    throw new Error(errorText || response.statusText);
  }

  const contentType = response.headers.get("Content-Type") || "";
  if (!contentType.includes("application/json")) {
    const text = await response.text();
    if (text.includes("<!DOCTYPE html>") || text.includes("<html")) {
      throw new Error("FastAPI backend is starting up or temporarily offline. Please wait a few seconds and try again.");
    }
    throw new Error("Server returned non-JSON response.");
  }

  return response.json();
}


export async function sendOtp(email: string): Promise<any> {
  const res = await fetch(`${BACKEND_URL}/auth/send-otp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(errText || "Failed to send OTP.");
  }
  return res.json();
}

export async function verifyOtp(email: string, otp: string, userName?: string): Promise<{ token: string; avatarUrl?: string; userName?: string }> {
  const res = await fetch(`${BACKEND_URL}/auth/verify-otp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, otp, user_name: userName }),
  });
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.detail || "Invalid or expired OTP code.");
  }
  const data = await res.json();
  saveToken(data.access_token, data.email || email, data.avatar_url, data.user_name, data.refresh_token);
  return { token: data.access_token, avatarUrl: data.avatar_url, userName: data.user_name };
}

export async function loginWithGoogle(credential: string): Promise<{ token: string; avatarUrl?: string; userName?: string }> {
  const res = await fetch(`${BACKEND_URL}/auth/google`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ credential }),
  });
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.detail || "Google authentication failed.");
  }
  const data = await res.json();
  saveToken(data.access_token, data.email, data.avatar_url, data.user_name, data.refresh_token);
  return { token: data.access_token, avatarUrl: data.avatar_url, userName: data.user_name };
}

export async function signupUser(email: string, password: string, userName: string): Promise<{ token: string; avatarUrl?: string; userName?: string }> {
  const res = await fetch(`${BACKEND_URL}/auth/signup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password, user_name: userName }),
  });
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.detail || "Failed to create account.");
  }
  const data = await res.json();
  saveToken(data.access_token, data.email, data.avatar_url, data.user_name, data.refresh_token);
  return { token: data.access_token, avatarUrl: data.avatar_url, userName: data.user_name };
}

export async function loginWithPassword(email: string, password: string): Promise<{ token: string; avatarUrl?: string; userName?: string }> {
  const res = await fetch(`${BACKEND_URL}/auth/login-password`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.detail || "Invalid email or password.");
  }
  const data = await res.json();
  saveToken(data.access_token, data.email, data.avatar_url, data.user_name, data.refresh_token);
  return { token: data.access_token, avatarUrl: data.avatar_url, userName: data.user_name };
}

export async function fetchSessions() {
  return apiRequest("/sessions");
}

export async function createSession(name: string = "New Chat", botId?: string | null) {
  const botParam = botId ? `&bot_id=${encodeURIComponent(botId)}` : "";
  return apiRequest(`/sessions?name=${encodeURIComponent(name)}${botParam}`, "POST");
}

export async function fetchSessionMessages(sessionId: string) {
  const res = await apiRequest(`/sessions/${sessionId}`);
  return {
    messages: res.messages || [],
    workspaceFiles: res.workspace_files || {},
    contextPercent: res.context_percent || 0,
    activeStream: res.active_stream || null,
    session: res.session || null,
  };
}

export async function deleteSession(sessionId: string) {
  return apiRequest(`/sessions/${sessionId}`, "DELETE");
}

export async function renameSession(sessionId: string, name: string) {
  return apiRequest(`/sessions/${sessionId}/rename?name=${encodeURIComponent(name)}`, "PUT");
}

export async function toggleSessionStar(sessionId: string, starred: boolean) {
  return apiRequest(`/sessions/${sessionId}/star?starred=${starred}`, "PUT");
}

export async function createSessionShareLink(
  sessionId: string
): Promise<{ share_token: string; share_path: string }> {
  return apiRequest(`/sessions/${sessionId}/share`, "POST", {});
}

export async function fetchSharedSession(sessionId: string, shareToken: string) {
  const res = await fetch(
    `${BACKEND_URL}/sessions/shared/${encodeURIComponent(sessionId)}?share_token=${encodeURIComponent(shareToken)}`
  );
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.detail || "Invalid or expired shared link.");
  }
  const data = await res.json();
  return {
    session: data.session || { id: sessionId, name: "Shared Chat" },
    messages: data.messages || [],
    workspaceFiles: data.workspace_files || {},
    contextPercent: data.context_percent || 0,
  };
}

export async function cloneSharedSession(
  sessionId: string,
  shareToken: string
): Promise<{ session_id: string; already_owned?: boolean; already_cloned?: boolean }> {
  return apiRequest("/sessions/shared/clone", "POST", {
    session_id: sessionId,
    share_token: shareToken,
  });
}

export async function fetchFavorites() {
  const res = await apiRequest("/user/favorites");
  return res.favorite_models || [];
}

export async function saveFavorites(favorites: string[]) {
  const res = await apiRequest("/user/favorites", "POST", { favorites });
  return res.favorite_models || [];
}

export async function fetchSettingsProfile() {
  const res = await apiRequest("/user/settings-profile");
  return res.settings_profile || {};
}

export async function saveSettingsProfile(profile: any) {
  const res = await apiRequest("/user/settings-profile", "POST", { settings_profile: profile });
  return res.settings_profile || {};
}

export async function fetchModels(): Promise<any[]> {
  try {
    return await apiRequest("/models");
  } catch (e) {
    console.error("Failed to fetch Kilo models:", e);
    return [];
  }
}

export async function fetchKiloModels(kiloKey?: string): Promise<any[]> {
  try {
    const query = kiloKey && kiloKey.trim() ? `?kilo_api_key=${encodeURIComponent(kiloKey.trim())}` : "";
    const res = await apiRequest(`/models/kilo${query}`);
    if (Array.isArray(res) && res.length > 0) {
      return res;
    }
  } catch (e) {
    console.warn("Backend /models/kilo unavailable:", e);
  }
  return [];
}

export async function uploadSessionFile(sessionId: string, file: File) {
  const token = getToken();
  const headers: HeadersInit = {};
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  const formData = new FormData();
  formData.append("file", file);

  const response = await fetch(`${BACKEND_URL}/sessions/${sessionId}/upload`, {
    method: "POST",
    headers,
    body: formData,
  });

  if (response.status === 401) {
    clearToken();
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("voxkage_unauthorized"));
    }
    throw new Error("Unauthorized");
  }

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(errorText || response.statusText);
  }

  return response.json();
}

export async function deleteSessionFile(sessionId: string, filename: string) {
  const token = getToken();
  const headers: HeadersInit = {};
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  const response = await fetch(`${BACKEND_URL}/sessions/${sessionId}/files/${filename}`, {
    method: "DELETE",
    headers,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(errorText || response.statusText);
  }

  return response.json();
}

export async function adoptDraftFiles(sessionId: string, draftId: string) {
  const token = getToken();
  const headers: HeadersInit = {};
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }

  const response = await fetch(`${BACKEND_URL}/sessions/${sessionId}/adopt-draft/${draftId}`, {
    method: "POST",
    headers,
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(errorText || response.statusText);
  }

  return response.json();
}

export async function prepareSessionPayload(
  sessionId: string,
  query: string,
  attachments: any[],
  model: string,
  variant: string,
  skipTools?: boolean,
  planMode?: boolean,
  editingFile?: string | null,
  targetAgent?: string | null
) {
  const options: Intl.DateTimeFormatOptions = {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true
  };
  const clientTime = new Intl.DateTimeFormat('en-US', options).format(new Date()).replace(" at ", ", ");

  return apiRequest(`/sessions/${sessionId}/prepare`, "POST", {
    message: query,
    attachments,
    model,
    variant,
    client_time: clientTime,
    skip_tools: !!skipTools,
    plan_mode: !!planMode,
    editing_file: editingFile || undefined,
    target_agent: targetAgent || undefined
  });
}

export async function executeBackendTools(sessionId: string, toolCalls: any[]) {
  return apiRequest(`/sessions/${sessionId}/execute-tools`, "POST", {
    tool_calls: toolCalls
  });
}

export async function logAssistantResponse(
  sessionId: string,
  content: string,
  createdFiles?: Record<string, string>,
  workspaceSnapshot?: Record<string, unknown>,
  senderAgent?: string | null,
  thinkingSteps?: Array<Record<string, unknown>>,
  thinkingDuration?: number
) {
  return apiRequest(`/sessions/${sessionId}/log`, "POST", {
    content,
    created_files: createdFiles,
    workspace_snapshot: workspaceSnapshot,
    sender_agent: senderAgent || undefined,
    thinking_steps: thinkingSteps && thinkingSteps.length > 0 ? thinkingSteps : undefined,
    thinking_duration: typeof thinkingDuration === "number" ? thinkingDuration : undefined,
  });
}

export async function editSessionMessage(sessionId: string, messageId: string, newContent: string) {
  return apiRequest(`/sessions/${sessionId}/messages/${messageId}/edit`, "PUT", {
    new_content: newContent
  });
}

export async function logMessageFeedback(
  sessionId: string,
  messageId: string,
  feedbackType: "thumbs_up" | "thumbs_down",
  comments?: string
) {
  return apiRequest(`/sessions/${sessionId}/messages/${messageId}/feedback`, "POST", {
    feedback_type: feedbackType,
    comments
  });
}

export async function fetchBootPayload() {
  return apiRequest("/user/boot-payload", "GET");
}

export async function compactSession(sessionId: string, model: string) {
  return apiRequest(`/sessions/${sessionId}/compact`, "POST", { model });
}

export async function sendSignupOtp(email: string, password: string = "", confirmPassword: string = "", userName: string = ""): Promise<any> {
  const res = await fetch(`${BACKEND_URL}/auth/send-signup-otp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password, confirm_password: confirmPassword, user_name: userName }),
  });
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.detail || "Failed to send signup verification code.");
  }
  return res.json();
}

export async function verifySignupOtp(email: string, password: string = "", userName: string = "", otp: string): Promise<{ token: string; avatarUrl?: string; userName?: string }> {
  const res = await fetch(`${BACKEND_URL}/auth/signup-verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password, user_name: userName, otp }),
  });
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.detail || "Invalid or expired verification code.");
  }
  const data = await res.json();
  saveToken(data.access_token, data.email || email, data.avatar_url, data.user_name, data.refresh_token);
  return { token: data.access_token, avatarUrl: data.avatar_url, userName: data.user_name };
}

export async function sendResetCode(email: string): Promise<any> {
  const res = await fetch(`${BACKEND_URL}/auth/send-reset-code`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email }),
  });
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.detail || "Failed to send reset code.");
  }
  return res.json();
}

export async function resetPassword(email: string, resetCode: string, newPassword: string): Promise<any> {
  const res = await fetch(`${BACKEND_URL}/auth/reset-password`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, reset_code: resetCode, new_password: newPassword }),
  });
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.detail || "Failed to reset password.");
  }
  return res.json();
}

export interface UserMemoryItem {
  id: string;
  category: string;
  key: string;
  value: string;
  updated_at?: string;
}

export async function fetchUserMemories(): Promise<UserMemoryItem[]> {
  const res = await apiRequest("/user/memories");
  return Array.isArray(res?.memories) ? res.memories : [];
}

export async function createUserMemory(payload: {
  category: string;
  title: string;
  content: string;
}): Promise<UserMemoryItem> {
  const res = await apiRequest("/user/memories", "POST", payload);
  return res.memory;
}

export async function updateUserMemory(
  memoryId: string,
  payload: { category?: string; title?: string; content?: string }
): Promise<UserMemoryItem> {
  const res = await apiRequest(`/user/memories/${encodeURIComponent(memoryId)}`, "PUT", payload);
  return res.memory;
}

export async function deleteUserMemory(memoryId: string): Promise<void> {
  await apiRequest(`/user/memories/${encodeURIComponent(memoryId)}`, "DELETE");
}

// --- VoxBots & Multi-Agent Swarm API ---

export async function fetchBotsApi() {
  const res = await apiRequest("/bots", "GET");
  return Array.isArray(res?.bots) ? res.bots : [];
}

export async function createBotApi(payload: {
  name: string;
  instructions: string;
  assigned_model?: string | null;
}) {
  const res = await apiRequest("/bots", "POST", payload);
  return res?.bot;
}

export async function updateBotApi(
  botId: string,
  payload: { name?: string; instructions?: string; assigned_model?: string | null }
) {
  const res = await apiRequest(`/bots/${encodeURIComponent(botId)}`, "PUT", payload);
  return res?.bot;
}

export async function deleteBotApi(botId: string) {
  return apiRequest(`/bots/${encodeURIComponent(botId)}`, "DELETE");
}

export async function markBotReadApi(botId: string) {
  return apiRequest(`/bots/${encodeURIComponent(botId)}/read`, "POST", {});
}

function formatClientTimeString(): string {
  const options: Intl.DateTimeFormatOptions = {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  };
  return new Intl.DateTimeFormat("en-US", options).format(new Date()).replace(" at ", ", ");
}

export async function dispatchManagerMissionApi(payload: {
  origin_session_id?: string | null;
  message: string;
  model?: string;
  variant?: string;
  attachments?: any[];
  source?: "home" | "bots";
}) {
  return apiRequest("/bots/mission/start", "POST", {
    ...payload,
    client_time: formatClientTimeString(),
  });
}

export async function cancelManagerMissionApi(missionId: string) {
  return apiRequest(`/bots/mission/${encodeURIComponent(missionId)}/cancel`, "POST", {});
}

export async function sendBotDirectMessageApi(
  botId: string,
  payload: {
    message: string;
    session_id?: string | null;
    new_chat?: boolean;
    model?: string | null;
    variant?: string;
    attachments?: any[];
  }
) {
  return apiRequest(`/bots/${encodeURIComponent(botId)}/message`, "POST", {
    ...payload,
    client_time: formatClientTimeString(),
  });
}

export async function dispatchBotMentionApi(payload: {
  origin_session_id?: string | null;
  target_handles: string[];
  message: string;
  model?: string;
  variant?: string;
  attachments?: any[];
}) {
  return apiRequest("/bots/mention/dispatch", "POST", {
    ...payload,
    client_time: formatClientTimeString(),
  });
}

export async function startVoxKageBackgroundRunApi(
  sessionId: string,
  payload: {
    message: string;
    attachments?: any[];
    model?: string;
    variant?: string;
    plan_mode?: boolean;
    editing_file?: string | null;
    skip_user_log?: boolean;
  }
) {
  return apiRequest(`/sessions/${encodeURIComponent(sessionId)}/run`, "POST", {
    ...payload,
    client_time: formatClientTimeString(),
  });
}

export async function cancelVoxKageRunApi(sessionId: string) {
  return apiRequest(`/sessions/${encodeURIComponent(sessionId)}/cancel`, "POST", {});
}


