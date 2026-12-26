import os
import time
import json
import httpx
from typing import AsyncGenerator

from database import get_system_kilo_api_key

KILO_API_GATEWAY_URL = "https://api.kilo.ai/api/gateway"
DEFAULT_KILO_FALLBACK_MODEL = "kilo-auto/free"
DEFAULT_KILO_VISION_FALLBACK_MODEL = "nvidia/nemotron-3.5-super-vl:free"

LEGACY_OPENCODE_SLUGS = {
    "deepseek-v4-flash-free",
    "deepseek-flash",
    "deepseek v4 flash",
    "gemini-3.5-flash",
    "gemini 3.5 flash",
    "claude-sonnet-4",
    "claude 4.6 sonnet",
    "mimo-v2.5-free",
    "mimo 2.5 free",
}

_KILO_MODELS_CACHE: dict = {"models": [], "ts": 0.0}
_KILO_MODELS_CACHE_TTL = 300.0  # 5 minutes


def is_legacy_opencode_model(model_key: str) -> bool:
    if not model_key:
        return False
    return model_key.strip().lower() in LEGACY_OPENCODE_SLUGS


def resolve_kilo_key(api_key: str = None) -> str:
    if api_key and api_key.strip():
        return api_key.strip()
    return get_system_kilo_api_key()


async def get_kilo_model_dynamic(model_key: str, api_key: str = None) -> str:
    """
    Dynamically resolves the exact Kilo model ID (api_key) for any user-selected model_key.
    Prioritizes the user's chosen model (by exact ID or display name) and only falls back
    to kilo-auto/free when empty or matching a retired OpenCode slug.
    """
    if not model_key or not model_key.strip():
        return DEFAULT_KILO_FALLBACK_MODEL

    clean_key = model_key.strip()
    if is_legacy_opencode_model(clean_key):
        return DEFAULT_KILO_FALLBACK_MODEL

    if clean_key.lower() in {"auto free", "kilo-auto/free"}:
        return "kilo-auto/free"

    # Dynamically match against cached/live Kilo models (covers both display names & IDs)
    try:
        models = await fetch_kilo_models(api_key)
        clean_lower = clean_key.lower()
        for m in models:
            m_name = (m.get("name") or "").strip()
            m_id = (m.get("api_key") or "").strip()
            if m_id.lower() == clean_lower or m_name.lower() == clean_lower:
                return m_id
    except Exception as e:
        print(f"[-] Dynamic Kilo model lookup notice: {e}")

    # If it already looks like a Kilo gateway ID (contains '/'), preserve it as-is
    if "/" in clean_key:
        return clean_key

    return clean_key


def is_vision_model_dynamic(model_id: str, model_name: str = "") -> bool:
    """
    Dynamically checks if a model supports vision/multimodal payloads
    based on model ID, name, or capability indicators.
    """
    combined = f"{model_id} {model_name}".lower()
    vision_keywords = ["vision", "vl", "multimodal", "omni", "gemini", "claude", "mimo", "gpt-4", "gpt-5", "gpt-6", "pixtral", "image", "media"]
    return any(kw in combined for kw in vision_keywords)


async def fetch_kilo_models(api_key: str = None, force_refresh: bool = False) -> list:
    """
    Fetch available models list from Kilo AI Gateway with 5-minute TTL cache.
    Falls back to the locked Supabase / KILO_API_KEY if api_key is omitted.
    """
    resolved_key = resolve_kilo_key(api_key)
    if not resolved_key:
        return []

    now = time.time()
    if not force_refresh and _KILO_MODELS_CACHE["models"] and (now - _KILO_MODELS_CACHE["ts"]) < _KILO_MODELS_CACHE_TTL:
        return _KILO_MODELS_CACHE["models"]

    headers = {
        "Authorization": f"Bearer {resolved_key}",
        "Accept": "application/json"
    }

    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.get(f"{KILO_API_GATEWAY_URL}/models", headers=headers)
            if resp.status_code == 200:
                data = resp.json().get("data", [])
                models = []
                for m in data:
                    m_id = m.get("id", "")
                    is_free = bool(m.get("isFree", False)) or m_id.endswith(":free") or m_id.endswith("-free")
                    models.append({
                        "name": m.get("name") or m_id,
                        "api_key": m_id,
                        "provider": "kilo",
                        "desc": m.get("description") or ("Free Model" if is_free else "Paid Model"),
                        "isFree": is_free,
                        "requiresUpgrade": not is_free
                    })
                if models:
                    _KILO_MODELS_CACHE["models"] = models
                    _KILO_MODELS_CACHE["ts"] = now
                return models
            else:
                print(f"[-] Kilo API returned status {resp.status_code}: {resp.text[:200]}")
    except Exception as e:
        print(f"[-] Failed to fetch Kilo models: {e}")

    return _KILO_MODELS_CACHE["models"] or []


