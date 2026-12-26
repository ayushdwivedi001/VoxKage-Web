import crypto from "crypto";
import { NextResponse } from "next/server";

export const runtime = "nodejs";

const SYSTEM_CONFIG_USER_ID = "__voxkage_system_config__";
const KILO_COMPLETIONS_URL = "https://api.kilo.ai/api/gateway/chat/completions";
const BACKEND_URL = process.env.NEXT_PUBLIC_BACKEND_URL || "https://shinayush-voxkage-web-backend.hf.space";

let cachedKiloKey: { key: string; ts: number } = { key: "", ts: 0 };
const KEY_CACHE_TTL_MS = 300_000;

function decryptBackendToken(encrypted: string, secretSeed: string): string {
  if (!encrypted || !secretSeed) return "";
  try {
    const tokenEncKey = process.env.TOKEN_ENCRYPTION_KEY;
    const keyBytes = tokenEncKey
      ? (() => {
          try {
            const b = Buffer.from(tokenEncKey, "base64");
            return b.length === 32 ? b : crypto.createHash("sha256").update(tokenEncKey).digest();
          } catch {
            return crypto.createHash("sha256").update(tokenEncKey).digest();
          }
        })()
      : crypto.createHash("sha256").update(secretSeed).digest();

    const raw = Buffer.from(encrypted, "base64");
    const nonce = raw.subarray(0, 12);
    const tag = raw.subarray(raw.length - 16);
    const ciphertext = raw.subarray(12, raw.length - 16);

    const decipher = crypto.createDecipheriv("aes-256-gcm", keyBytes, nonce);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8").trim();
  } catch {
    return "";
  }
}

async function resolveServerKiloKey(): Promise<string> {
  const envKey = (process.env.KILO_API_KEY || "").trim();
  const now = Date.now();

  if (cachedKiloKey.key && now - cachedKiloKey.ts < KEY_CACHE_TTL_MS) {
    return cachedKiloKey.key;
  }

  const supabaseUrl = (process.env.SUPABASE_URL || "").trim();
  const supabaseKey = (process.env.SUPABASE_KEY || "").trim();
  if (supabaseUrl && supabaseKey) {
    try {
      const res = await fetch(
        `${supabaseUrl}/rest/v1/user_settings?user_id=eq.${encodeURIComponent(SYSTEM_CONFIG_USER_ID)}&select=settings_profile`,
        {
          headers: {
            apikey: supabaseKey,
            Authorization: `Bearer ${supabaseKey}`,
          },
          cache: "no-store",
        }
      );
      if (res.ok) {
        const rows = await res.json();
        const enc = rows?.[0]?.settings_profile?.kilo_api_key_enc;
        if (enc) {
          const decrypted = decryptBackendToken(enc, supabaseKey);
          if (decrypted) {
            cachedKiloKey = { key: decrypted, ts: now };
            return decrypted;
          }
        }
      }
    } catch (err) {
      console.warn("Supabase Kilo key lookup failed, falling back to env:", err);
    }
  }

  if (envKey) {
    cachedKiloKey = { key: envKey, ts: now };
    return envKey;
  }

  return "";
}

export async function POST(request: Request) {
  try {
    const authorization = request.headers.get("Authorization");
    if (!authorization) {
      return NextResponse.json({ error: "Missing Authorization header" }, { status: 400 });
    }

    const body = await request.json();
    const kiloKey = await resolveServerKiloKey();

    // Primary path: direct Next.js -> Kilo AI Gateway (zero HF Spaces dependency)
    // Fallback path: authenticated backend proxy if server env vars aren't set yet
    const targetUrl = kiloKey ? KILO_COMPLETIONS_URL : `${BACKEND_URL}/completions/proxy`;
    const targetAuth = kiloKey ? `Bearer ${kiloKey}` : authorization;

    const apiRes = await fetch(targetUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: targetAuth,
      },
      body: JSON.stringify(body),
    });

    if (!apiRes.ok) {
      const errText = await apiRes.text();
      return new Response(
        `data: {"error":{"status":${apiRes.status},"message":${JSON.stringify(errText)}}}\n\n`,
        {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        }
      );
    }

    return new Response(apiRes.body, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
  } catch (error: any) {
    return new Response(
      `data: {"error":{"status":500,"message":${JSON.stringify(error.message || "Local Proxy Exception")}}}\n\n`,
      {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      }
    );
  }
}