async def query_kilo_ai(
    prompt: str,
    model_key: str = DEFAULT_KILO_FALLBACK_MODEL,
    image_url: str = None,
    kilo_api_key: str = None,
    system_prompt: str = "You are VoxKage, an advanced agentic AI assistant."
) -> str:
    """
    Executes completions against Kilo AI Gateway supporting both multimodal image payloads and text.
    Prioritizes the requested model_key and only falls back to kilo-auto/free on failure.
    """
    api_key = resolve_kilo_key(kilo_api_key)
    if not api_key:
        raise ValueError("KILO_API_KEY is not configured in Supabase or environment.")

    model_id = await get_kilo_model_dynamic(model_key, api_key=api_key)

    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json"
    }

    use_multimodal = bool(image_url and is_vision_model_dynamic(model_id, model_key))

    if use_multimodal:
        content = [
            {"type": "image_url", "image_url": {"url": image_url}},
            {"type": "text", "text": prompt}
        ]
    elif image_url:
        content = f"Image URL: {image_url}\n{prompt}"
    else:
        content = prompt

    messages = [
        {"role": "system", "content": system_prompt},
        {"role": "user", "content": content}
    ]

    payload = {
        "model": model_id,
        "messages": messages,
        "temperature": 0.3,
        "max_tokens": 512
    }

    async with httpx.AsyncClient(timeout=30.0) as client:
        res = await client.post(f"{KILO_API_GATEWAY_URL}/chat/completions", headers=headers, json=payload)
        if res.status_code == 200:
            data = res.json()
            choice = data.get("choices", [{}])[0]
            msg = choice.get("message", {})
            return msg.get("content") or choice.get("text") or msg.get("reasoning") or ""

        if use_multimodal:
            print(f"[-] Kilo multimodal payload returned {res.status_code}. Retrying with text prompt fallback...")
            fallback_messages = [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": f"Image URL: {image_url}\n{prompt}"}
            ]
            fallback_payload = {**payload, "messages": fallback_messages}
            res_fb = await client.post(f"{KILO_API_GATEWAY_URL}/chat/completions", headers=headers, json=fallback_payload)
            if res_fb.status_code == 200:
                data_fb = res_fb.json()
                choice_fb = data_fb.get("choices", [{}])[0]
                msg_fb = choice_fb.get("message", {})
                return msg_fb.get("content") or choice_fb.get("text") or msg_fb.get("reasoning") or ""

        raise RuntimeError(f"Kilo API returned status {res.status_code}: {res.text[:250]}")


async def stream_kilo_ai(
    payload: dict,
    kilo_api_key: str = None,
    timeout: float = 180.0
) -> AsyncGenerator[dict, None]:
    """
    Streams chat completion deltas directly from Kilo AI Gateway.
    """
    api_key = resolve_kilo_key(kilo_api_key)
    if not api_key:
        yield {"content": "Error: KILO_API_KEY is not configured on backend."}
        return

    headers = {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {api_key}"
    }

    req_body = {
        "model": payload.get("model") or DEFAULT_KILO_FALLBACK_MODEL,
        "messages": payload.get("messages") or [],
        "temperature": payload.get("temperature", 0.7),
        "stream": True
    }
    if payload.get("max_tokens"):
        req_body["max_tokens"] = payload["max_tokens"]
    if payload.get("top_p") is not None:
        req_body["top_p"] = payload["top_p"]
    if payload.get("presence_penalty") is not None:
        req_body["presence_penalty"] = payload["presence_penalty"]
    if payload.get("frequency_penalty") is not None:
        req_body["frequency_penalty"] = payload["frequency_penalty"]
    if payload.get("tools"):
        req_body["tools"] = payload["tools"]
    if payload.get("tool_choice"):
        req_body["tool_choice"] = payload["tool_choice"]

    try:
        async with httpx.AsyncClient(http2=False, timeout=timeout) as client:
            async with client.stream(
                "POST",
                f"{KILO_API_GATEWAY_URL}/chat/completions",
                headers=headers,
                json=req_body
            ) as response:
                if response.status_code != 200:
                    err_text = await response.aread()
                    yield {"content": f"Error: Kilo API returned HTTP {response.status_code}: {err_text.decode('utf-8', errors='ignore')}"}
                    return

                async for line in response.aiter_lines():
                    clean_line = line.strip()
                    if clean_line.startswith("data:"):
                        clean_line = clean_line[5:].strip()
                    if not clean_line:
                        continue
                    if clean_line == "[DONE]":
                        break
                    try:
                        chunk = json.loads(clean_line)
                        choices = chunk.get("choices")
                        if choices:
                            delta = choices[0].get("delta", {})
                            if delta:
                                yield delta
                    except json.JSONDecodeError:
                        continue
    except Exception as e:
        yield {"content": f"Error: Kilo AI request failed: {str(e)}"}
