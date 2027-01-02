import asyncio
import json
import os
import re
import time
import uuid
from contextlib import nullcontext
from datetime import datetime, timezone
from urllib.parse import urlparse
import httpx

from config import manager
from database import (
    cleanup_all_user_temporary_bots,
    cleanup_mission_temporary_bots,
    create_agent_mission,
    create_session,
    create_user_bot,
    ensure_bot_active_session,
    ensure_manager_bot,
    get_agent_mission,
    get_db,
    get_session,
    get_session_messages,
    get_session_workspace,
    get_system_kilo_api_key,
    get_user_bot_by_handle,
    get_user_settings_profile,
    increment_session_exchange_count,
    list_active_user_missions,
    list_user_bots,
    log_message,
    mark_session_has_manager,
    mark_session_participant,
    normalize_bot_handle,
    reset_session_exchange_count,
    save_session_workspace,
    update_agent_mission,
    update_session_name,
    update_user_bot,
)
from kilo_client import (
    DEFAULT_KILO_FALLBACK_MODEL,
    KILO_API_GATEWAY_URL,
    get_kilo_model_dynamic,
)
from memory_engine import recall_user
from prompt_utils import (
    get_manager_system_prompt,
    get_system_prompt,
    get_worker_system_prompt,
    sanitize_history_roles,
)
from tool_schemas import TOOLS_SCHEMA

# Rate-limit & concurrency guardrails for zero-OpEx free architecture
SWARM_LLM_SEMAPHORE = asyncio.Semaphore(4)
MAX_CONCURRENT_MISSION_WORKERS = 8
DEFAULT_MAX_WORKER_STEPS = 18
MAX_INTER_AGENT_EXCHANGES = 20

# Track active mission tasks and live background @VoxKage session streams cleanly
ACTIVE_MISSION_TASKS: dict[str, list[asyncio.Task]] = {}
ACTIVE_SESSION_TASKS: dict[str, asyncio.Task] = {}
ACTIVE_SESSION_STREAMS: dict[str, dict] = {}
MISSION_SYNTHESIS_LOCKS: dict[str, asyncio.Lock] = {}


def _get_synthesis_lock(mission_id: str) -> asyncio.Lock:
    lock = MISSION_SYNTHESIS_LOCKS.get(mission_id)
    if lock is None:
        lock = asyncio.Lock()
        MISSION_SYNTHESIS_LOCKS[mission_id] = lock
    return lock


async def _broadcast_bots_snapshot(user_id: str):
    bots = await asyncio.to_thread(list_user_bots, user_id)
    await manager.broadcast_to_user(user_id, {
        "type": "bots_updated",
        "bots": bots,
    })


async def _broadcast_session_messages(user_id: str, session_id: str):
    msgs = await asyncio.to_thread(get_session_messages, session_id)
    await manager.broadcast_to_user(user_id, {
        "type": "messages_synced",
        "session_id": session_id,
        "messages": msgs,
    })


def _extract_domain(url: str) -> str:
    try:
        host = urlparse(url).netloc.lower()
        return host[4:] if host.startswith("www.") else host
    except Exception:
        return ""


def _new_stream_id(prefix: str) -> str:
    return f"stream-{prefix}-{uuid.uuid4().hex[:10]}"


def _upsert_step(steps_acc: list[dict], step_dict: dict, complete_prior: bool = True) -> dict:
    if complete_prior:
        for s in steps_acc:
            if s.get("id") != step_dict.get("id") and s.get("status") == "pending":
                s["status"] = "success"
    for idx, s in enumerate(steps_acc):
        if s.get("id") == step_dict.get("id"):
            steps_acc[idx] = dict(step_dict)
            return steps_acc[idx]
    steps_acc.append(dict(step_dict))
    return steps_acc[-1]


async def _emit_bot_stream_start(
    user_id: str,
    session_id: str,
    stream_id: str,
    sender_agent: str | None,
    thinking_steps: list[dict] | None = None,
):
    now_ms = int(time.time() * 1000)
    steps_copy = [dict(s) for s in (thinking_steps or [])]
    ACTIVE_SESSION_STREAMS[session_id] = {
        "stream_id": stream_id,
        "sender_agent": sender_agent,
        "thinking_steps": steps_copy,
        "thinking_start": now_ms,
        "content": "",
        "status": "thinking",
    }
    await manager.broadcast_to_user(user_id, {
        "type": "bot_stream_start",
        "session_id": session_id,
        "stream_id": stream_id,
        "sender_agent": sender_agent,
        "thinking_steps": steps_copy,
        "thinking_start": now_ms,
    })


async def _emit_bot_thinking_step(
    user_id: str,
    session_id: str,
    stream_id: str,
    step_dict: dict,
    steps_acc: list[dict],
    sender_agent: str | None = None,
    complete_prior: bool = True,
):
    saved = _upsert_step(steps_acc, step_dict, complete_prior=complete_prior)
    snap = ACTIVE_SESSION_STREAMS.get(session_id)
    if snap and snap.get("stream_id") == stream_id:
        snap["thinking_steps"] = [dict(s) for s in steps_acc]
    await manager.broadcast_to_user(user_id, {
        "type": "bot_thinking_step",
        "session_id": session_id,
        "stream_id": stream_id,
        "sender_agent": sender_agent,
        "step": dict(saved),
    })


async def _emit_bot_stream_delta(
    user_id: str,
    session_id: str,
    stream_id: str,
    delta_text: str,
    sender_agent: str | None = None,
):
    if not delta_text:
        return
    snap = ACTIVE_SESSION_STREAMS.get(session_id)
    if snap and snap.get("stream_id") == stream_id:
        snap["content"] = (snap.get("content") or "") + delta_text
        snap["status"] = "streaming"
    await manager.broadcast_to_user(user_id, {
        "type": "bot_stream_delta",
        "session_id": session_id,
        "stream_id": stream_id,
        "sender_agent": sender_agent,
        "content": delta_text,
    })


async def _emit_bot_stream_reset(
    user_id: str,
    session_id: str,
    stream_id: str,
    sender_agent: str | None = None,
):
    snap = ACTIVE_SESSION_STREAMS.get(session_id)
    if snap and snap.get("stream_id") == stream_id:
        snap["content"] = ""
        snap["status"] = "thinking"
    await manager.broadcast_to_user(user_id, {
        "type": "bot_stream_reset",
        "session_id": session_id,
        "stream_id": stream_id,
        "sender_agent": sender_agent,
    })


async def _emit_bot_stream_done(
    user_id: str,
    session_id: str,
    stream_id: str,
    thinking_duration: float,
    steps_acc: list[dict],
    sender_agent: str | None = None,
    final_content: str | None = None,
    message_id: str | None = None,
):
    for s in steps_acc:
        if s.get("status") == "pending":
            s["status"] = "success"
    snap = ACTIVE_SESSION_STREAMS.get(session_id)
    if snap and snap.get("stream_id") == stream_id:
        ACTIVE_SESSION_STREAMS.pop(session_id, None)
    payload: dict = {
        "type": "bot_stream_done",
        "session_id": session_id,
        "stream_id": stream_id,
        "sender_agent": sender_agent,
        "thinking_duration": round(float(thinking_duration), 2),
        "thinking_steps": [dict(s) for s in steps_acc],
    }
    if final_content is not None:
        payload["content"] = final_content
    if message_id:
        payload["message_id"] = str(message_id)
    await manager.broadcast_to_user(user_id, payload)


async def _emit_bot_message_appended(user_id: str, session_id: str, message_row: dict):
    await manager.broadcast_to_user(user_id, {
        "type": "bot_message_appended",
        "session_id": session_id,
        "message": message_row,
    })


def _split_think_and_visible(raw: str) -> tuple[str, str]:
    """Splits inline <think>/<thinking> blocks and DSML markers from visible reply prose."""
    if not raw:
        return "", ""
    thought_parts: list[str] = []

    def _collect(match):
        inner = (match.group(1) or "").strip()
        if inner:
            thought_parts.append(inner)
        return ""

    cleaned = re.sub(r"<thinking>([\s\S]*?)</thinking>", _collect, raw, flags=re.IGNORECASE)
    cleaned = re.sub(r"<think>([\s\S]*?)</think>", _collect, cleaned, flags=re.IGNORECASE)

    # Handle still-open trailing <think>/<thinking> tag while streaming
    open_match = re.search(r"<thinking?>([\s\S]*)$", cleaned, flags=re.IGNORECASE)
    if open_match:
        tail = (open_match.group(1) or "").strip()
        if tail:
            thought_parts.append(tail)
        cleaned = cleaned[: open_match.start()]

    # Hide partial or full DSML invocation blocks from visible output
    dsml_idx = re.search(r"<[｜|?]{1,2}DSML", cleaned)
    if dsml_idx:
        cleaned = cleaned[: dsml_idx.start()]

    return cleaned, "\n\n".join(thought_parts)


def _step_from_tool_call(tc_id: str, fn: str, args: dict, bot_handle: str) -> dict:
    from agent_loop import get_tool_label

    if fn == "web_search_parallel":
        queries = [str(q) for q in (args.get("queries") or []) if str(q).strip()]
        return {
            "id": tc_id,
            "label": f"Parallel search ({len(queries)} queries)",
            "shortLabel": f"{bot_handle} searching web ({len(queries)} queries)...",
            "status": "pending",
            "type": "search",
            "items": [{"query": q} for q in queries],
        }
    if fn in ("web_search", "web_search_deep"):
        q = str(args.get("query") or "").strip()
        is_deep = fn == "web_search_deep"
        return {
            "id": tc_id,
            "label": f"{'Deep research' if is_deep else 'Search'}: {q}",
            "shortLabel": f"{bot_handle} {'researching' if is_deep else 'searching'}: {q[:60]}...",
            "status": "pending",
            "type": "search",
            "items": [{"query": q}] if q else [],
        }
    if fn == "web_fetch_parallel":
        urls = [str(u) for u in (args.get("urls") or []) if str(u).strip()]
        return {
            "id": tc_id,
            "label": f"Reading {len(urls)} web pages",
            "shortLabel": f"{bot_handle} reading {len(urls)} sources...",
            "status": "pending",
            "type": "fetch",
            "items": [{"url": u, "title": _extract_domain(u) or u, "domain": _extract_domain(u)} for u in urls],
        }
    if fn == "web_fetch":
        u = str(args.get("url") or "").strip()
        dom = _extract_domain(u) or u
        return {
            "id": tc_id,
            "label": f"Reading: {dom}",
            "shortLabel": f"{bot_handle} reading {dom}...",
            "status": "pending",
            "type": "fetch",
            "items": [{"url": u, "title": dom, "domain": dom}] if u else [],
        }
    if fn == "update_my_todos":
        done = args.get("completed_tasks") or []
        return {
            "id": tc_id,
            "label": f"Updated task checklist ({len(done)} completed)" if done else "Initialized task checklist",
            "shortLabel": f"{bot_handle} updating checklist...",
            "status": "pending",
            "type": "tool",
        }
    if fn == "message_peer_bot":
        th = str(args.get("target_handle") or "@Manager")
        return {
            "id": tc_id,
            "label": f"Messaged {th}",
            "shortLabel": f"{bot_handle} messaging {th}...",
            "status": "pending",
            "type": "tool",
            "thoughtText": str(args.get("message") or "")[:300],
        }
    step_type = "mcp" if "__" in fn else ("code" if "code_file" in fn or "preview" in fn else "tool")
    label = get_tool_label(fn, args)
    return {
        "id": tc_id,
        "label": label,
        "shortLabel": f"{bot_handle}: {label}",
        "status": "pending",
        "type": step_type,
        "toolName": fn,
        "args": args if step_type == "mcp" else None,
    }


def _finalize_step_from_tool_result(step_dict: dict, fn: str, out_str: str) -> dict:
    updated = dict(step_dict)
    is_err = bool(out_str and out_str.startswith("Error"))
    items = list(updated.get("items") or [])
    seen_urls = {i.get("url") for i in items if i.get("url")}

    try:
        parsed = json.loads(out_str) if out_str and not is_err else None
        if isinstance(parsed, dict) and parsed.get("status") == "error":
            is_err = True
        rows = parsed if isinstance(parsed, list) else (parsed.get("results") if isinstance(parsed, dict) and isinstance(parsed.get("results"), list) else [])
        for r in rows[:15]:
            if isinstance(r, dict) and (r.get("url") or r.get("title")):
                u = str(r.get("url") or "")
                if u and u in seen_urls:
                    continue
                if u:
                    seen_urls.add(u)
                items.append({
                    "title": str(r.get("title") or _extract_domain(u) or u),
                    "url": u,
                    "domain": _extract_domain(u),
                    "snippet": str(r.get("snippet") or "")[:200],
                })
    except Exception:
        pass

    updated["status"] = "failed" if is_err else "success"
    if items:
        updated["items"] = items
    return updated


async def _broadcast_session_tasks(user_id: str, session_id: str, todos: list):
    formatted = [
        {
            "id": str(t.get("id") or f"task-{i + 1}"),
            "text": str(t.get("text") or ""),
            "status": str(t.get("status") or "pending"),
        }
        for i, t in enumerate(todos or [])
    ]
    await manager.broadcast_to_user(user_id, {
        "type": "session_tasks_updated",
        "session_id": session_id,
        "tasks": formatted,
    })


def _build_todo_list(raw_tasks: list[str], active_idx: int | None = 1) -> list[dict]:
    result = []
    for idx, text in enumerate(raw_tasks or [], start=1):
        clean = str(text or "").strip()
        if not clean:
            continue
        status = "in_progress" if active_idx == idx else "pending"
        result.append({"id": f"todo-{idx}", "text": clean, "status": status})
    return result


def _apply_todo_progress(
    existing_todos: list[dict],
    new_tasks: list[str] | None = None,
    completed_tasks: list[int] | None = None,
    current_task: int | None = None,
) -> list[dict]:
    if new_tasks is not None:
        todos = _build_todo_list(new_tasks, active_idx=current_task or 1)
    else:
        todos = [dict(t) for t in (existing_todos or [])]

    done_set = {int(x) for x in (completed_tasks or []) if isinstance(x, (int, float)) or str(x).isdigit()}
    for idx, t in enumerate(todos, start=1):
        if idx in done_set:
            t["status"] = "completed"
        elif current_task is not None and idx == int(current_task):
            t["status"] = "in_progress"
        elif t.get("status") == "in_progress" and current_task is not None:
            t["status"] = "pending"
    return todos


async def _call_kilo_chat(
    messages: list[dict],
    model_key: str,
    variant: str = "Max",
    tools: list[dict] | None = None,
    user_id: str | None = None,
    timeout: float = 150.0,
    on_token=None,
    on_reasoning=None,
    meta_out: dict | None = None,
    use_semaphore: bool = True,
) -> tuple[str, list[dict]]:
    """
    Executes one completion turn against Kilo AI Gateway (optionally inside SWARM_LLM_SEMAPHORE)
    with HTTP 429 exponential backoff retries, live reasoning/token callbacks, and kilo-auto/free fallback.
    """
    from agent_loop import get_variant_overrides, parse_dsml_tool_calls

    api_key = get_system_kilo_api_key()
    if not api_key:
        raise RuntimeError("KILO_API_KEY is not configured on backend.")

    primary_model_id = await get_kilo_model_dynamic(model_key or "Auto Free", api_key=api_key)
    variant_params = get_variant_overrides(variant)

    strategies = [primary_model_id]
    if primary_model_id != DEFAULT_KILO_FALLBACK_MODEL:
        strategies.append(DEFAULT_KILO_FALLBACK_MODEL)

    last_err = ""
    for target_model in strategies:
        payload: dict = {
            "model": target_model,
            "messages": messages,
            "stream": True,
        }
        payload.update(variant_params)
        if tools:
            payload["tools"] = tools
            payload["tool_choice"] = "auto"

        for attempt in range(3):
            raw_text = ""
            native_reasoning = ""
            tool_calls: list[dict] = []
            got_stream = False
            emitted_visible_len = 0
            last_reasoning_emit = 0.0
            try:
                guard = SWARM_LLM_SEMAPHORE if use_semaphore else nullcontext()
                async with guard:
                    async with httpx.AsyncClient(http2=False, timeout=timeout) as client:
                        async with client.stream(
                            "POST",
                            f"{KILO_API_GATEWAY_URL}/chat/completions",
                            headers={
                                "Content-Type": "application/json",
                                "Authorization": f"Bearer {api_key}",
                            },
                            json=payload,
                        ) as response:
                            if response.status_code == 429:
                                err_bytes = await response.aread()
                                wait_sec = (attempt + 1) * 3
                                last_err = f"HTTP 429: {err_bytes.decode('utf-8', errors='ignore')[:180]}"
                                await asyncio.sleep(wait_sec)
                                continue
                            if response.status_code != 200:
                                err_bytes = await response.aread()
                                last_err = f"HTTP {response.status_code}: {err_bytes.decode('utf-8', errors='ignore')[:200]}"
                                break

                            async for line in response.aiter_lines():
                                clean_line = line.strip()
                                if clean_line.startswith("data:"):
                                    clean_line = clean_line[5:].strip()
                                if not clean_line or clean_line == "[DONE]":
                                    continue
                                try:
                                    chunk = json.loads(clean_line)
                                    choices = chunk.get("choices")
                                    if not choices:
                                        continue
                                    delta = choices[0].get("delta") or {}

                                    r_delta = delta.get("reasoning_content") or delta.get("reasoning") or ""
                                    if r_delta:
                                        native_reasoning += r_delta
                                        got_stream = True

                                    if delta.get("tool_calls"):
                                        got_stream = True
                                        for tc in delta["tool_calls"]:
                                            tc_idx = tc.get("index", 0)
                                            while len(tool_calls) <= tc_idx:
                                                tool_calls.append({
                                                    "id": f"call_{tc_idx}_{len(tool_calls)}",
                                                    "type": "function",
                                                    "function": {"name": "", "arguments": ""},
                                                })
                                            if tc.get("id"):
                                                tool_calls[tc_idx]["id"] = tc["id"]
                                            if tc.get("function", {}).get("name"):
                                                tool_calls[tc_idx]["function"]["name"] = tc["function"]["name"]
                                            if tc.get("function", {}).get("arguments"):
                                                tool_calls[tc_idx]["function"]["arguments"] += tc["function"]["arguments"]

                                    if delta.get("content"):
                                        raw_text += delta["content"]
                                        got_stream = True

                                    visible_now, tag_reasoning = _split_think_and_visible(raw_text)
                                    merged_reasoning = "\n\n".join(
                                        p for p in (native_reasoning.strip(), tag_reasoning.strip()) if p
                                    )

                                    now_ts = time.monotonic()
                                    if on_reasoning and merged_reasoning and (now_ts - last_reasoning_emit) >= 0.35:
                                        last_reasoning_emit = now_ts
                                        await on_reasoning(merged_reasoning)

                                    if on_token and not tool_calls and len(visible_now) > emitted_visible_len:
                                        delta_vis = visible_now[emitted_visible_len:]
                                        emitted_visible_len = len(visible_now)
                                        await on_token(delta_vis)
                                except json.JSONDecodeError:
                                    continue

                if got_stream or raw_text or tool_calls:
                    clean_vis, tag_reasoning = _split_think_and_visible(raw_text)
                    _, dsml = parse_dsml_tool_calls(raw_text)
                    if dsml:
                        tool_calls.extend(dsml)
                    merged_final_r = "\n\n".join(
                        p for p in (native_reasoning.strip(), tag_reasoning.strip()) if p
                    )
                    if on_reasoning and merged_final_r:
                        await on_reasoning(merged_final_r)
                    if on_token and not tool_calls and len(clean_vis) > emitted_visible_len:
                        await on_token(clean_vis[emitted_visible_len:])
                    if meta_out is not None:
                        meta_out["reasoning"] = merged_final_r
                    return clean_vis.strip(), tool_calls
            except Exception as exc:
                last_err = str(exc)
                await asyncio.sleep(1.5)

    raise RuntimeError(f"Kilo AI completion failed across models: {last_err}")


def _build_mcp_context_and_tools(user_id: str, rich: bool = False, skip_tools: bool = False) -> tuple[str, list[dict]]:
    mcp_info = ""
    mcp_tools: list[dict] = []
    try:
        profile = get_user_settings_profile(user_id) or {}
        connections = profile.get("mcp_connections") or {}
        if connections:
            mcp_info = "\n--- ACTIVE MCP CONNECTIONS ---\n"
            for provider, conn in connections.items():
                if provider == "gmail":
                    if rich:
                        mcp_info += (
                            "- Gmail is connected and fully authenticated via OAuth.\n"
                            "  You MUST use the 'gmail__search_threads', 'gmail__get_thread', 'gmail__create_draft', 'gmail__list_drafts', and 'gmail__list_labels' tools to access and manage the user's mailbox.\n"
                            "  Do not claim you cannot access emails, do not ask the user for passwords/credentials, and do not suggest opening a browser/laptop client; execute the tools directly.\n"
                        )
                    else:
                        mcp_info += "- Gmail is connected via OAuth ('gmail__search_threads', 'gmail__get_thread', 'gmail__create_draft', 'gmail__list_drafts').\n"
                    from mcp_servers.gmail.gmail_mcp import GMAIL_TOOLS
                    t_list = GMAIL_TOOLS
                elif provider in ("microsoft_word", "word"):
                    if rich:
                        mcp_info += (
                            "- Microsoft Word (VoxKage Custom MCP) is connected.\n"
                            "  You MUST use 'microsoft_word__create_word_document', 'microsoft_word__edit_word_document', 'microsoft_word__get_word_document', and 'microsoft_word__export_word_document' tools to create, view, edit, and export formatted .docx Word documents.\n"
                            "  Do not claim you cannot create or edit Word documents; call the Microsoft Word tools directly.\n"
                            "  DOCUMENT DESIGN: You have full creative freedom over typography (e.g. 'Georgia', 'Calibri', 'Arial', 'Garamond', 'Times New Roman'), color schemes, structure, and layout. Tables are optional (only include when tabular data is needed).\n"
                            "  MATH FORMULAS: Format all formulas and mathematical symbols in LaTeX notation: use '$$ equation $$' for standalone display equations, and ALWAYS enclose inline math, variables, and table cell equations in single dollar signs like '$E=mc^2$', '$c$', '$\\hbar$', '$i\\hbar\\frac{\\partial}{\\partial t}\\Psi=\\hat{H}\\Psi$'.\n"
                            "  WORKFLOW: After calling create_word_document, ALWAYS call get_word_document with the same doc_id to verify all sections were properly stored, then report to the user exactly what was created.\n"
                            "  Always mention the exact filename (doc_id + '.docx') in your response so the artifact panel can detect and display it.\n"
                        )
                    else:
                        mcp_info += "- Microsoft Word MCP is connected.\n"
                    from word_mcp import WORD_TOOLS
                    t_list = WORD_TOOLS
                else:
                    mcp_info += f"- {provider.title()} is connected.\n"
                    t_list = conn.get("tools") if isinstance(conn.get("tools"), list) and conn["tools"] and isinstance(conn["tools"][0], dict) else []

                if not skip_tools:
                    for t in t_list:
                        mcp_tools.append({
                            "type": "function",
                            "function": {
                                "name": f"{provider}__{t['name']}",
                                "description": f"[{provider.upper()} MCP] {t['description']}",
                                "parameters": t.get("inputSchema") or {"type": "object", "properties": {}},
                            },
                        })
    except Exception as e:
        print(f"[-] Swarm MCP inspection warning: {e}")
    return mcp_info, mcp_tools


PEER_MESSAGE_TOOL = {
    "type": "function",
    "function": {
        "name": "message_peer_bot",
        "description": (
            "Send a direct async message or inquiry to '@VoxKage', '@Manager', or any sibling active bot "
            "(permanent or temporary) in the shared session (subject to strict 20-exchange limit). "
            "Set expect_reply=true when you need the target entity to wake up asynchronously and reply in this thread."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "target_handle": {
                    "type": "string",
                    "description": "Target handle such as '@VoxKage', '@Manager', or a sibling '@BotHandle'.",
                },
                "message": {
                    "type": "string",
                    "description": "Concise coordination message, handoff, or question.",
                },
                "expect_reply": {
                    "type": "boolean",
                    "description": "If true, asynchronously wakes the target agent to answer back in this thread (up to 20 total exchanges).",
                },
            },
            "required": ["target_handle", "message"],
        },
    },
}


MANAGER_ONLY_TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "hire_temporary_bot",
            "description": "Hire a concise temporary specialist worker bot when NO existing idle permanent bot satisfies the sub-task. Use short single-word handles (e.g. 'Deals', 'Specs', 'Analyst') and hire only the minimal number truly needed. Automatically inherits the user's selected chat model.",
            "parameters": {
                "type": "object",
                "properties": {
                    "name": {
                        "type": "string",
                        "description": "Short single-word bot handle (e.g. 'Deals', 'Verifier'). Leading @ is added automatically.",
                    },
                    "instructions": {
                        "type": "string",
                        "description": "Focused, concrete mission instructions telling this worker exactly what to research, produce, and verify.",
                    },
                },
                "required": ["name", "instructions"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "delegate_task",
            "description": "Assign a task with an initial concise todo list to an existing idle permanent bot OR a temporary bot you just hired. Starts the worker asynchronously right away so you can delegate other bots in parallel.",
            "parameters": {
                "type": "object",
                "properties": {
                    "bot_handle": {
                        "type": "string",
                        "description": "Exact bot handle (e.g. '@Researcher' or '@Deals').",
                    },
                    "task_instruction": {
                        "type": "string",
                        "description": "Specific actionable prompt and expected deliverable format for the worker.",
                    },
                    "todo_items": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Short focused checklist of 2 to 5 concrete steps for this bot.",
                    },
                    "depends_on": {
                        "type": "array",
                        "items": {"type": "string"},
                        "description": "Optional sibling worker handles (e.g. ['@Researcher']) whose reports must complete before this bot begins verifying/processing.",
                    },
                },
                "required": ["bot_handle", "task_instruction", "todo_items"],
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "update_bot_todos",
            "description": "Create or tick off @Manager's own live todo checklist for this mission.",
            "parameters": {
                "type": "object",
                "properties": {
                    "tasks": {"type": "array", "items": {"type": "string"}},
                    "completed_tasks": {"type": "array", "items": {"type": "integer"}},
                    "current_task": {"type": "integer"},
                },
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "inspect_bots_status",
            "description": "Inspect real-time live status, step counters, todo lists, and latest outputs of all active and permanent bots.",
            "parameters": {"type": "object", "properties": {}},
        },
    },
    {
        "type": "function",
        "function": {
            "name": "cancel_active_missions",
            "description": "Immediately cancel active background missions, abort running worker loops, delete temporary worker bots, and reset permanent bots back to idle.",
            "parameters": {
                "type": "object",
                "properties": {
                    "mission_id": {
                        "type": "string",
                        "description": "Optional specific mission UUID to cancel. Omit to cancel all currently running missions and clean up all temporary workers.",
                    }
                },
            },
        },
    },
    PEER_MESSAGE_TOOL,
]

LAUNCH_SWARM_MISSION_TOOL = {
    "type": "function",
    "function": {
        "name": "launch_swarm_mission",
        "description": (
            "Dispatch @Manager's full autonomous swarm team inside this chat whenever the user or VoxKage "
            "asks for research, model/product comparisons, benchmarks, live deals, reports, charts, maps, coding, or execution work. "
            "Evaluates existing permanent bots against task specialization/criteria, creates tailored temporary bots when no permanent bot fits, "
            "and coordinates execution asynchronously."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "goal": {
                    "type": "string",
                    "description": "Full detailed mission objective capturing all requested topics, criteria, metrics, charts, and deliverables.",
                }
            },
            "required": ["goal"],
        },
    },
}

MANAGER_CONTROL_TOOLS = [
    t for t in MANAGER_ONLY_TOOLS
    if t["function"]["name"] in ("inspect_bots_status", "cancel_active_missions")
] + [LAUNCH_SWARM_MISSION_TOOL, PEER_MESSAGE_TOOL]


def _build_sources_tag_from_list(sources: list[dict]) -> str | None:
    if not sources:
        return None
    seen: set[str] = set()
    parts: list[str] = []
    for s in sources:
        u = str(s.get("url") or "").strip()
        if not u or u in seen:
            continue
        seen.add(u)
        t_clean = str(s.get("title") or "").replace("|", "-").replace("<", "").replace(">", "").replace('"', "&quot;")
        u_clean = u.replace("|", "%7C").replace('"', "&quot;")
        snip_clean = str(s.get("snippet") or "empty").replace("|", "-").replace("<", "").replace(">", "").replace('"', "&quot;").replace("\n", " ")
        parts.append(f"{t_clean}|{u_clean}|{snip_clean}")
    return f'<Sources data="{"||".join(parts)}" />' if parts else None


def _extract_widget_and_sources_tags(reports: list[str]) -> tuple[list[str], str | None]:
    widget_tags: list[str] = []
    seen_widgets: set[str] = set()
    merged_sources_parts: list[str] = []
    seen_src_urls: set[str] = set()
    widget_pattern = re.compile(r"<(?:Chart|Map|Weather|Timeline)\s+[^>]*?\/>", re.IGNORECASE)
    sources_pattern = re.compile(r'<Sources\s+data="([^"]*)"\s*\/>', re.IGNORECASE)

    for rep in reports:
        if not rep:
            continue
        for w in widget_pattern.findall(rep):
            if w not in seen_widgets:
                seen_widgets.add(w)
                widget_tags.append(w)
        for data_str in sources_pattern.findall(rep):
            for entry in data_str.split("||"):
                fields = entry.split("|")
                if len(fields) >= 2 and fields[1] and fields[1] not in seen_src_urls:
                    seen_src_urls.add(fields[1])
                    merged_sources_parts.append(entry)

    merged_src_tag = f'<Sources data="{"||".join(merged_sources_parts)}" />' if merged_sources_parts else None
    return widget_tags, merged_src_tag


def _strip_embedded_widget_tags(text: str) -> str:
    cleaned = re.sub(r"<(?:Chart|Map|Weather|Timeline|Sources)\b[^>]*?\/>", "", text or "", flags=re.IGNORECASE)
    return cleaned.strip()


def _looks_like_tool_refusal(text: str) -> bool:
    lower = (text or "").lower()
    phrases = (
        "don't have real-time",
        "do not have real-time",
        "don't have internet",
        "do not have internet",
        "cannot access the internet",
        "can't access the internet",
        "no real-time internet",
        "no internet access",
        "unable to browse",
        "cannot browse the live",
        "don't have web search",
    )
    return any(p in lower for p in phrases)


async def cancel_active_missions(
    user_id: str,
    mission_id: str | None = None,
    exclude_mission_id: str | None = None,
    current_origin_session_id: str | None = None,
) -> dict:
    """Cancels active missions (excluding caller task), deletes temporary bots, and clears permanent worker + @Manager todos cleanly."""
    current_task = asyncio.current_task()
    active_missions = await asyncio.to_thread(list_active_user_missions, user_id)
    targets = [
        m for m in active_missions
        if (mission_id is None or m["id"] == mission_id)
        and (exclude_mission_id is None or m["id"] != exclude_mission_id)
    ]

    cancelled_ids: list[str] = []
    session_ids_to_clear: set[str] = set()
    if current_origin_session_id:
        session_ids_to_clear.add(str(current_origin_session_id))
    now_iso = datetime.now(timezone.utc).isoformat()

    for m in targets:
        mid = m["id"]
        cancelled_ids.append(mid)
        if m.get("origin_session_id"):
            session_ids_to_clear.add(str(m["origin_session_id"]))
        for t in ACTIVE_MISSION_TASKS.pop(mid, []):
            if t is not current_task and not t.done():
                t.cancel()
        await asyncio.to_thread(
            update_agent_mission,
            mid,
            {"status": "cancelled", "completed_at": now_iso},
        )

    if mission_id and mission_id != exclude_mission_id and not targets:
        for t in ACTIVE_MISSION_TASKS.pop(mission_id, []):
            if t is not current_task and not t.done():
                t.cancel()
        await asyncio.to_thread(
            update_agent_mission,
            mission_id,
            {"status": "cancelled", "completed_at": now_iso},
        )
        cancelled_ids.append(mission_id)

    mgr = await asyncio.to_thread(ensure_manager_bot, user_id)
    if mgr.get("active_session_id"):
        session_ids_to_clear.add(str(mgr["active_session_id"]))

    if mission_id and mission_id != exclude_mission_id and exclude_mission_id is None:
        cleanup_res = await asyncio.to_thread(cleanup_mission_temporary_bots, user_id, mission_id)
        remaining = await asyncio.to_thread(list_active_user_missions, user_id)
        if not remaining:
            await asyncio.to_thread(
                update_user_bot,
                user_id,
                mgr["id"],
                {"status": "idle", "current_mission_id": None, "step_count": 0, "todos": []},
            )
    else:
        cleanup_res = await asyncio.to_thread(
            cleanup_all_user_temporary_bots,
            user_id,
            reset_permanent=(exclude_mission_id is None),
        )
        # Always wipe stale todos on @Manager (and idle any stuck non-system workers)
        await asyncio.to_thread(update_user_bot, user_id, mgr["id"], {"todos": []})
        if exclude_mission_id is not None:
            all_bots = await asyncio.to_thread(list_user_bots, user_id)
            for b in all_bots:
                if not b.get("is_system") and (b.get("status") == "working" or b.get("todos")):
                    await asyncio.to_thread(
                        update_user_bot,
                        user_id,
                        b["id"],
                        {"status": "idle", "current_mission_id": None, "step_count": 0, "todos": []},
                    )

    for sid in session_ids_to_clear:
        await _broadcast_session_tasks(user_id, sid, [])
        if cancelled_ids:
            await manager.broadcast_to_user(
                user_id,
                {
                    "type": "mission_completed",
                    "session_id": sid,
                    "mission_id": cancelled_ids[0],
                },
            )

    await _broadcast_bots_snapshot(user_id)
    return {
        "status": "cancelled",
        "cancelled_mission_ids": cancelled_ids,
        "deleted_temporary_bots": cleanup_res.get("deleted_handles", []),
        "cleared_todos": True,
    }

WORKER_COORDINATION_TOOLS = [
    {
        "type": "function",
        "function": {
            "name": "update_my_todos",
            "description": "Tick off completed items (1-based) or update your active todo list in real time before moving to your next step.",
            "parameters": {
                "type": "object",
                "properties": {
                    "tasks": {"type": "array", "items": {"type": "string"}},
                    "completed_tasks": {"type": "array", "items": {"type": "integer"}},
                    "current_task": {"type": "integer"},
                },
            },
        },
    },
    PEER_MESSAGE_TOOL,
]


async def _extract_attachments_for_prompt(
    session_id: str,
    attachments: list | None,
    model_key: str,
) -> tuple[str, str]:
    """Returns (extracted_context_header, attachments_xml_block) matching /prepare."""
    if not attachments:
        return "", ""
    enriched_parts: list[str] = []
    xml_parts = ["<attachments>"]
    for att in attachments:
        if not isinstance(att, dict):
            continue
        fn = str(att.get("filename") or "")
        on = str(att.get("original_name") or fn)
        url = str(att.get("url") or "")
        tp = str(att.get("type") or "")
        sz = str(att.get("size") or 0)
        pg = str(att.get("num_pages") or "")
        xml_parts.append(
            f'  <attachment filename="{fn.replace(chr(34), "&quot;")}" '
            f'original_name="{on.replace(chr(34), "&quot;")}" '
            f'url="{url.replace(chr(34), "&quot;")}" '
            f'type="{tp.replace(chr(34), "&quot;")}" '
            f'size="{sz}" num_pages="{pg}" />'
        )
        if fn:
            fpath = os.path.join("uploads", str(session_id), fn)
            if not os.path.exists(fpath):
                fpath = os.path.join("uploads", fn)
            if os.path.exists(fpath):
                try:
                    from rag_parser import extract_text_async
                    extracted = await extract_text_async(fpath, model=model_key)
                    enriched_parts.append(
                        f"--- ATTACHED FILE: {on} ---\n"
                        f"{extracted}\n"
                        f"--------------------------------------"
                    )
                except Exception as extract_err:
                    print(f"Error extracting attachment {fn}: {extract_err}")
    xml_parts.append("</attachments>")
    return "\n\n".join(enriched_parts), "\n".join(xml_parts)


def _sync_code_and_word_fences(
    content: str,
    created_files: dict[str, str],
    deleted_files: list[str],
    tool_results_raw: list[str] | None = None,
) -> str:
    """Upserts created/updated code & Word fences and removes deleted files consistently with /log."""
    updated = content or ""
    for del_name in deleted_files or []:
        if not del_name:
            continue
        pat = re.compile(rf"```[^\n]*\s+{re.escape(del_name)}\r?\n[\s\S]*?```\n*", re.IGNORECASE)
        updated = pat.sub("", updated).strip()

    for fname, fcode in (created_files or {}).items():
        if not fname or not fcode:
            continue
        ext = fname.split(".")[-1].lower() if "." in fname else "txt"
        lang_tag = (
            "html" if ext == "html"
            else "css" if ext == "css"
            else "python" if ext == "py"
            else "javascript" if ext in ("js", "jsx")
            else "typescript" if ext in ("ts", "tsx")
            else ext
        )
        block = f"```{lang_tag} {fname}\n{fcode}\n```"
        existing_pat = re.compile(rf"```{re.escape(lang_tag)}\s+{re.escape(fname)}\r?\n[\s\S]*?```")
        if existing_pat.search(updated):
            updated = existing_pat.sub(lambda _: block, updated, count=1)
        else:
            updated = (updated.rstrip() + f"\n\n{block}").strip()

    for raw_res in tool_results_raw or []:
        try:
            parsed = json.loads(raw_res or "{}")
            art = parsed.get("artifact") if isinstance(parsed, dict) else None
            if art and art.get("type") == "word" and art.get("name") and art.get("content"):
                wname = str(art["name"])
                wcontent = str(art["content"])
                wblock = f"```word {wname}\n{wcontent}\n```"
                wpat = re.compile(rf"```word\s+{re.escape(wname)}\r?\n[\s\S]*?```")
                if wpat.search(updated):
                    updated = wpat.sub(lambda _: wblock, updated, count=1)
                else:
                    updated = (updated.rstrip() + f"\n\n{wblock}").strip()
        except Exception:
            pass
    return updated


async def build_voxkage_turn_payload(
    session_id: str,
    user_id: str,
    query: str,
    attachments: list | None = None,
    model: str = "Auto Free",
    variant: str = "Max",
    skip_tools: bool = False,
    plan_mode: bool = False,
    editing_file: str | None = None,
    target_agent: str | None = None,
    client_time: str | None = None,
    log_user_msg: bool = True,
) -> dict:
    """Shared context/prompt/tool builder used by both /prepare and durable background @VoxKage runs."""
    from agent_loop import get_variant_overrides

    clean_query = (query or "").strip()
    raw_target = (target_agent or "").strip().lstrip("@").lower()
    if raw_target == "manager" or re.search(r"(?:^|[\s\u00A0])@Manager\b", clean_query, re.IGNORECASE):
        responding_agent = "@Manager"
    else:
        responding_agent = None

    ctx_header, xml_block = await _extract_attachments_for_prompt(session_id, attachments or [], model)
    model_query = f"{ctx_header}\n\nUser Question:\n{clean_query}" if ctx_header else clean_query
    db_content = f"{clean_query}\n\n{xml_block}" if xml_block else clean_query

    messages_history, soul_context, workspace, mcp_bundle = await asyncio.gather(
        asyncio.to_thread(get_session_messages, session_id),
        asyncio.to_thread(recall_user, user_id, ""),
        asyncio.to_thread(get_session_workspace, session_id, user_id),
        asyncio.to_thread(_build_mcp_context_and_tools, user_id, True, skip_tools),
    )
    mcp_info, mcp_tools = mcp_bundle

    if log_user_msg:
        await asyncio.to_thread(log_message, session_id, "user", db_content)
        await asyncio.to_thread(reset_session_exchange_count, session_id, user_id)
    if responding_agent == "@Manager":
        await asyncio.to_thread(mark_session_has_manager, session_id, user_id)

    current_time_str = client_time or datetime.now().strftime("%A, %B %d, %Y, %I:%M:%S %p")
    system_prompt = get_manager_system_prompt() if responding_agent == "@Manager" else get_system_prompt()

    ws_files = (workspace or {}).get("files") or {}
    workspace_context = ""
    if ws_files or editing_file:
        ws_lines = ["\n--- LOCKED SESSION CODEBASE WORKSPACE ---"]
        if ws_files:
            ws_lines.append("These files are permanently saved in this chat session. Use list_code_files / read_code_file / search_code_files / update_code_file / rename_code_file / delete_code_file instead of recreating them:")
            for fn, meta in ws_files.items():
                code_str = meta.get("code") or ""
                line_count = len(code_str.splitlines())
                ver = meta.get("version", 1)
                v_syntax = "syntax-ok" if meta.get("verified") else "unverified"
                v_runtime = "preview-ok" if meta.get("runtime_verified") else "preview-pending"
                ws_lines.append(f"- {fn} ({line_count} lines, v{ver}, {v_syntax}, {v_runtime})")
        else:
            ws_lines.append("Workspace currently has no files yet.")
        if editing_file:
            ws_lines.append(f"ACTIVE EDIT TARGET SELECTED BY USER: {editing_file}. Modify this file (and any linked CSS/JS files cleanly), then verify syntax & preview before finishing.")
        workspace_context = "\n".join(ws_lines) + "\n"

    system_prompt += (
        f"\n\n--- DYNAMIC SESSION CONTEXT ---\n"
        f"The current local date and time is {current_time_str}. Use this exact timestamp when answering any queries. Never guess the time.\n"
        f"{workspace_context}"
        f"{mcp_info}"
        f"--- USER SOUL PROFILE MEMORIES ---\n{soul_context}\n\n"
    )

    if plan_mode:
        system_prompt += (
            "\n\n--- PLAN MODE ACTIVE ---\n"
            "The user has selected PLAN MODE. Your response MUST be a clear, comprehensive implementation plan only.\n\n"
            "STRICT RULES FOR PLAN GENERATION:\n"
            "1. RESEARCH QUERIES: Do NOT execute web_search, web_fetch, or external search tools during plan generation. Outline what topics, search queries, and tools VoxKage will use during the execution phase instead.\n"
            "2. EXISTING CODE QUERIES: You MAY inspect/read existing files to analyze codebase structure, but do NOT edit, write, or modify any files during plan generation.\n"
            "3. FRESH PROJECT / FEATURE IDEAS: Outline the full architecture, file structure, component hierarchy, tech stack, and step-by-step build strategy.\n\n"
            "MANDATORY FORMAT:\n"
            "- Wrap your ENTIRE plan output inside <plan title=\"Display Title of the Plan\">...</plan> XML tags.\n"
            "- Inside <plan>, use clean Markdown: ## Headings, ### Subheadings, bullet lists, numbered steps, and formatted markdown tables.\n"
            "- Do NOT output <task_list> tags during Plan Mode. (Task lists are created when the user clicks Proceed in Work Mode).\n"
            "Never skip the <plan title=\"...\"> tags.\n"
        )
    else:
        system_prompt += (
            "\n\n--- WORK MODE ACTIVE ---\n"
            "You are in WORK MODE. Execute tasks directly using tool calls and clear answers.\n"
            "Do NOT output <plan> or implementation plan tags in Work Mode.\n"
            "If the user message begins with [PROCEED: ...] or asks to create or execute a todo list:\n"
            "1. Output a concise <task_list> block at the beginning of your first response (or call 'update_task_list' with 'tasks'):\n"
            "   <task_list>\n"
            "   - [ ] Task 1: Concise summary\n"
            "   - [ ] Task 2: Concise summary\n"
            "   - [ ] Task 3: Concise summary\n"
            "   </task_list>\n"
            "2. As you finish each task or phase, call 'update_task_list(completed_tasks=[...], current_task=...)' with the 1-based task numbers just completed so the live todo list ticks off in real time before you move to the next task.\n"
            "3. Before delivering your final summary, call 'update_task_list' marking all remaining tasks completed.\n"
        )

    messages = [{"role": "system", "content": system_prompt}]
    hist_slice = messages_history
    if not log_user_msg and hist_slice and hist_slice[-1].get("role") == "user":
        last_u = (hist_slice[-1].get("content") or "").strip()
        if clean_query and last_u.startswith(clean_query[:60]):
            hist_slice = hist_slice[:-1]

    formatted_history = [
        {"role": m["role"], "content": m["content"], "sender_agent": m.get("sender_agent")}
        for m in hist_slice
    ]
    for m in sanitize_history_roles(formatted_history, responding_agent=responding_agent):
        messages.append({"role": m["role"], "content": m["content"]})
    messages.append({"role": "user", "content": model_query})

    model_id = await get_kilo_model_dynamic(model)
    tools_list = None if skip_tools else (TOOLS_SCHEMA + [PEER_MESSAGE_TOOL] + mcp_tools)
    return {
        "model": model_id,
        "messages": messages,
        "tools": tools_list,
        "variant_overrides": get_variant_overrides(variant),
        "responding_agent": responding_agent,
        "workspace": workspace,
        "db_content": db_content,
    }


async def _handle_inter_agent_message(
    user_id: str,
    sender_handle: str,
    target_handle: str,
    peer_msg: str,
    expect_reply: bool = False,
    session_id: str | None = None,
    origin_session_id: str | None = None,
    mission_id: str | None = None,
    model_choice: str = "Auto Free",
    variant: str = "Max",
    depth: int = 0,
) -> dict:
    """Routes inter-agent messages (@VoxKage, @Manager, or sibling @Bots) with strict 20-exchange cap & async wakeups."""
    clean_msg = (peer_msg or "").strip()
    if not clean_msg:
        return {"status": "error", "error": "Message cannot be empty."}

    target_h = normalize_bot_handle(target_handle or "@Manager")
    if depth >= MAX_INTER_AGENT_EXCHANGES:
        return {
            "status": "limit_reached",
            "error": f"Inter-agent exchange cap ({MAX_INTER_AGENT_EXCHANGES} messages) reached. Finalize your findings now.",
        }

    thread_sid = origin_session_id or session_id
    ex_count = 0
    if mission_id:
        mission_doc = await asyncio.to_thread(get_agent_mission, mission_id)
        ex_count = int((mission_doc or {}).get("exchange_count") or 0)
        max_ex = int((mission_doc or {}).get("max_exchanges") or MAX_INTER_AGENT_EXCHANGES)
        if ex_count >= max_ex:
            return {
                "status": "limit_reached",
                "error": f"Inter-agent exchange cap ({max_ex} messages) reached. Finalize your findings immediately.",
            }
        ex_count += 1
        await asyncio.to_thread(update_agent_mission, mission_id, {"exchange_count": ex_count})
    elif thread_sid:
        ex_count = await asyncio.to_thread(increment_session_exchange_count, thread_sid, user_id)
        if ex_count > MAX_INTER_AGENT_EXCHANGES:
            return {
                "status": "limit_reached",
                "error": f"Inter-agent exchange cap ({MAX_INTER_AGENT_EXCHANGES} messages) reached. Wrap up immediately without pinging further.",
            }

    remaining = max(0, MAX_INTER_AGENT_EXCHANGES - ex_count)
    target_lower = target_h.lstrip("@").lower()
    wake_started = False

    if target_lower == "voxkage":
        target_thread = thread_sid
        if target_thread:
            if expect_reply:
                handoff_row = await asyncio.to_thread(
                    log_message,
                    target_thread,
                    "assistant",
                    f"@VoxKage — {clean_msg}",
                    None if sender_handle.lower() == "@voxkage" else sender_handle,
                )
                await _emit_bot_message_appended(user_id, target_thread, handoff_row)
                task = asyncio.create_task(
                    run_voxkage_background_turn(
                        user_id=user_id,
                        session_id=target_thread,
                        user_message=f"[Message from {sender_handle}]: {clean_msg}",
                        model_override=model_choice,
                        variant=variant,
                        skip_user_log=True,
                        depth=depth + 1,
                    )
                )
                ACTIVE_SESSION_TASKS[target_thread] = task
                wake_started = True
            elif session_id != target_thread:
                row = await asyncio.to_thread(
                    log_message,
                    target_thread,
                    "assistant",
                    f"[{sender_handle} -> @VoxKage]:\n{clean_msg}",
                    None if sender_handle.lower() == "@voxkage" else sender_handle,
                )
                await _emit_bot_message_appended(user_id, target_thread, row)
        return {
            "status": "delivered",
            "target": "@VoxKage",
            "woke_target": wake_started,
            "exchange_count": ex_count,
            "remaining": remaining,
        }

    if target_lower == "manager":
        target_thread = thread_sid
        if target_thread:
            await asyncio.to_thread(mark_session_has_manager, target_thread, user_id)
            if expect_reply:
                handoff_row = await asyncio.to_thread(
                    log_message,
                    target_thread,
                    "assistant",
                    f"@Manager — {clean_msg}",
                    None if sender_handle.lower() == "@voxkage" else sender_handle,
                )
                await _emit_bot_message_appended(user_id, target_thread, handoff_row)
                asyncio.create_task(
                    run_manager_peer_turn(
                        user_id=user_id,
                        session_id=target_thread,
                        prompt=f"[Message from {sender_handle}]: {clean_msg}",
                        model_override=model_choice,
                        variant=variant,
                        depth=depth + 1,
                    )
                )
                wake_started = True
            else:
                mgr_bot = await asyncio.to_thread(ensure_manager_bot, user_id)
                mgr_sid = await asyncio.to_thread(ensure_bot_active_session, user_id, mgr_bot, "@Manager Direct Chat")
                if mgr_sid and mgr_sid != session_id:
                    await asyncio.to_thread(
                        log_message,
                        mgr_sid,
                        "assistant",
                        f"[Message from {sender_handle}]:\n{clean_msg}",
                        None if sender_handle.lower() == "@voxkage" else sender_handle,
                    )
                    await _broadcast_session_messages(user_id, mgr_sid)
        return {
            "status": "delivered",
            "target": "@Manager",
            "woke_target": wake_started,
            "exchange_count": ex_count,
            "remaining": remaining,
        }

    peer_bot = await asyncio.to_thread(get_user_bot_by_handle, user_id, target_h)
    if not peer_bot:
        return {"status": "error", "error": f"Bot {target_h} does not exist."}

    if expect_reply:
        if peer_bot.get("status") == "working":
            return {"status": "busy", "error": f"{peer_bot['handle']} is currently busy working."}
        target_thread = thread_sid or await asyncio.to_thread(ensure_bot_active_session, user_id, peer_bot, f"{peer_bot['handle']} Workspace")
        if target_thread:
            await asyncio.to_thread(mark_session_participant, target_thread, user_id, peer_bot["handle"])
            handoff_row = await asyncio.to_thread(
                log_message,
                target_thread,
                "assistant",
                f"{peer_bot['handle']} — {clean_msg}",
                None if sender_handle.lower() == "@voxkage" else sender_handle,
            )
            await _emit_bot_message_appended(user_id, target_thread, handoff_row)
            asyncio.create_task(
                run_direct_bot_reply(
                    user_id=user_id,
                    bot_id=peer_bot["id"],
                    user_message=f"[Message from {sender_handle}]: {clean_msg}",
                    model_override=peer_bot.get("assigned_model") or model_choice,
                    variant=variant,
                    session_id=target_thread,
                    origin_session_id=origin_session_id,
                    skip_user_log=True,
                    depth=depth + 1,
                )
            )
            wake_started = True
    elif peer_bot.get("active_session_id"):
        peer_sid = await asyncio.to_thread(ensure_bot_active_session, user_id, peer_bot, f"{peer_bot['handle']} Workspace")
        await asyncio.to_thread(
            log_message,
            peer_sid,
            "assistant",
            f"[Message from {sender_handle}]:\n{clean_msg}",
            None if sender_handle.lower() == "@voxkage" else sender_handle,
        )
        await _broadcast_session_messages(user_id, peer_sid)

    return {
        "status": "delivered",
        "target": peer_bot["handle"],
        "woke_target": wake_started,
        "exchange_count": ex_count,
        "remaining": remaining,
    }


async def _send_offline_gmail_report(user_id: str, mission_goal: str, report_text: str):
    try:
        from scheduler import refresh_gmail_token, send_email_direct

        access_token = await refresh_gmail_token(user_id)
        gmail_address = user_id
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                prof = await client.get(
                    "https://gmail.googleapis.com/gmail/v1/users/me/profile",
                    headers={"Authorization": f"Bearer {access_token}"},
                )
                if prof.status_code == 200:
                    gmail_address = prof.json().get("emailAddress") or user_id
        except Exception:
            pass

        short_goal = (mission_goal[:55] + "...") if len(mission_goal) > 55 else mission_goal
        subject = f"VoxKage @Manager Completed: {short_goal}"
        body_html = (
            f"<h2>@Manager Mission Complete</h2>"
            f"<p><strong>Task:</strong> {mission_goal}</p>"
            f"<hr/><div>{report_text.replace(chr(10), '<br/>')}</div>"
        )
        await send_email_direct(gmail_address, subject, body_html, access_token)
        print(f"[+] [@Manager] Offline Gmail briefing sent to {gmail_address}.")
    except Exception as mail_err:
        print(f"[-] [@Manager] Offline Gmail notification skipped/failed: {mail_err}")


async def _increment_unread_if_not_viewing(user_id: str, bot: dict, origin_session_id: str | None = None):
    bot_id = bot.get("id")
    if not bot_id:
        return
    viewing_bot = manager.is_user_viewing_bot(user_id, bot_id)
    viewing_origin = bool(origin_session_id and manager.is_user_viewing_session(user_id, origin_session_id))
    if viewing_bot or viewing_origin:
        if bot.get("unread_count", 0) != 0:
            await asyncio.to_thread(update_user_bot, user_id, bot_id, {"unread_count": 0})
            await _broadcast_bots_snapshot(user_id)
        return

    new_count = int(bot.get("unread_count") or 0) + 1
    await asyncio.to_thread(update_user_bot, user_id, bot_id, {"unread_count": new_count})
    await _broadcast_bots_snapshot(user_id)


async def finalize_mission_synthesis(user_id: str, mission_id: str):
    """Runs @Manager final synthesis once all mission workers finish, notifies user, and deletes temporary bots."""
    lock = _get_synthesis_lock(mission_id)
    async with lock:
        mission = await asyncio.to_thread(get_agent_mission, mission_id)
        if not mission or mission.get("status") != "running":
            return

        worker_handles = mission.get("worker_handles") or []
        worker_results = mission.get("worker_results") or {}
        if worker_handles and any(h not in worker_results for h in worker_handles):
            return

        await asyncio.to_thread(update_agent_mission, mission_id, {"status": "synthesizing"})
        manager_bot = await asyncio.to_thread(ensure_manager_bot, user_id)
        origin_session_id = str(mission["origin_session_id"])

        synth_start = time.monotonic()
        synth_stream_id = _new_stream_id("mgr-synth")
        synth_steps: list[dict] = []

        await _emit_bot_stream_start(user_id, origin_session_id, synth_stream_id, "@Manager", synth_steps)
        await manager.broadcast_to_user(user_id, {
            "type": "hud_log",
            "session_id": origin_session_id,
            "content": "@Manager compiling verified worker reports...",
        })

        compiled_sections = []
        raw_worker_outputs: list[str] = []
        for idx, h in enumerate(worker_handles, start=1):
            res = worker_results.get(h, "No report returned.")
            raw_worker_outputs.append(res)
            res_for_context = _strip_embedded_widget_tags(res)
            compiled_sections.append(f"### Report from {h}\n{res_for_context}")
            await _emit_bot_thinking_step(
                user_id,
                origin_session_id,
                synth_stream_id,
                {
                    "id": f"{synth_stream_id}-recv-{idx}",
                    "label": f"Reviewed report from {h}",
                    "shortLabel": f"@Manager reviewing {h}'s findings...",
                    "type": "system",
                    "status": "success",
                    "thoughtText": (res_for_context[:420] + "...") if len(res_for_context) > 420 else res_for_context,
                },
                synth_steps,
                sender_agent="@Manager",
            )

        collected_widgets, collected_sources_tag = _extract_widget_and_sources_tags(raw_worker_outputs)
        reports_blob = "\n\n".join(compiled_sections)
        soul_context = await asyncio.to_thread(recall_user, user_id, "")
        synth_messages = [
            {
                "role": "system",
                "content": (
                    f"{get_manager_system_prompt()}\n\n"
                    f"--- USER SOUL PROFILE MEMORIES ---\n{soul_context}\n\n"
                    "All assigned worker bots have completed their work and reported back.\n"
                    "Synthesize one crisp, verified, well-structured final response directly answering the user's request.\n"
                    "Present clean facts, tables/lists, prices, dates, or caveats clearly. Credit worker contributions succinctly without repeating raw tool noise."
                ),
            },
            {
                "role": "user",
                "content": (
                    f"Original User Request:\n{mission['goal']}\n\n"
                    f"Collected Worker Reports:\n{reports_blob}\n\n"
                    "Deliver the final verified executive answer now."
                ),
            },
        ]

        await _emit_bot_thinking_step(
            user_id,
            origin_session_id,
            synth_stream_id,
            {
                "id": f"{synth_stream_id}-synth",
                "label": "Synthesizing verified executive report",
                "shortLabel": "@Manager is preparing final report...",
                "type": "thought",
                "status": "pending",
            },
            synth_steps,
            sender_agent="@Manager",
        )

        async def _on_synth_reasoning(r_text: str):
            await _emit_bot_thinking_step(
                user_id,
                origin_session_id,
                synth_stream_id,
                {
                    "id": f"{synth_stream_id}-synth",
                    "label": "Synthesizing verified executive report",
                    "shortLabel": "@Manager is reasoning...",
                    "type": "thought",
                    "status": "pending",
                    "thoughtText": r_text[-1200:] if len(r_text) > 1200 else r_text,
                },
                synth_steps,
                sender_agent="@Manager",
                complete_prior=False,
            )

        async def _on_synth_token(delta_t: str):
            await _emit_bot_stream_delta(user_id, origin_session_id, synth_stream_id, delta_t, "@Manager")

        try:
            final_text, _ = await _call_kilo_chat(
                messages=synth_messages,
                model_key=mission.get("user_selected_model") or "Auto Free",
                variant=mission.get("user_selected_variant") or "Max",
                tools=None,
                user_id=user_id,
                on_token=_on_synth_token,
                on_reasoning=_on_synth_reasoning,
            )
        except Exception as err:
            final_text = (
                f"Mission synthesis encountered an upstream issue ({err}), so here are the collected worker reports:\n\n"
                f"{reports_blob}"
            )
            await _emit_bot_stream_delta(user_id, origin_session_id, synth_stream_id, final_text, "@Manager")

        synth_dur = max(0.3, round(time.monotonic() - synth_start, 2))
        for s in synth_steps:
            if s.get("status") == "pending":
                s["status"] = "success"

        # Forward verified worker charts/maps/widgets & merged web Sources cleanly onto @Manager's final message
        extra_blocks: list[str] = []
        for w_tag in collected_widgets:
            w_prefix = w_tag.split(" ", 1)[0]
            if w_prefix not in final_text:
                extra_blocks.append(w_tag)
        if collected_sources_tag and "<Sources" not in final_text:
            extra_blocks.append(collected_sources_tag)
        if extra_blocks:
            tag_suffix = "\n\n" + "\n\n".join(extra_blocks)
            final_text = final_text.rstrip() + tag_suffix
            await _emit_bot_stream_delta(user_id, origin_session_id, synth_stream_id, tag_suffix, "@Manager")

        # Clean up temporary bots + free permanent bots + mark @Manager idle & all todos completed
        await asyncio.to_thread(cleanup_mission_temporary_bots, user_id, mission_id)

        mgr_todos = [dict(t, status="completed") for t in (manager_bot.get("todos") or [])]
        await asyncio.to_thread(
            update_user_bot,
            user_id,
            manager_bot["id"],
            {
                "status": "idle",
                "current_mission_id": None,
                "step_count": 0,
                "todos": mgr_todos,
            },
        )
        synth_row = await asyncio.to_thread(
            log_message,
            origin_session_id,
            "assistant",
            final_text,
            "@Manager",
            synth_steps,
            synth_dur,
        )
        await asyncio.to_thread(
            update_agent_mission,
            mission_id,
            {
                "status": "completed",
                "completed_at": datetime.now(timezone.utc).isoformat(),
            },
        )

        # Finalize stream, sync DB state & notify
        await _emit_bot_stream_done(user_id, origin_session_id, synth_stream_id, synth_dur, synth_steps, "@Manager", final_text, message_id=(synth_row or {}).get("id"))
        await _broadcast_session_tasks(user_id, origin_session_id, mgr_todos)
        await _broadcast_session_messages(user_id, origin_session_id)
        await manager.broadcast_to_user(user_id, {"type": "tool_success", "session_id": origin_session_id})
        await manager.broadcast_to_user(user_id, {
            "type": "mission_completed",
            "mission_id": mission_id,
            "session_id": origin_session_id,
        })

        fresh_mgr = await asyncio.to_thread(ensure_manager_bot, user_id)
        await _increment_unread_if_not_viewing(user_id, fresh_mgr, origin_session_id=origin_session_id)

        if not manager.is_user_online(user_id):
            await _send_offline_gmail_report(user_id, mission["goal"], final_text)

        await _broadcast_bots_snapshot(user_id)
        ACTIVE_MISSION_TASKS.pop(mission_id, None)


async def _run_worker_agent_loop(
    user_id: str,
    mission_id: str,
    bot_id: str,
    bot_handle: str,
    task_instruction: str,
    user_selected_model: str,
    user_selected_variant: str,
    depends_on: list[str] | None = None,
    dependency_events: dict[str, asyncio.Event] | None = None,
    worker_done_event: asyncio.Event | None = None,
    origin_session_id: str | None = None,
    downstream_handles: list[str] | None = None,
):
    """Executes one worker bot asynchronously in background with a strict step limit (<= 18)."""
    from agent_loop import execute_tool_call_v2

    worker_start = time.monotonic()
    worker_stream_id = _new_stream_id(f"worker-{bot_handle.lstrip('@')}")
    worker_steps: list[dict] = []

    try:
        bot = await asyncio.to_thread(get_user_bot_by_handle, user_id, bot_handle)
        if not bot:
            return

        worker_session_id = await asyncio.to_thread(
            ensure_bot_active_session, user_id, bot, f"{bot_handle} Task"
        )

        await _emit_bot_stream_start(user_id, worker_session_id, worker_stream_id, bot_handle, worker_steps)

        model_choice = (
            bot.get("assigned_model")
            if bot.get("lifecycle") == "permanent" and bot.get("assigned_model")
            else user_selected_model
        )
        max_steps = int(bot.get("max_steps") or DEFAULT_MAX_WORKER_STEPS)
        soul_context = await asyncio.to_thread(recall_user, user_id, "")
        mcp_info, mcp_tools = await asyncio.to_thread(_build_mcp_context_and_tools, user_id)

        current_todos = bot.get("todos") or []
        todo_preview = json.dumps(current_todos)

        worker_sys = (
            f"{get_worker_system_prompt(bot_handle, bot.get('instructions') or '', max_steps=max_steps)}\n\n"
            f"Current Assigned Todo List: {todo_preview}\n"
            f"{mcp_info}\n"
            f"--- USER SOUL PROFILE MEMORIES ---\n{soul_context}\n"
        )

        messages: list[dict] = [
            {"role": "system", "content": worker_sys},
            {"role": "user", "content": task_instruction},
        ]

        # Wait on upstream teammates if declared via depends_on
        clean_deps = [normalize_bot_handle(d) for d in (depends_on or []) if normalize_bot_handle(d) != bot_handle]
        wait_targets = [dependency_events[d].wait() for d in clean_deps if dependency_events and d in dependency_events]
        if wait_targets:
            wait_step_id = f"{worker_stream_id}-wait"
            await _emit_bot_thinking_step(
                user_id,
                worker_session_id,
                worker_stream_id,
                {
                    "id": wait_step_id,
                    "label": f"Waiting for {', '.join(clean_deps)}",
                    "shortLabel": f"{bot_handle} standing by for {', '.join(clean_deps)}...",
                    "type": "thought",
                    "status": "pending",
                    "thoughtText": f"Waiting for upstream deliverables from {', '.join(clean_deps)} before auditing.",
                },
                worker_steps,
                sender_agent=bot_handle,
            )
            if origin_session_id:
                await manager.broadcast_to_user(user_id, {
                    "type": "hud_log",
                    "session_id": origin_session_id,
                    "content": f"{bot_handle} standing by for {', '.join(clean_deps)}...",
                })
            try:
                await asyncio.wait_for(asyncio.gather(*wait_targets), timeout=420.0)
            except asyncio.TimeoutError:
                pass

            m_doc_up = await asyncio.to_thread(get_agent_mission, mission_id)
            up_results = (m_doc_up or {}).get("worker_results") or {}
            up_sections = [f"### Report from {d}\n{up_results.get(d, 'No report produced.')}" for d in clean_deps if d in up_results]
            if up_sections:
                messages.append({
                    "role": "user",
                    "content": (
                        "[UPSTREAM TEAM REPORTS READY — VERIFY, COMPARE, OR BUILD ON THESE]:\n\n"
                        + "\n\n".join(up_sections)
                    ),
                })
            await _emit_bot_thinking_step(
                user_id,
                worker_session_id,
                worker_stream_id,
                {
                    "id": wait_step_id,
                    "label": f"Received upstream output from {', '.join(clean_deps)}",
                    "shortLabel": f"{bot_handle} starting verification...",
                    "type": "system",
                    "status": "success",
                    "thoughtText": f"Received completed reports from {', '.join(clean_deps)}.",
                },
                worker_steps,
                sender_agent=bot_handle,
            )

        all_tools = TOOLS_SCHEMA + WORKER_COORDINATION_TOOLS + mcp_tools
        tool_context = {
            "web_search_called": False,
            "consulted_sources": [],
            "map_tag": None,
            "weather_tag": None,
            "chart_tag": None,
            "timeline_tag": None,
            "workspace": {"files": {}, "deleted": []},
            "_workspace_lock": asyncio.Lock(),
        }

        final_report = ""
        streamed_final_in_worker = False
        refusal_retried = False

        for step in range(1, max_steps + 1):
            await asyncio.to_thread(
                update_user_bot,
                user_id,
                bot["id"],
                {"step_count": step, "status": "working"},
            )
            await _broadcast_bots_snapshot(user_id)

            if step == max_steps - 3:
                messages.append({
                    "role": "user",
                    "content": f"[SYSTEM NOTICE: Step {step}/{max_steps}. Wrap up open research now and prepare your final report to @Manager.]",
                })

            allow_tools = all_tools if step < max_steps else None
            if step == max_steps:
                messages.append({
                    "role": "user",
                    "content": f"[HARD STEP LIMIT REACHED ({step}/{max_steps}): Do NOT call any more tools. Deliver your exact verified findings and concise conclusion to @Manager right now.]",
                })

            think_step_id = f"{worker_stream_id}-think-{step}"

            async def _on_worker_reasoning(r_text: str, sid: str = think_step_id, s_num: int = step):
                await _emit_bot_thinking_step(
                    user_id,
                    worker_session_id,
                    worker_stream_id,
                    {
                        "id": sid,
                        "label": f"Reasoning & Strategy (Step {s_num})",
                        "shortLabel": f"{bot_handle} is thinking (Step {s_num})...",
                        "type": "thought",
                        "status": "pending",
                        "thoughtText": r_text[-1200:] if len(r_text) > 1200 else r_text,
                    },
                    worker_steps,
                    sender_agent=bot_handle,
                    complete_prior=False,
                )

            async def _on_worker_token(delta_t: str):
                await _emit_bot_stream_delta(user_id, worker_session_id, worker_stream_id, delta_t, bot_handle)

            meta_out: dict = {}
            text_out, tool_calls = await _call_kilo_chat(
                messages=messages,
                model_key=model_choice,
                variant=user_selected_variant,
                tools=allow_tools,
                user_id=user_id,
                on_token=_on_worker_token if allow_tools is None else None,
                on_reasoning=_on_worker_reasoning,
                meta_out=meta_out,
            )

            if meta_out.get("reasoning"):
                await _emit_bot_thinking_step(
                    user_id,
                    worker_session_id,
                    worker_stream_id,
                    {
                        "id": think_step_id,
                        "label": f"Reasoning & Strategy (Step {step})",
                        "type": "thought",
                        "status": "success",
                        "thoughtText": meta_out["reasoning"][-1200:],
                    },
                    worker_steps,
                    sender_agent=bot_handle,
                )

            if not tool_calls and not refusal_retried and step < max_steps and _looks_like_tool_refusal(text_out):
                refusal_retried = True
                messages.append({"role": "assistant", "content": text_out or "(false refusal)"})
                messages.append({
                    "role": "user",
                    "content": (
                        "[TOOL ENFORCEMENT]: Stop claiming you lack internet access. Live search and execution tools "
                        "('web_search_parallel', 'web_fetch_parallel', 'web_search', 'web_fetch', workspace & MCP tools) "
                        "ARE already attached right now. Call 'web_search_parallel' or the required tool immediately."
                    ),
                })
                continue

            if not tool_calls or step == max_steps:
                final_report = text_out or "Completed assigned research steps."
                if allow_tools is None:
                    streamed_final_in_worker = True
                elif final_report:
                    await _emit_bot_stream_delta(user_id, worker_session_id, worker_stream_id, final_report, bot_handle)
                    streamed_final_in_worker = True
                break

            messages.append({
                "role": "assistant",
                "content": text_out or None,
                "tool_calls": tool_calls,
            })

            tool_results = []
            for tc in tool_calls:
                fn = tc["function"]["name"]
                tc_id = tc["id"]
                try:
                    args = json.loads(tc["function"]["arguments"] or "{}")
                except Exception:
                    args = {}

                step_obj = _step_from_tool_call(tc_id, fn, args, bot_handle)
                await _emit_bot_thinking_step(
                    user_id,
                    worker_session_id,
                    worker_stream_id,
                    step_obj,
                    worker_steps,
                    sender_agent=bot_handle,
                )
                if origin_session_id:
                    await manager.broadcast_to_user(user_id, {
                        "type": "hud_log",
                        "session_id": origin_session_id,
                        "content": step_obj.get("shortLabel") or f"{bot_handle}: {step_obj['label']}",
                    })

                if fn == "update_my_todos":
                    current_todos = _apply_todo_progress(
                        current_todos,
                        new_tasks=args.get("tasks"),
                        completed_tasks=args.get("completed_tasks"),
                        current_task=args.get("current_task"),
                    )
                    await asyncio.to_thread(update_user_bot, user_id, bot["id"], {"todos": current_todos})
                    await _broadcast_bots_snapshot(user_id)
                    out_payload = json.dumps({"status": "success", "todos": current_todos})
                    done_count = sum(1 for t in current_todos if t.get("status") == "completed")
                    step_done = {
                        **step_obj,
                        "label": f"Checklist updated ({done_count}/{len(current_todos)} completed)",
                        "status": "success",
                        "thoughtText": "\n".join(f"- [{t.get('status', 'pending')}] {t.get('text', '')}" for t in current_todos),
                    }
                    await _emit_bot_thinking_step(user_id, worker_session_id, worker_stream_id, step_done, worker_steps, sender_agent=bot_handle, complete_prior=False)
                    tool_results.append({
                        "role": "tool",
                        "tool_call_id": tc_id,
                        "content": out_payload,
                    })
                elif fn == "message_peer_bot":
                    res_peer = await _handle_inter_agent_message(
                        user_id=user_id,
                        sender_handle=bot_handle,
                        target_handle=args.get("target_handle") or "@Manager",
                        peer_msg=str(args.get("message") or ""),
                        expect_reply=bool(args.get("expect_reply")),
                        session_id=worker_session_id,
                        origin_session_id=origin_session_id,
                        mission_id=mission_id,
                        model_choice=model_choice,
                        variant=user_selected_variant,
                    )
                    out_str = json.dumps(res_peer)
                    step_done = {
                        **step_obj,
                        "status": "failed" if res_peer.get("status") in ("error", "limit_reached") else "success",
                    }
                    await _emit_bot_thinking_step(user_id, worker_session_id, worker_stream_id, step_done, worker_steps, sender_agent=bot_handle, complete_prior=False)
                    tool_results.append({
                        "role": "tool",
                        "tool_call_id": tc_id,
                        "content": out_str,
                    })
                else:
                    _, out_str, _ = await execute_tool_call_v2(
                        tc=tc,
                        user_id=user_id,
                        session_id=worker_session_id,
                        client_websocket=None,
                        manager_ref=manager,
                        client_time=datetime.now().isoformat(),
                        model_key=model_choice,
                        tool_context=tool_context,
                    )
                    step_done = _finalize_step_from_tool_result(step_obj, fn, out_str)
                    await _emit_bot_thinking_step(user_id, worker_session_id, worker_stream_id, step_done, worker_steps, sender_agent=bot_handle, complete_prior=False)
                    tool_results.append({
                        "role": "tool",
                        "tool_call_id": tc_id,
                        "content": out_str,
                    })

            messages.extend(tool_results)

        if not final_report:
            final_report = "Finished assigned steps; see collected workspace findings."

        # Append worker's verified visual widgets & consulted web sources cleanly onto final_report
        worker_tags: list[str] = []
        for tk in ("chart_tag", "map_tag", "weather_tag", "timeline_tag"):
            tv = tool_context.get(tk)
            if tv and tv.split(" ", 1)[0] not in final_report:
                worker_tags.append(tv)
        w_src_tag = _build_sources_tag_from_list(tool_context.get("consulted_sources") or [])
        if w_src_tag and "<Sources" not in final_report:
            worker_tags.append(w_src_tag)
        if worker_tags:
            tag_append = "\n\n" + "\n\n".join(worker_tags)
            final_report = final_report.rstrip() + tag_append
            if streamed_final_in_worker:
                await _emit_bot_stream_delta(user_id, worker_session_id, worker_stream_id, tag_append, bot_handle)

        if not streamed_final_in_worker:
            await _emit_bot_stream_delta(user_id, worker_session_id, worker_stream_id, final_report, bot_handle)

        worker_dur = max(0.3, round(time.monotonic() - worker_start, 2))
        for s in worker_steps:
            if s.get("status") == "pending":
                s["status"] = "success"

        done_todos = [dict(t, status="completed") for t in current_todos]
        await asyncio.to_thread(
            update_user_bot,
            user_id,
            bot["id"],
            {
                "status": "idle",
                "todos": done_todos,
            },
        )
        worker_row = await asyncio.to_thread(
            log_message,
            worker_session_id,
            "assistant",
            f"**Report to @Manager:**\n{final_report}",
            bot_handle,
            worker_steps,
            worker_dur,
        )
        await _emit_bot_stream_done(user_id, worker_session_id, worker_stream_id, worker_dur, worker_steps, bot_handle, f"**Report to @Manager:**\n{final_report}", message_id=(worker_row or {}).get("id"))
        await _broadcast_session_messages(user_id, worker_session_id)

        # Record result onto agent_missions atomically before unblocking downstream workers
        lock = _get_synthesis_lock(mission_id)
        async with lock:
            m_doc = await asyncio.to_thread(get_agent_mission, mission_id)
            if m_doc:
                w_res = dict(m_doc.get("worker_results") or {})
                w_res[bot_handle] = final_report
                await asyncio.to_thread(update_agent_mission, mission_id, {"worker_results": w_res})

        # Unblock downstream workers waiting via depends_on immediately
        if worker_done_event:
            worker_done_event.set()

        # Visible brief conversational handoff in origin_session_id
        if origin_session_id and origin_session_id != worker_session_id:
            try:
                handoff_stream_id = _new_stream_id(f"done-{bot_handle.lstrip('@')}")
                h_start = time.monotonic()
                h_steps = [{
                    "id": f"{handoff_stream_id}-prep",
                    "label": f"{bot_handle} reporting completion",
                    "shortLabel": f"{bot_handle} reporting back...",
                    "type": "thought",
                    "status": "success",
                    "thoughtText": (final_report[:320] + "...") if len(final_report) > 320 else final_report,
                }]
                await _emit_bot_stream_start(user_id, origin_session_id, handoff_stream_id, bot_handle, h_steps)
                ds_hint = (
                    f"Tag {' '.join(downstream_handles)} and @Manager"
                    if downstream_handles
                    else "Tag @Manager"
                )

                async def _on_h_token(dt: str):
                    await _emit_bot_stream_delta(user_id, origin_session_id, handoff_stream_id, dt, bot_handle)

                h_text, _ = await _call_kilo_chat(
                    messages=[
                        {
                            "role": "system",
                            "content": (
                                f"You are {bot_handle}. Write ONE brief natural conversational message (1-2 sentences max, no markdown headers) announcing your task is complete and handing your findings over. {ds_hint}."
                            ),
                        },
                        {
                            "role": "user",
                            "content": f"Findings summary:\n{final_report[:600]}",
                        },
                    ],
                    model_key=model_choice,
                    variant="Low",
                    tools=None,
                    user_id=user_id,
                    on_token=_on_h_token,
                )
                h_dur = max(0.2, round(time.monotonic() - h_start, 2))
                h_clean = h_text.strip() or f"@Manager — I've wrapped up my part and submitted the full report."
                h_row = await asyncio.to_thread(
                    log_message,
                    origin_session_id,
                    "assistant",
                    h_clean,
                    bot_handle,
                    h_steps,
                    h_dur,
                )
                await _emit_bot_stream_done(user_id, origin_session_id, handoff_stream_id, h_dur, h_steps, bot_handle, h_clean, message_id=(h_row or {}).get("id"))
            except Exception as handoff_err:
                print(f"[-] Worker origin handoff update skipped ({bot_handle}): {handoff_err}")

        fresh_bot = await asyncio.to_thread(get_user_bot_by_handle, user_id, bot_handle)
        if fresh_bot and fresh_bot.get("lifecycle") == "permanent":
            await _increment_unread_if_not_viewing(user_id, fresh_bot, worker_session_id)

        await _broadcast_bots_snapshot(user_id)
        await finalize_mission_synthesis(user_id, mission_id)

    except asyncio.CancelledError:
        try:
            bot_row = await asyncio.to_thread(get_user_bot_by_handle, user_id, bot_handle)
            if bot_row:
                await asyncio.to_thread(update_user_bot, user_id, bot_row["id"], {"status": "idle", "current_mission_id": None})
                await _broadcast_bots_snapshot(user_id)
        except Exception:
            pass
    except Exception as exc:
        print(f"[-] Worker {bot_handle} error: {exc}")
        try:
            lock = _get_synthesis_lock(mission_id)
            async with lock:
                m_doc = await asyncio.to_thread(get_agent_mission, mission_id)
                if m_doc:
                    w_res = dict(m_doc.get("worker_results") or {})
                    w_res[bot_handle] = f"Worker stopped with error: {str(exc)}"
                    await asyncio.to_thread(update_agent_mission, mission_id, {"worker_results": w_res})
            if worker_done_event:
                worker_done_event.set()
            await finalize_mission_synthesis(user_id, mission_id)
        except Exception:
            pass
    finally:
        if worker_done_event:
            worker_done_event.set()


def _is_actionable_manager_request(user_message: str) -> bool:
    """Distinguishes actionable tasks (requiring delegation) from casual greetings or pure status checks."""
    clean = (user_message or "").strip()
    lower = clean.lower()
    if len(clean) < 10:
        return False
    is_status_or_cancel_only = bool(
        re.search(r"\b(status|busy|idle|free\??|progress|what are (you|the bots) doing|done yet|cancel|stop|clear|abort|delete)\b", lower)
        and not re.search(r"\b(report|flights?|tickets?|deals?|under\s*\d+|build|create|research|compare|chart|graph|benchmark)\b", lower)
    )
    if is_status_or_cancel_only:
        return False
    return bool(
        re.search(
            r"\b(find|search|report|best|top\s*\d+|cheap|cheapest|deal|deals|flight|flights|ticket|tickets|"
            r"hotel|price|budget|under\s*[₹$]?\d+|compare|comparison|research|analyze|analyse|check\s+latest|build|create|"
            r"make|write|draft|send|plan|schedule|guide|recommend|summary|summarize|investigate|audit|verify|"
            r"chart|graph|diagram|visualize|benchmark|trend|trending|landscape|model|models|latest\s+\w+)\b",
            lower,
        )
    )


async def run_manager_mission_orchestrator(
    user_id: str,
    mission_id: str,
    origin_session_id: str,
    user_message: str,
    model_key: str,
    variant: str,
    attachments: list | None = None,
    client_time: str | None = None,
    source: str = "bots",
    defer_start: float = 0.0,
):
    """
    Runs @Manager's strict orchestration choreography in background:
    1. Evaluates permanent bots & builds compact todo list (NO direct execution tools)
    2. Hires minimal temporary workers ONLY if needed & queues delegations with optional depends_on
    3. Streams genuine conversational handoff tagging workers in origin chat
    4. Wakes each worker to stream real LLM acknowledgment ("On it boss...") before launching async workers
    """
    if defer_start > 0:
        await asyncio.sleep(defer_start)

    mgr_start = time.monotonic()
    mgr_stream_id = _new_stream_id("mgr-plan")
    mgr_steps: list[dict] = []

    try:
        manager_bot = await asyncio.to_thread(ensure_manager_bot, user_id)
        all_bots = await asyncio.to_thread(list_user_bots, user_id)
        permanent_roster = [
            {
                "handle": b["handle"],
                "status": b["status"],
                "assigned_model": b.get("assigned_model") or "Auto Free",
                "instructions": b.get("instructions") or "",
            }
            for b in all_bots
            if not b.get("is_system") and b.get("lifecycle") == "permanent"
        ]

        await _emit_bot_stream_start(user_id, origin_session_id, mgr_stream_id, "@Manager", mgr_steps)
        roster_summary = (
            ", ".join(f"{r['handle']} ({r['status']})" for r in permanent_roster)
            if permanent_roster
            else "No custom permanent bots configured; temporary specialist bots available if needed."
        )
        await _emit_bot_thinking_step(
            user_id,
            origin_session_id,
            mgr_stream_id,
            {
                "id": f"{mgr_stream_id}-roster",
                "label": f"Inspected permanent bots roster ({len(permanent_roster)} permanent)",
                "shortLabel": "@Manager inspecting permanent bots...",
                "type": "system",
                "status": "success",
                "thoughtText": roster_summary,
            },
            mgr_steps,
            sender_agent="@Manager",
        )

        active_missions = await asyncio.to_thread(list_active_user_missions, user_id)
        other_active = [m for m in active_missions if m["id"] != mission_id]

        # Extract any uploaded attachment text snippets cleanly
        enriched_parts = []
        for att in (attachments or []):
            fn = att.get("filename")
            on = att.get("original_name")
            if not fn:
                continue
            fp = os.path.join("uploads", str(origin_session_id), fn)
            if not os.path.exists(fp):
                fp = os.path.join("uploads", fn)
            if os.path.exists(fp):
                try:
                    from rag_parser import extract_text_async
                    extracted = await extract_text_async(fp, model=model_key)
                    enriched_parts.append(f"--- ATTACHED FILE: {on} ---\n{extracted}\n---")
                except Exception:
                    pass
        full_user_query = "\n\n".join(enriched_parts + [user_message]) if enriched_parts else user_message

        history = await asyncio.to_thread(get_session_messages, origin_session_id)
        soul_context = await asyncio.to_thread(recall_user, user_id, "")
        mcp_info, _ = await asyncio.to_thread(_build_mcp_context_and_tools, user_id)
        now_str = client_time or datetime.now().strftime("%A, %B %d, %Y, %I:%M:%S %p")

        roster_json = json.dumps(permanent_roster, indent=2) if permanent_roster else "[]"
        active_str = json.dumps([
            {"goal": m["goal"], "workers": m.get("worker_handles"), "status": m["status"]}
            for m in other_active
        ])

        system_prompt = (
            f"{get_manager_system_prompt()}\n\n"
            f"--- MANDATORY PERMANENT BOTS EVALUATION ---\n"
            f"Existing Permanent Bots Created by User:\n{roster_json}\n"
            f"STRICT SELECTION & CRITERIA RULE:\n"
            f"- Carefully read every permanent bot's 'instructions' and check whether its exact specialization and criteria satisfy ALL aspects of the request.\n"
            f"- Use an idle permanent bot ONLY IF its specialization genuinely meets the task criteria.\n"
            f"- If NO permanent bots exist OR existing permanent bots' criteria/specialization do NOT match the requirement (e.g. generic/unrelated role or busy), you MUST hire tailored Temporary Bots via 'hire_temporary_bot' (1-3 single-word handles like 'Researcher', 'Analyst', 'Verifier').\n"
            f"- Use 'depends_on' when one bot should wait to verify/compare another's output (e.g. '@Verifier' with depends_on=['@Researcher']).\n"
            f"- For status updates, call 'inspect_bots_status'. For cancellation/clearing stuck tasks, call 'cancel_active_missions'. For actionable work tasks, ALWAYS delegate—never execute yourself or invent figures from memory.\n\n"
            f"Currently Other Active Missions: {active_str}\n"
            f"Local Time: {now_str}\n"
            f"Available Worker Capabilities (workers can use web search, file creation, and connected MCPs):\n{mcp_info}\n"
            f"--- USER SOUL PROFILE MEMORIES ---\n{soul_context}\n"
        )

        # Exclude the user message just inserted if it's already trailing
        formatted_hist = sanitize_history_roles(history[:-1] if history and history[-1].get("role") == "user" else history, responding_agent="@Manager")
        messages: list[dict] = [{"role": "system", "content": system_prompt}]
        messages.extend(formatted_hist[-14:])
        messages.append({"role": "user", "content": full_user_query})

        # STRICT BOUNDARY: @Manager receives ONLY orchestration tools — zero direct search/code/MCP tools
        mgr_tools = MANAGER_ONLY_TOOLS
        pending_delegations: list[dict] = []
        delegated_handles: list[str] = []
        manager_todos: list[dict] = []
        used_inspect_status = False
        delegation_enforced = False
        todos_cleared = False

        await asyncio.to_thread(
            update_user_bot,
            user_id,
            manager_bot["id"],
            {"status": "working", "current_mission_id": mission_id, "step_count": 1},
        )
        await _broadcast_bots_snapshot(user_id)

        final_mgr_reply = ""
        for loop_idx in range(1, 9):
            await asyncio.to_thread(update_user_bot, user_id, manager_bot["id"], {"step_count": loop_idx})
            think_step_id = f"{mgr_stream_id}-think-{loop_idx}"

            async def _on_mgr_reasoning(r_text: str, sid: str = think_step_id, l_idx: int = loop_idx):
                await _emit_bot_thinking_step(
                    user_id,
                    origin_session_id,
                    mgr_stream_id,
                    {
                        "id": sid,
                        "label": f"Planning & Coordination (Round {l_idx})",
                        "shortLabel": "@Manager is planning delegation...",
                        "type": "thought",
                        "status": "pending",
                        "thoughtText": r_text[-1200:] if len(r_text) > 1200 else r_text,
                    },
                    mgr_steps,
                    sender_agent="@Manager",
                    complete_prior=False,
                )

            meta_out: dict = {}
            text_out, tool_calls = await _call_kilo_chat(
                messages=messages,
                model_key=model_key,
                variant=variant,
                tools=mgr_tools,
                user_id=user_id,
                on_reasoning=_on_mgr_reasoning,
                meta_out=meta_out,
            )

            if meta_out.get("reasoning"):
                await _emit_bot_thinking_step(
                    user_id,
                    origin_session_id,
                    mgr_stream_id,
                    {
                        "id": think_step_id,
                        "label": f"Planning & Coordination (Round {loop_idx})",
                        "type": "thought",
                        "status": "success",
                        "thoughtText": meta_out["reasoning"][-1200:],
                    },
                    mgr_steps,
                    sender_agent="@Manager",
                )

            if not tool_calls:
                if (
                    not pending_delegations
                    and not used_inspect_status
                    and not delegation_enforced
                    and _is_actionable_manager_request(user_message)
                ):
                    delegation_enforced = True
                    await _emit_bot_thinking_step(
                        user_id,
                        origin_session_id,
                        mgr_stream_id,
                        {
                            "id": f"{mgr_stream_id}-enforce",
                            "label": "Enforcing team delegation protocol",
                            "shortLabel": "@Manager assigning specialist bots...",
                            "type": "thought",
                            "status": "pending",
                            "thoughtText": "Actionable request requires worker delegation instead of guessing from memory.",
                        },
                        mgr_steps,
                        sender_agent="@Manager",
                    )
                    messages.append({"role": "assistant", "content": text_out or "(attempted direct answer)"})
                    messages.append({
                        "role": "user",
                        "content": (
                            "[ORCHESTRATION ENFORCEMENT]: You are @Manager and have NO web search or execution tools. "
                            "You MUST NOT answer this actionable request directly from memory or state unverified prices/facts. "
                            "Call 'update_bot_todos', evaluate permanent bots or hire 1-3 minimal temporary specialist bots via 'hire_temporary_bot', "
                            "and assign their tasks right now using 'delegate_task'."
                        ),
                    })
                    continue

                final_mgr_reply = text_out.strip()
                break

            messages.append({"role": "assistant", "content": text_out or None, "tool_calls": tool_calls})
            tool_results = []

            for tc in tool_calls:
                fn = tc["function"]["name"]
                tc_id = tc["id"]
                try:
                    args = json.loads(tc["function"]["arguments"] or "{}")
                except Exception:
                    args = {}

                if fn == "hire_temporary_bot":
                    existing_all = await asyncio.to_thread(list_user_bots, user_id)
                    active_workers = [b for b in existing_all if b.get("status") == "working" and not b.get("is_system")]
                    if len(active_workers) >= MAX_CONCURRENT_MISSION_WORKERS:
                        tool_results.append({
                            "role": "tool",
                            "tool_call_id": tc_id,
                            "content": json.dumps({"status": "error", "error": f"Worker concurrency cap ({MAX_CONCURRENT_MISSION_WORKERS}) reached. Reuse or wait for active workers."}),
                        })
                        continue

                    raw_h = args.get("name") or "Worker"
                    short_core = (raw_h.strip().lstrip("@").split() or ["Worker"])[0]
                    inst = str(args.get("instructions") or "Execute assigned subtask cleanly.")
                    handle = normalize_bot_handle(short_core)

                    existing_match = await asyncio.to_thread(get_user_bot_by_handle, user_id, handle)
                    if existing_match:
                        handle = normalize_bot_handle(f"{short_core}{len(existing_all) + 1}")

                    sess = await asyncio.to_thread(create_session, user_id, f"{handle} Workspace", handle)
                    new_bot = await asyncio.to_thread(
                        create_user_bot,
                        user_id,
                        handle,
                        inst,
                        lifecycle="temporary",
                        assigned_model=None,
                        current_mission_id=mission_id,
                        active_session_id=sess["id"],
                        max_steps=DEFAULT_MAX_WORKER_STEPS,
                        status="idle",
                    )
                    await _emit_bot_thinking_step(
                        user_id,
                        origin_session_id,
                        mgr_stream_id,
                        {
                            "id": f"{mgr_stream_id}-hire-{new_bot['handle']}",
                            "label": f"Hired temporary bot {new_bot['handle']}",
                            "shortLabel": f"@Manager hired {new_bot['handle']}...",
                            "type": "system",
                            "status": "success",
                            "thoughtText": inst,
                        },
                        mgr_steps,
                        sender_agent="@Manager",
                    )
                    await _broadcast_bots_snapshot(user_id)
                    tool_results.append({
                        "role": "tool",
                        "tool_call_id": tc_id,
                        "content": json.dumps({"status": "hired", "handle": new_bot["handle"], "lifecycle": "temporary"}),
                    })

                elif fn == "delegate_task":
                    target_h = normalize_bot_handle(args.get("bot_handle") or "")
                    task_inst = str(args.get("task_instruction") or "").strip()
                    todo_strs = [str(x) for x in (args.get("todo_items") or []) if str(x).strip()] or ["Analyze task requirements", "Compile verified findings for @Manager"]
                    deps_raw = [normalize_bot_handle(d) for d in (args.get("depends_on") or []) if str(d).strip()]

                    m_doc = await asyncio.to_thread(get_agent_mission, mission_id)
                    ex_count = int((m_doc or {}).get("exchange_count") or 0)
                    max_ex = int((m_doc or {}).get("max_exchanges") or MAX_INTER_AGENT_EXCHANGES)
                    if ex_count + len(pending_delegations) >= max_ex:
                        tool_results.append({
                            "role": "tool",
                            "tool_call_id": tc_id,
                            "content": json.dumps({"status": "limit_reached", "error": "20-exchange limit reached."}),
                        })
                        continue

                    target_bot = await asyncio.to_thread(get_user_bot_by_handle, user_id, target_h)
                    if not target_bot:
                        tool_results.append({
                            "role": "tool",
                            "tool_call_id": tc_id,
                            "content": json.dumps({"status": "error", "error": f"Bot {target_h} does not exist."}),
                        })
                        continue
                    if target_bot.get("status") == "working":
                        tool_results.append({
                            "role": "tool",
                            "tool_call_id": tc_id,
                            "content": json.dumps({"status": "busy", "error": f"{target_h} is already working on another task."}),
                        })
                        continue
                    if target_bot["handle"] in delegated_handles:
                        tool_results.append({
                            "role": "tool",
                            "tool_call_id": tc_id,
                            "content": json.dumps({"status": "already_queued", "worker": target_bot["handle"]}),
                        })
                        continue

                    worker_todos = _build_todo_list(todo_strs, active_idx=1)
                    delegated_handles.append(target_bot["handle"])
                    pending_delegations.append({
                        "bot": target_bot,
                        "handle": target_bot["handle"],
                        "task_instruction": task_inst,
                        "todos": worker_todos,
                        "depends_on": [d for d in deps_raw if d != target_bot["handle"]],
                    })

                    dep_note = f" (after {', '.join(deps_raw)})" if deps_raw else ""
                    await _emit_bot_thinking_step(
                        user_id,
                        origin_session_id,
                        mgr_stream_id,
                        {
                            "id": f"{mgr_stream_id}-del-{target_bot['handle']}",
                            "label": f"Planned assignment for {target_bot['handle']}{dep_note}",
                            "shortLabel": f"@Manager assigning {target_bot['handle']}...",
                            "type": "tool",
                            "status": "success",
                            "thoughtText": f"Task: {task_inst}\nChecklist:\n" + "\n".join(f"- {s}" for s in todo_strs),
                        },
                        mgr_steps,
                        sender_agent="@Manager",
                    )
                    tool_results.append({
                        "role": "tool",
                        "tool_call_id": tc_id,
                        "content": json.dumps({
                            "status": "queued_for_handoff",
                            "worker": target_bot["handle"],
                            "depends_on": deps_raw,
                        }),
                    })

                elif fn == "update_bot_todos":
                    raw_tasks_arg = args.get("tasks")
                    if raw_tasks_arg is not None and len(raw_tasks_arg) == 0:
                        todos_cleared = True
                    manager_todos = _apply_todo_progress(
                        manager_todos,
                        new_tasks=raw_tasks_arg,
                        completed_tasks=args.get("completed_tasks"),
                        current_task=args.get("current_task"),
                    )
                    await asyncio.to_thread(update_user_bot, user_id, manager_bot["id"], {"todos": manager_todos})
                    await _broadcast_bots_snapshot(user_id)
                    await _broadcast_session_tasks(user_id, origin_session_id, manager_todos)
                    await _emit_bot_thinking_step(
                        user_id,
                        origin_session_id,
                        mgr_stream_id,
                        {
                            "id": f"{mgr_stream_id}-todos",
                            "label": f"Created mission todo list ({len(manager_todos)} steps)",
                            "shortLabel": "@Manager updating mission todos...",
                            "type": "tool",
                            "status": "success",
                            "thoughtText": "\n".join(f"- [{t.get('status', 'pending')}] {t.get('text', '')}" for t in manager_todos),
                        },
                        mgr_steps,
                        sender_agent="@Manager",
                    )
                    tool_results.append({
                        "role": "tool",
                        "tool_call_id": tc_id,
                        "content": json.dumps({"status": "success", "todos": manager_todos}),
                    })

                elif fn == "inspect_bots_status":
                    used_inspect_status = True
                    snapshot = await asyncio.to_thread(inspect_swarm_snapshot, user_id, mission_id)
                    await _emit_bot_thinking_step(
                        user_id,
                        origin_session_id,
                        mgr_stream_id,
                        {
                            "id": f"{mgr_stream_id}-inspect",
                            "label": f"Inspected swarm status ({len(snapshot.get('bots', []))} bots)",
                            "shortLabel": "@Manager checking bot statuses...",
                            "type": "system",
                            "status": "success",
                            "thoughtText": "\n".join(
                                f"- {b['handle']}: {b['status']} ({b.get('step_count', 0)}/{b.get('max_steps', 18)})"
                                + (f" · {len(b.get('todos') or [])} todos" if b.get("todos") else "")
                                for b in snapshot.get("bots", [])
                            ),
                        },
                        mgr_steps,
                        sender_agent="@Manager",
                    )
                    tool_results.append({
                        "role": "tool",
                        "tool_call_id": tc_id,
                        "content": json.dumps(snapshot),
                    })
                elif fn == "cancel_active_missions":
                    used_inspect_status = True
                    todos_cleared = True
                    manager_todos = []
                    cancel_res = await cancel_active_missions(
                        user_id,
                        mission_id=args.get("mission_id"),
                        exclude_mission_id=mission_id,
                        current_origin_session_id=origin_session_id,
                    )
                    deleted_str = ", ".join(cancel_res.get("deleted_temporary_bots") or []) or "none"
                    cancelled_str = ", ".join(cancel_res.get("cancelled_mission_ids") or []) or "none"
                    await _emit_bot_thinking_step(
                        user_id,
                        origin_session_id,
                        mgr_stream_id,
                        {
                            "id": f"{mgr_stream_id}-cancel",
                            "label": "Cancelled active missions & purged temporary bots",
                            "shortLabel": "@Manager stopping tasks & cleaning temp bots...",
                            "type": "system",
                            "status": "success",
                            "thoughtText": f"Cancelled missions: {cancelled_str}\nDeleted temporary bots: {deleted_str}",
                        },
                        mgr_steps,
                        sender_agent="@Manager",
                    )
                    tool_results.append({
                        "role": "tool",
                        "tool_call_id": tc_id,
                        "content": json.dumps(cancel_res),
                    })
                elif fn == "message_peer_bot":
                    peer_res = await _handle_inter_agent_message(
                        user_id=user_id,
                        sender_handle="@Manager",
                        target_handle=args.get("target_handle") or "@VoxKage",
                        peer_msg=str(args.get("message") or ""),
                        expect_reply=bool(args.get("expect_reply")),
                        session_id=origin_session_id,
                        origin_session_id=origin_session_id,
                        mission_id=mission_id,
                        model_choice=model_key,
                        variant=variant,
                    )
                    tool_results.append({
                        "role": "tool",
                        "tool_call_id": tc_id,
                        "content": json.dumps(peer_res),
                    })
                else:
                    tool_results.append({
                        "role": "tool",
                        "tool_call_id": tc_id,
                        "content": json.dumps({"status": "denied", "error": f"@Manager cannot run {fn} directly. Delegate to specialist worker bots."}),
                    })

            messages.extend(tool_results)

        if pending_delegations:
            # Stage A: Stream @Manager's authentic conversational team handoff tagging each @Handle
            async def _on_handoff_token(delta_t: str):
                await _emit_bot_stream_delta(user_id, origin_session_id, mgr_stream_id, delta_t, "@Manager")

            has_complete_handoff = bool(
                final_mgr_reply
                and all(h.lower() in final_mgr_reply.lower() for h in delegated_handles)
            )
            if has_complete_handoff:
                handoff_text = final_mgr_reply
                await _emit_bot_stream_delta(user_id, origin_session_id, mgr_stream_id, handoff_text, "@Manager")
            else:
                assignments_desc = "\n".join(
                    f"- {d['handle']}: {d['task_instruction']}"
                    + (f" (waits for {', '.join(d['depends_on'])})" if d["depends_on"] else "")
                    for d in pending_delegations
                )
                handoff_text, _ = await _call_kilo_chat(
                    messages=[
                        {
                            "role": "system",
                            "content": (
                                f"{get_manager_system_prompt()}\n\n"
                                "Write ONE crisp, natural team message directly instructing your assigned worker bots in front of the user. "
                                "Mention EVERY bot using its exact @Handle and clearly state each bot's duty (2 to 4 sentences total, conversational executive tone, no bullet boilerplate)."
                            ),
                        },
                        {
                            "role": "user",
                            "content": f"User Goal: {user_message}\n\nAssigned Workers:\n{assignments_desc}\n\nWrite the live handoff message tagging all workers now.",
                        },
                    ],
                    model_key=model_key,
                    variant="Low",
                    tools=None,
                    user_id=user_id,
                    on_token=_on_handoff_token,
                )
                handoff_text = (handoff_text or "").strip() or (
                    "Team, moving ahead on this now — "
                    + " ".join(f"{d['handle']} handle: {d['task_instruction'][:100]}." for d in pending_delegations)
                )

            mgr_dur = max(0.3, round(time.monotonic() - mgr_start, 2))
            for s in mgr_steps:
                if s.get("status") == "pending":
                    s["status"] = "success"

            handoff_row = await asyncio.to_thread(
                log_message,
                origin_session_id,
                "assistant",
                handoff_text,
                "@Manager",
                mgr_steps,
                mgr_dur,
            )
            await _emit_bot_stream_done(user_id, origin_session_id, mgr_stream_id, mgr_dur, mgr_steps, "@Manager", handoff_text, message_id=(handoff_row or {}).get("id"))

            await asyncio.to_thread(
                update_agent_mission,
                mission_id,
                {
                    "status": "running",
                    "worker_handles": delegated_handles,
                    "exchange_count": len(delegated_handles),
                },
            )

            # Build dependency coordination map
            worker_done_events: dict[str, asyncio.Event] = {d["handle"]: asyncio.Event() for d in pending_delegations}
            downstream_map: dict[str, list[str]] = {}
            for d in pending_delegations:
                for dep in d["depends_on"]:
                    downstream_map.setdefault(dep, []).append(d["handle"])

            # Stage B: Wake each mentioned worker -> stream REAL LLM acknowledgment -> start async execution
            for d in pending_delegations:
                w_bot = d["bot"]
                w_handle = d["handle"]
                w_inst = d["task_instruction"]
                w_todos = d["todos"]
                w_deps = d["depends_on"]

                await asyncio.to_thread(
                    update_user_bot,
                    user_id,
                    w_bot["id"],
                    {
                        "status": "working",
                        "current_mission_id": mission_id,
                        "step_count": 0,
                        "todos": w_todos,
                    },
                )
                w_sid = await asyncio.to_thread(
                    ensure_bot_active_session, user_id, w_bot, f"{w_handle} Workspace"
                )

                await asyncio.to_thread(
                    log_message,
                    w_sid,
                    "user",
                    f"[Task Delegated by @Manager]\n{w_inst}",
                )
                await _broadcast_bots_snapshot(user_id)

                ack_stream_id = _new_stream_id(f"ack-{w_handle.lstrip('@')}")
                ack_start = time.monotonic()
                ack_steps: list[dict] = [{
                    "id": f"{ack_stream_id}-read",
                    "label": f"Accepted @Manager task ({len(w_todos)} todo items)",
                    "shortLabel": f"{w_handle} is responding...",
                    "type": "thought",
                    "status": "pending",
                    "thoughtText": w_inst,
                }]
                await _emit_bot_stream_start(user_id, origin_session_id, ack_stream_id, w_handle, ack_steps)

                async def _on_ack_token(dt: str, sid: str = ack_stream_id, h: str = w_handle):
                    await _emit_bot_stream_delta(user_id, origin_session_id, sid, dt, h)

                dep_phrase = (
                    f"You depend on {', '.join(w_deps)} first, so let @Manager know you are standing by to audit/process right after they finish."
                    if w_deps
                    else "Let @Manager know you're starting live right now."
                )
                ack_model = (
                    w_bot.get("assigned_model")
                    if w_bot.get("lifecycle") == "permanent" and w_bot.get("assigned_model")
                    else model_key
                )
                try:
                    ack_text, _ = await _call_kilo_chat(
                        messages=[
                            {
                                "role": "system",
                                "content": (
                                    f"You are {w_handle}. Role: {w_bot.get('instructions') or 'Specialist bot'}.\n"
                                    "You DO have full live web search, fetch, code workspace, and MCP tools attached for execution.\n"
                                    f"@Manager just tagged you in chat:\n\"{handoff_text}\"\n"
                                    f"{dep_phrase} Reply in ONE crisp natural sentence (under 25 words) confirming you've picked up the assignment. "
                                    "NEVER claim you lack internet access or tools, and do NOT write summaries, lists, or caveats yet."
                                ),
                            },
                            {"role": "user", "content": "Acknowledge @Manager's assignment in one concise sentence."},
                        ],
                        model_key=ack_model,
                        variant="Low",
                        tools=None,
                        user_id=user_id,
                        on_token=_on_ack_token,
                    )
                    ack_text = ack_text.strip()
                    if not ack_text or _looks_like_tool_refusal(ack_text):
                        ack_text = f"On it, @Manager — kicking off my {len(w_todos)}-step plan right now."
                        await _emit_bot_stream_delta(user_id, origin_session_id, ack_stream_id, ack_text, w_handle)
                except Exception:
                    ack_text = f"On it, @Manager — tackling my {len(w_todos)}-step plan right now."
                    await _emit_bot_stream_delta(user_id, origin_session_id, ack_stream_id, ack_text, w_handle)

                ack_dur = max(0.2, round(time.monotonic() - ack_start, 2))
                ack_steps[0]["status"] = "success"
                ack_row = await asyncio.to_thread(
                    log_message,
                    origin_session_id,
                    "assistant",
                    ack_text,
                    w_handle,
                    ack_steps,
                    ack_dur,
                )
                await asyncio.to_thread(
                    log_message,
                    w_sid,
                    "assistant",
                    ack_text,
                    w_handle,
                    ack_steps,
                    ack_dur,
                )
                await _emit_bot_stream_done(user_id, origin_session_id, ack_stream_id, ack_dur, ack_steps, w_handle, ack_text, message_id=(ack_row or {}).get("id"))

                worker_task = asyncio.create_task(
                    _run_worker_agent_loop(
                        user_id=user_id,
                        mission_id=mission_id,
                        bot_id=w_bot["id"],
                        bot_handle=w_handle,
                        task_instruction=w_inst,
                        user_selected_model=model_key,
                        user_selected_variant=variant,
                        depends_on=w_deps,
                        dependency_events=worker_done_events,
                        worker_done_event=worker_done_events[w_handle],
                        origin_session_id=origin_session_id,
                        downstream_handles=downstream_map.get(w_handle),
                    )
                )
                ACTIVE_MISSION_TASKS.setdefault(mission_id, []).append(worker_task)

            await manager.broadcast_to_user(user_id, {
                "type": "mission_dispatched",
                "mission_id": mission_id,
                "session_id": origin_session_id,
                "workers": delegated_handles,
            })
            await manager.broadcast_to_user(user_id, {
                "type": "hud_log",
                "session_id": origin_session_id,
                "content": f"{', '.join(delegated_handles)} actively executing...",
            })
            await finalize_mission_synthesis(user_id, mission_id)
        else:
            # Direct non-delegated reply (e.g. status check, greeting, or quick response)
            reply_content = final_mgr_reply or "Ready, sir."
            await _emit_bot_stream_delta(user_id, origin_session_id, mgr_stream_id, reply_content, "@Manager")
            mgr_dur = max(0.3, round(time.monotonic() - mgr_start, 2))
            for s in mgr_steps:
                if s.get("status") == "pending":
                    s["status"] = "success"

            mgr_todos_done = [dict(t, status="completed") for t in manager_todos]
            final_mgr_todos = [] if todos_cleared else (mgr_todos_done if mgr_todos_done else manager_bot.get("todos") or [])
            await asyncio.to_thread(
                update_user_bot,
                user_id,
                manager_bot["id"],
                {
                    "status": "idle",
                    "current_mission_id": None,
                    "step_count": 0,
                    "todos": final_mgr_todos,
                },
            )
            direct_mgr_row = await asyncio.to_thread(
                log_message,
                origin_session_id,
                "assistant",
                reply_content,
                "@Manager",
                mgr_steps,
                mgr_dur,
            )
            await asyncio.to_thread(
                update_agent_mission,
                mission_id,
                {"status": "completed", "completed_at": datetime.now(timezone.utc).isoformat()},
            )
            await _emit_bot_stream_done(user_id, origin_session_id, mgr_stream_id, mgr_dur, mgr_steps, "@Manager", reply_content, message_id=(direct_mgr_row or {}).get("id"))
            if todos_cleared:
                await _broadcast_session_tasks(user_id, origin_session_id, [])
            elif mgr_todos_done:
                await _broadcast_session_tasks(user_id, origin_session_id, mgr_todos_done)
            await _broadcast_session_messages(user_id, origin_session_id)
            await manager.broadcast_to_user(user_id, {"type": "tool_success", "session_id": origin_session_id})
            await manager.broadcast_to_user(user_id, {"type": "mission_completed", "mission_id": mission_id, "session_id": origin_session_id})
            fresh_mgr = await asyncio.to_thread(ensure_manager_bot, user_id)
            await _increment_unread_if_not_viewing(user_id, fresh_mgr, origin_session_id=origin_session_id)
            await _broadcast_bots_snapshot(user_id)

    except asyncio.CancelledError:
        try:
            await asyncio.to_thread(cleanup_mission_temporary_bots, user_id, mission_id)
            mgr = await asyncio.to_thread(ensure_manager_bot, user_id)
            await asyncio.to_thread(update_user_bot, user_id, mgr["id"], {"status": "idle", "current_mission_id": None, "step_count": 0, "todos": []})
            await asyncio.to_thread(update_agent_mission, mission_id, {"status": "cancelled", "completed_at": datetime.now(timezone.utc).isoformat()})
            cancel_note = "Task cancelled cleanly and all pending todos reset."
            c_dur = max(0.2, round(time.monotonic() - mgr_start, 2))
            c_row = await asyncio.to_thread(log_message, origin_session_id, "assistant", cancel_note, "@Manager", mgr_steps, c_dur)
            await _emit_bot_stream_done(user_id, origin_session_id, mgr_stream_id, c_dur, mgr_steps, "@Manager", cancel_note, message_id=(c_row or {}).get("id"))
            await _broadcast_session_tasks(user_id, origin_session_id, [])
            await _broadcast_session_messages(user_id, origin_session_id)
            await manager.broadcast_to_user(user_id, {"type": "tool_failed", "session_id": origin_session_id})
            await _broadcast_bots_snapshot(user_id)
        except Exception:
            pass
    except Exception as exc:
        print(f"[-] @Manager mission orchestrator error: {exc}")
        try:
            await asyncio.to_thread(cleanup_mission_temporary_bots, user_id, mission_id)
            mgr = await asyncio.to_thread(ensure_manager_bot, user_id)
            await asyncio.to_thread(update_user_bot, user_id, mgr["id"], {"status": "idle", "current_mission_id": None, "step_count": 0, "todos": []})
            err_msg = f"@Manager encountered an error: {str(exc)}"
            e_dur = max(0.2, round(time.monotonic() - mgr_start, 2))
            e_row = await asyncio.to_thread(log_message, origin_session_id, "assistant", err_msg, "@Manager", mgr_steps, e_dur)
            await asyncio.to_thread(update_agent_mission, mission_id, {"status": "failed"})
            await _emit_bot_stream_done(user_id, origin_session_id, mgr_stream_id, e_dur, mgr_steps, "@Manager", err_msg, message_id=(e_row or {}).get("id"))
            await _broadcast_session_tasks(user_id, origin_session_id, [])
            await _broadcast_session_messages(user_id, origin_session_id)
            await manager.broadcast_to_user(user_id, {"type": "tool_failed", "session_id": origin_session_id})
            await _broadcast_bots_snapshot(user_id)
        except Exception:
            pass


async def run_direct_bot_reply(
    user_id: str,
    bot_id: str,
    user_message: str,
    model_override: str | None = None,
    variant: str = "Max",
    attachments: list | None = None,
    session_id: str | None = None,
    origin_session_id: str | None = None,
    skip_user_log: bool = False,
    stagger_index: int = 0,
    depth: int = 0,
) -> str:
    """Handles a direct async conversation turn with a custom permanent bot (in its own sessions OR directly inside a Home thread)."""
    from database import get_user_bot
    from agent_loop import execute_tool_call_v2

    if stagger_index > 0:
        await asyncio.sleep(min(stagger_index * 0.6, 3.0))

    bot = await asyncio.to_thread(get_user_bot, user_id, bot_id)
    bot_handle = bot["handle"]
    is_shared_home_thread = bool(origin_session_id and session_id == origin_session_id)
    worker_session_id = None
    if session_id:
        try:
            await asyncio.to_thread(get_session, session_id, user_id)
            worker_session_id = session_id
        except Exception:
            worker_session_id = None

    if not worker_session_id:
        worker_session_id = await asyncio.to_thread(
            ensure_bot_active_session, user_id, bot, f"{bot_handle} Direct Chat"
        )
    elif not is_shared_home_thread and worker_session_id != bot.get("active_session_id"):
        await asyncio.to_thread(update_user_bot, user_id, bot["id"], {"active_session_id": worker_session_id})

    if is_shared_home_thread or origin_session_id:
        await asyncio.to_thread(mark_session_participant, worker_session_id, user_id, bot_handle)

    clean_query = (user_message or "").strip()
    max_steps = int(bot.get("max_steps") or DEFAULT_MAX_WORKER_STEPS)
    chosen_model = bot.get("assigned_model") or model_override or "Auto Free"
    ctx_header, xml_block = await _extract_attachments_for_prompt(worker_session_id, attachments or [], chosen_model)
    model_user_query = f"{ctx_header}\n\nUser Question:\n{clean_query}" if ctx_header else clean_query
    db_content = f"{clean_query}\n\n{xml_block}" if xml_block else clean_query

    if not skip_user_log:
        await asyncio.to_thread(log_message, worker_session_id, "user", db_content)
        await asyncio.to_thread(reset_session_exchange_count, worker_session_id, user_id)
        try:
            sess_meta = await asyncio.to_thread(get_session, worker_session_id, user_id)
            sname = (sess_meta or {}).get("name") or ""
            if sname in ("New Chat", f"{bot_handle} Direct Chat") and len(clean_query) >= 2:
                short_title = (clean_query[:42] + "...") if len(clean_query) > 42 else clean_query
                await asyncio.to_thread(update_session_name, worker_session_id, user_id, short_title)
                await manager.broadcast_to_user(user_id, {
                    "type": "rename",
                    "session_id": worker_session_id,
                    "name": short_title,
                })
        except Exception:
            pass

    await asyncio.to_thread(update_user_bot, user_id, bot["id"], {"status": "working", "step_count": 0, "unread_count": 0})
    await _broadcast_session_messages(user_id, worker_session_id)
    await _broadcast_bots_snapshot(user_id)

    history = await asyncio.to_thread(get_session_messages, worker_session_id)
    soul_context = await asyncio.to_thread(recall_user, user_id, "")
    workspace = await asyncio.to_thread(get_session_workspace, worker_session_id, user_id)
    mcp_info, mcp_tools = await asyncio.to_thread(_build_mcp_context_and_tools, user_id, True, False)

    thread_role_note = (
        f"You were directly addressed in a multi-agent workspace thread (alongside VoxKage / @Manager / sibling bots). "
        f"Reply concisely in your own persona ({bot_handle}). You can communicate asynchronously with '@VoxKage', '@Manager', or sibling '@BotHandles' via 'message_peer_bot(..., expect_reply=true)' up to the 20-exchange cap.\n"
        if is_shared_home_thread
        else f"You are currently speaking directly with the user in your VoxBots room. Follow their instructions faithfully. You may also ping '@VoxKage', '@Manager', or sibling bots via 'message_peer_bot(..., expect_reply=true)' if collaboration is needed.\n"
    )
    sys_prompt = (
        f"{get_worker_system_prompt(bot_handle, bot.get('instructions') or '', max_steps=max_steps)}\n"
        f"{thread_role_note}"
        f"{mcp_info}\n--- USER SOUL PROFILE MEMORIES ---\n{soul_context}\n"
    )

    hist_slice = history
    if not skip_user_log and hist_slice and hist_slice[-1].get("role") == "user":
        hist_slice = hist_slice[:-1]
    elif skip_user_log and hist_slice and hist_slice[-1].get("role") == "user":
        last_u = (hist_slice[-1].get("content") or "").strip()
        if clean_query and last_u.startswith(clean_query[:60]):
            hist_slice = hist_slice[:-1]

    formatted_hist = sanitize_history_roles(hist_slice, responding_agent=bot_handle)
    messages: list[dict] = [{"role": "system", "content": sys_prompt}]
    messages.extend(formatted_hist[-14:])
    messages.append({"role": "user", "content": model_user_query})

    all_tools = TOOLS_SCHEMA + WORKER_COORDINATION_TOOLS + mcp_tools
    current_todos = bot.get("todos") or []
    tool_context = {
        "web_search_called": False,
        "consulted_sources": [],
        "workspace": workspace or {"files": {}, "deleted": []},
        "_workspace_lock": asyncio.Lock(),
    }

    direct_start = time.monotonic()
    direct_stream_id = _new_stream_id(f"direct-{bot_handle.lstrip('@')}")
    direct_steps: list[dict] = []
    await _emit_bot_stream_start(user_id, worker_session_id, direct_stream_id, bot_handle, direct_steps)

    final_reply = ""
    streamed_direct = False
    refusal_retried = False
    accumulated_created_files: dict[str, str] = {}
    accumulated_deleted_files: list[str] = []
    raw_tool_outputs_for_word: list[str] = []
    try:
        for step in range(1, max_steps + 1):
            await asyncio.to_thread(update_user_bot, user_id, bot["id"], {"step_count": step})
            await _broadcast_bots_snapshot(user_id)
            allow_tools = all_tools if step < max_steps else None
            if step == max_steps:
                messages.append({"role": "user", "content": "[HARD STEP LIMIT REACHED: Finish immediately with a clear answer without calling more tools.]"})

            d_think_id = f"{direct_stream_id}-think-{step}"
            turn_streamed = False

            async def _on_d_reasoning(r_t: str, sid: str = d_think_id, s_num: int = step):
                await _emit_bot_thinking_step(
                    user_id,
                    worker_session_id,
                    direct_stream_id,
                    {
                        "id": sid,
                        "label": f"Thinking & Analysis (Step {s_num})",
                        "shortLabel": f"{bot_handle} is thinking...",
                        "type": "thought",
                        "status": "pending",
                        "thoughtText": r_t[-1200:],
                    },
                    direct_steps,
                    sender_agent=bot_handle,
                    complete_prior=False,
                )

            async def _on_d_token(dt: str):
                nonlocal turn_streamed
                turn_streamed = True
                await _emit_bot_stream_delta(user_id, worker_session_id, direct_stream_id, dt, bot_handle)

            d_meta: dict = {}
            text_out, tool_calls = await _call_kilo_chat(
                messages=messages,
                model_key=chosen_model,
                variant=variant,
                tools=allow_tools,
                user_id=user_id,
                on_token=_on_d_token,
                on_reasoning=_on_d_reasoning,
                meta_out=d_meta,
            )
            if d_meta.get("reasoning"):
                await _emit_bot_thinking_step(
                    user_id,
                    worker_session_id,
                    direct_stream_id,
                    {
                        "id": d_think_id,
                        "label": f"Thinking & Analysis (Step {step})",
                        "type": "thought",
                        "status": "success",
                        "thoughtText": d_meta["reasoning"][-1200:],
                    },
                    direct_steps,
                    sender_agent=bot_handle,
                )
            if not tool_calls and not refusal_retried and step < max_steps and _looks_like_tool_refusal(text_out):
                if turn_streamed:
                    await _emit_bot_stream_reset(user_id, worker_session_id, direct_stream_id, bot_handle)
                refusal_retried = True
                messages.append({"role": "assistant", "content": text_out or "(false refusal)"})
                messages.append({
                    "role": "user",
                    "content": (
                        "[TOOL ENFORCEMENT]: You DO have live web search & workspace tools ('web_search_parallel', "
                        "'web_fetch_parallel', 'web_search', 'web_fetch', MCPs) attached right now. Call the needed tool instead of claiming no internet access."
                    ),
                })
                continue
            if not tool_calls or step == max_steps:
                final_reply = text_out.strip()
                if turn_streamed:
                    streamed_direct = True
                elif final_reply:
                    await _emit_bot_stream_delta(user_id, worker_session_id, direct_stream_id, final_reply, bot_handle)
                    streamed_direct = True
                break

            if turn_streamed:
                await _emit_bot_stream_reset(user_id, worker_session_id, direct_stream_id, bot_handle)

            messages.append({"role": "assistant", "content": text_out or None, "tool_calls": tool_calls})
            tool_results = []
            for tc in tool_calls:
                fn = tc["function"]["name"]
                tc_id = tc["id"]
                try:
                    args = json.loads(tc["function"]["arguments"] or "{}")
                except Exception:
                    args = {}
                step_obj = _step_from_tool_call(tc_id, fn, args, bot_handle)
                await _emit_bot_thinking_step(user_id, worker_session_id, direct_stream_id, step_obj, direct_steps, sender_agent=bot_handle)
                if fn == "update_my_todos":
                    current_todos = _apply_todo_progress(
                        current_todos,
                        new_tasks=args.get("tasks"),
                        completed_tasks=args.get("completed_tasks"),
                        current_task=args.get("current_task"),
                    )
                    await asyncio.to_thread(update_user_bot, user_id, bot["id"], {"todos": current_todos})
                    await _broadcast_bots_snapshot(user_id)
                    step_done = {**step_obj, "status": "success"}
                    await _emit_bot_thinking_step(user_id, worker_session_id, direct_stream_id, step_done, direct_steps, sender_agent=bot_handle, complete_prior=False)
                    tool_results.append({"role": "tool", "tool_call_id": tc_id, "content": json.dumps({"status": "success", "todos": current_todos})})
                elif fn == "message_peer_bot":
                    peer_res = await _handle_inter_agent_message(
                        user_id=user_id,
                        sender_handle=bot_handle,
                        target_handle=args.get("target_handle") or "@VoxKage",
                        peer_msg=str(args.get("message") or ""),
                        expect_reply=bool(args.get("expect_reply")),
                        session_id=worker_session_id,
                        origin_session_id=origin_session_id or worker_session_id,
                        model_choice=chosen_model,
                        variant=variant,
                        depth=depth,
                    )
                    step_done = {**step_obj, "status": "failed" if peer_res.get("status") in ("error", "limit_reached") else "success"}
                    await _emit_bot_thinking_step(user_id, worker_session_id, direct_stream_id, step_done, direct_steps, sender_agent=bot_handle, complete_prior=False)
                    tool_results.append({"role": "tool", "tool_call_id": tc_id, "content": json.dumps(peer_res)})
                else:
                    _, out_str, _ = await execute_tool_call_v2(
                        tc=tc,
                        user_id=user_id,
                        session_id=worker_session_id,
                        client_websocket=None,
                        manager_ref=manager,
                        client_time=datetime.now().isoformat(),
                        model_key=chosen_model,
                        tool_context=tool_context,
                    )
                    raw_tool_outputs_for_word.append(out_str)
                    step_done = _finalize_step_from_tool_result(step_obj, fn, out_str)
                    await _emit_bot_thinking_step(user_id, worker_session_id, direct_stream_id, step_done, direct_steps, sender_agent=bot_handle, complete_prior=False)
                    tool_results.append({"role": "tool", "tool_call_id": tc_id, "content": out_str})
            messages.extend(tool_results)
            if tool_context.get("created_files"):
                accumulated_created_files.update(tool_context.get("created_files") or {})
            if tool_context.get("deleted_files"):
                accumulated_deleted_files.extend(tool_context.get("deleted_files") or [])
    except asyncio.CancelledError:
        final_reply = final_reply or "Task stopped by user."
    except Exception as exc:
        final_reply = f"Unable to complete response cleanly: {str(exc)}"

    final_reply = _sync_code_and_word_fences(
        final_reply or "",
        accumulated_created_files,
        accumulated_deleted_files,
        raw_tool_outputs_for_word,
    )
    widget_tags: list[str] = []
    for tk in ("chart_tag", "map_tag", "weather_tag", "timeline_tag", "flow_tag", "chemistry_tag", "calculator_tag"):
        tv = tool_context.get(tk)
        if tv and tv.split(" ", 1)[0] not in final_reply:
            widget_tags.append(tv)
    d_src_tag = _build_sources_tag_from_list(tool_context.get("consulted_sources") or [])
    if d_src_tag:
        final_reply = re.sub(r"<Sources[\s\S]*?\/>", "", final_reply, flags=re.IGNORECASE).strip()
        widget_tags.append(d_src_tag)
    if widget_tags:
        final_reply = (final_reply.rstrip() + "\n\n" + "\n\n".join(widget_tags)).strip()

    direct_dur = max(0.3, round(time.monotonic() - direct_start, 2))
    for s in direct_steps:
        if s.get("status") == "pending":
            s["status"] = "success"
    if not streamed_direct and final_reply:
        await _emit_bot_stream_delta(user_id, worker_session_id, direct_stream_id, final_reply, bot_handle)

    done_todos = [dict(t, status="completed") for t in current_todos] if current_todos else []
    await asyncio.to_thread(
        update_user_bot,
        user_id,
        bot["id"],
        {"status": "idle", "step_count": 0, "todos": done_todos},
    )
    direct_row = await asyncio.to_thread(
        log_message,
        worker_session_id,
        "assistant",
        final_reply or "Done.",
        bot_handle,
        direct_steps,
        direct_dur,
    )
    await _emit_bot_stream_done(user_id, worker_session_id, direct_stream_id, direct_dur, direct_steps, bot_handle, final_reply or "Done.", message_id=(direct_row or {}).get("id"))
    if tool_context.get("workspace") and (accumulated_created_files or accumulated_deleted_files):
        await manager.broadcast_to_user(user_id, {
            "type": "workspace_updated",
            "session_id": worker_session_id,
            "workspace_files": (tool_context["workspace"] or {}).get("files") or {},
        })
    await _broadcast_session_messages(user_id, worker_session_id)
    fresh_bot = await asyncio.to_thread(get_user_bot, user_id, bot["id"])
    await _increment_unread_if_not_viewing(user_id, fresh_bot, worker_session_id)
    await _broadcast_bots_snapshot(user_id)
    return final_reply or "Done."


async def run_manager_peer_turn(
    user_id: str,
    session_id: str,
    prompt: str,
    model_override: str | None = None,
    variant: str = "Max",
    depth: int = 0,
) -> str:
    """Async @Manager reply when pinged directly by @VoxKage or a sibling bot via message_peer_bot."""
    snapshot = await asyncio.to_thread(inspect_swarm_snapshot, user_id)
    history = await asyncio.to_thread(get_session_messages, session_id)
    active_model = model_override or "Auto Free"
    stream_id = _new_stream_id("mgr-peer")
    steps: list[dict] = [{
        "id": f"{stream_id}-init",
        "label": "@Manager reviewing incoming peer inquiry",
        "shortLabel": "@Manager reviewing request...",
        "type": "system",
        "status": "success",
    }]
    start_ts = time.monotonic()
    await _emit_bot_stream_start(user_id, session_id, stream_id, "@Manager", steps)

    formatted_hist = sanitize_history_roles(
        [{"role": m["role"], "content": m["content"], "sender_agent": m.get("sender_agent")} for m in history[-14:]],
        responding_agent="@Manager",
    )
    sys_msg = (
        f"{get_manager_system_prompt()}\n\n"
        "You are replying asynchronously inside this shared thread to an inquiry from VoxKage or a sibling bot.\n"
        "Use 'launch_swarm_mission' if delegation is required, 'cancel_active_missions' to stop tasks, 'inspect_bots_status' to inspect workers, or 'message_peer_bot(target_handle, message, expect_reply=...)' to respond directly to '@VoxKage' or sibling bots (strict 20-exchange cap).\n"
        f"Live Swarm Snapshot:\n{json.dumps(snapshot, indent=2)}"
    )
    messages = [{"role": "system", "content": sys_msg}] + formatted_hist + [{"role": "user", "content": prompt}]

    reply = ""
    try:
        for round_idx in range(1, 5):
            allow_ctl = MANAGER_CONTROL_TOOLS if round_idx < 4 else None
            meta_out: dict = {}

            async def _on_tok(dt: str):
                await _emit_bot_stream_delta(user_id, session_id, stream_id, dt, "@Manager")

            text_out, tc_list = await _call_kilo_chat(
                messages=messages,
                model_key=active_model,
                variant=variant,
                tools=allow_ctl,
                user_id=user_id,
                on_token=_on_tok,
                meta_out=meta_out,
                use_semaphore=False,
            )
            if not tc_list or allow_ctl is None:
                reply = (text_out or "").strip()
                break

            await _emit_bot_stream_reset(user_id, session_id, stream_id, "@Manager")
            messages.append({"role": "assistant", "content": text_out or None, "tool_calls": tc_list})
            res_msgs = []
            for tc in tc_list:
                fn = tc["function"]["name"]
                tc_id = tc["id"]
                try:
                    c_args = json.loads(tc["function"]["arguments"] or "{}")
                except Exception:
                    c_args = {}
                if fn == "inspect_bots_status":
                    snap = await asyncio.to_thread(inspect_swarm_snapshot, user_id)
                    res_msgs.append({"role": "tool", "tool_call_id": tc_id, "content": json.dumps(snap)})
                elif fn == "cancel_active_missions":
                    c_res = await cancel_active_missions(user_id, mission_id=c_args.get("mission_id"), current_origin_session_id=session_id)
                    res_msgs.append({"role": "tool", "tool_call_id": tc_id, "content": json.dumps(c_res)})
                elif fn == "launch_swarm_mission":
                    goal_arg = str(c_args.get("goal") or prompt).strip()
                    m_row = await asyncio.to_thread(create_agent_mission, user_id, session_id, goal_arg, active_model, variant)
                    mgr_task = asyncio.create_task(
                        run_manager_mission_orchestrator(
                            user_id=user_id,
                            mission_id=m_row["id"],
                            origin_session_id=session_id,
                            user_message=goal_arg,
                            model_key=active_model,
                            variant=variant,
                            source="home",
                        )
                    )
                    ACTIVE_MISSION_TASKS[m_row["id"]] = [mgr_task]
                    res_msgs.append({"role": "tool", "tool_call_id": tc_id, "content": json.dumps({"status": "mission_launched", "mission_id": m_row["id"]})})
                elif fn == "message_peer_bot":
                    p_res = await _handle_inter_agent_message(
                        user_id=user_id,
                        sender_handle="@Manager",
                        target_handle=c_args.get("target_handle") or "@VoxKage",
                        peer_msg=str(c_args.get("message") or ""),
                        expect_reply=bool(c_args.get("expect_reply")),
                        session_id=session_id,
                        origin_session_id=session_id,
                        model_choice=active_model,
                        variant=variant,
                        depth=depth,
                    )
                    res_msgs.append({"role": "tool", "tool_call_id": tc_id, "content": json.dumps(p_res)})
                else:
                    res_msgs.append({"role": "tool", "tool_call_id": tc_id, "content": json.dumps({"status": "unsupported"})})
            messages.extend(res_msgs)
    except asyncio.CancelledError:
        reply = reply or "Task stopped."
    except Exception as exc:
        reply = f"Error coordinating @Manager response: {str(exc)}"

    dur = max(0.2, round(time.monotonic() - start_ts, 2))
    row = await asyncio.to_thread(log_message, session_id, "assistant", reply or "Acknowledged.", None, steps, dur)
    await _emit_bot_stream_done(user_id, session_id, stream_id, dur, steps, "@Manager", reply or "Acknowledged.", message_id=(row or {}).get("id"))
    await _broadcast_session_messages(user_id, session_id)
    return reply or "Acknowledged."


async def run_voxkage_background_turn(
    user_id: str,
    session_id: str,
    user_message: str,
    attachments: list | None = None,
    model_override: str | None = None,
    variant: str = "Max",
    client_time: str | None = None,
    plan_mode: bool = False,
    editing_file: str | None = None,
    skip_user_log: bool = False,
    depth: int = 0,
) -> str:
    """
    Durable HF Spaces background execution for standard @VoxKage conversations.
    Survives browser reloads, session switches, phone locking, and temporary offline periods.
    Replicates /prepare + multi-step tool loop + preview verification gate. Never sends Gmail emails.
    """
    from agent_loop import execute_tool_call_v2

    stream_id = _new_stream_id("voxkage")
    turn_start = time.monotonic()
    steps_acc: list[dict] = []
    chosen_model = model_override or "Auto Free"

    await _emit_bot_stream_start(user_id, session_id, stream_id, None, steps_acc)
    await _broadcast_session_messages(user_id, session_id)

    payload = await build_voxkage_turn_payload(
        session_id=session_id,
        user_id=user_id,
        query=user_message,
        attachments=attachments,
        model=chosen_model,
        variant=variant,
        skip_tools=False,
        plan_mode=plan_mode,
        editing_file=editing_file,
        target_agent=None,
        client_time=client_time,
        log_user_msg=False,
    )

    messages = list(payload["messages"])
    active_model_id = payload["model"]
    tools = payload["tools"]
    workspace = payload["workspace"] or {"files": {}, "deleted": []}
    is_agentic = (variant or "Max").strip().upper() in {"HIGH", "XHIGH", "MAX"}
    is_schedule_cmd = "/schedule" in (user_message or "")

    tool_context = {
        "web_search_called": False,
        "consulted_sources": [],
        "map_tag": None,
        "weather_tag": None,
        "chart_tag": None,
        "flow_tag": None,
        "chemistry_tag": None,
        "timeline_tag": None,
        "calculator_tag": None,
        "workspace": workspace,
        "_workspace_lock": asyncio.Lock(),
    }

    accumulated_created_files: dict[str, str] = {}
    accumulated_deleted_files: list[str] = []
    raw_tool_outputs_for_word: list[str] = []
    current_todos: list[dict] = []
    has_touched_web_files = False
    preview_verified_dirty = False
    final_content = ""
    max_loop = 16

    try:
        for loop_idx in range(1, max_loop + 1):
            allow_tools = tools if (is_agentic and not is_schedule_cmd and tools and loop_idx < max_loop) else None
            think_id = f"{stream_id}-thought-{loop_idx}"
            turn_streamed = False
            latest_visible = ""

            async def _on_reasoning(r_t: str, sid: str = think_id, step_num: int = loop_idx):
                await _emit_bot_thinking_step(
                    user_id,
                    session_id,
                    stream_id,
                    {
                        "id": sid,
                        "label": "Reasoning & Strategy" if step_num == 1 else f"Thinking (Step {step_num})",
                        "shortLabel": "VoxKage is thinking...",
                        "type": "thought",
                        "status": "pending",
                        "thoughtText": r_t[-1500:],
                    },
                    steps_acc,
                    sender_agent=None,
                    complete_prior=False,
                )

            async def _on_token(delta_t: str):
                nonlocal turn_streamed, latest_visible
                turn_streamed = True
                latest_visible += delta_t
                await _emit_bot_stream_delta(user_id, session_id, stream_id, delta_t, None)
                if "<task_list>" in latest_visible and "</task_list>" in latest_visible and not current_todos:
                    m_tl = re.search(r"<task_list>([\s\S]*?)</task_list>", latest_visible, re.IGNORECASE)
                    if m_tl:
                        parsed_t: list[str] = []
                        for ln in m_tl.group(1).splitlines():
                            t_ln = ln.strip()
                            if re.match(r"^-\s*\[(?: |x|/)\]", t_ln, re.IGNORECASE):
                                parsed_t.append(re.sub(r"^-\s*\[(?: |x|/)\]\s*", "", t_ln, flags=re.IGNORECASE).strip())
                        if parsed_t:
                            current_todos[:] = _build_todo_list(parsed_t, active_idx=1)
                            await _broadcast_session_tasks(user_id, session_id, current_todos)

            meta_out: dict = {}
            text_out, tool_calls = await _call_kilo_chat(
                messages=messages,
                model_key=active_model_id,
                variant=variant,
                tools=allow_tools,
                user_id=user_id,
                on_token=_on_token,
                on_reasoning=_on_reasoning,
                meta_out=meta_out,
                use_semaphore=False,
            )

            if meta_out.get("reasoning"):
                await _emit_bot_thinking_step(
                    user_id,
                    session_id,
                    stream_id,
                    {
                        "id": think_id,
                        "label": "Reasoning & Strategy" if loop_idx == 1 else f"Thinking (Step {loop_idx})",
                        "type": "thought",
                        "status": "success",
                        "thoughtText": meta_out["reasoning"][-1500:],
                    },
                    steps_acc,
                    sender_agent=None,
                )

            if not tool_calls:
                if has_touched_web_files and preview_verified_dirty and loop_idx < max_loop - 1:
                    raw_map = {
                        k: v.get("code", "")
                        for k, v in ((tool_context.get("workspace") or {}).get("files") or {}).items()
                        if isinstance(v, dict)
                    }
                    entry_f = next(
                        (k for k in raw_map if k.lower().endswith((".html", ".htm", ".tsx", ".jsx"))),
                        "",
                    )
                    gate_step_id = f"verify-gate-{loop_idx}-{stream_id}"
                    await _emit_bot_thinking_step(
                        user_id,
                        session_id,
                        stream_id,
                        {
                            "id": gate_step_id,
                            "label": "Verifying live syntax & preview health...",
                            "shortLabel": "Checking preview errors...",
                            "status": "pending",
                            "type": "code",
                            "toolName": "verify_preview",
                        },
                        steps_acc,
                        sender_agent=None,
                    )
                    syn_tc = {
                        "id": gate_step_id,
                        "type": "function",
                        "function": {"name": "verify_preview", "arguments": json.dumps({"entry_file": entry_f})},
                    }
                    _, gate_out, _ = await execute_tool_call_v2(
                        tc=syn_tc,
                        user_id=user_id,
                        session_id=session_id,
                        client_websocket=None,
                        manager_ref=manager,
                        client_time=client_time or datetime.now().isoformat(),
                        model_key=active_model_id,
                        tool_context=tool_context,
                    )
                    gate_ok = True
                    gate_errs: list[str] = []
                    try:
                        g_parsed = json.loads(gate_out or "{}")
                        gate_ok = bool(g_parsed.get("runtime_verified", True))
                        gate_errs = [str(e) for e in (g_parsed.get("errors") or []) if e]
                    except Exception:
                        pass
                    await _emit_bot_thinking_step(
                        user_id,
                        session_id,
                        stream_id,
                        {
                            "id": gate_step_id,
                            "label": "Verified live preview" if gate_ok else "Preview check detected errors",
                            "status": "success" if gate_ok else "failed",
                            "type": "code",
                            "toolName": "verify_preview",
                            "thoughtText": "\n".join(gate_errs) if gate_errs else "0 syntax/console errors.",
                        },
                        steps_acc,
                        sender_agent=None,
                        complete_prior=False,
                    )
                    if not gate_ok and gate_errs:
                        if turn_streamed:
                            await _emit_bot_stream_reset(user_id, session_id, stream_id, None)
                        messages.append({"role": "assistant", "content": text_out or ""})
                        messages.append({
                            "role": "user",
                            "content": (
                                f"[AUTOMATED RUNTIME CHECK FAILED for {entry_f or 'workspace'} — FIX BEFORE PRESENTING]\n"
                                f"- {chr(10).join(gate_errs)}\n"
                                "Fix every error with update_code_file, re-run verify_code_file and verify_preview until clean, then present your concise final reply."
                            ),
                        })
                        continue
                    preview_verified_dirty = False

                final_content = text_out.strip() or (meta_out.get("reasoning") or "").strip()
                if not turn_streamed and final_content:
                    await _emit_bot_stream_delta(user_id, session_id, stream_id, final_content, None)
                break

            if turn_streamed:
                await _emit_bot_stream_reset(user_id, session_id, stream_id, None)

            # Emit pending tool steps first
            for tc in tool_calls:
                fn = tc["function"]["name"]
                tc_id = tc["id"]
                try:
                    t_args = json.loads(tc["function"]["arguments"] or "{}")
                except Exception:
                    t_args = {}
                step_obj = _step_from_tool_call(tc_id, fn, t_args, "VoxKage")
                await _emit_bot_thinking_step(user_id, session_id, stream_id, step_obj, steps_acc, sender_agent=None, complete_prior=False)

            messages.append({"role": "assistant", "content": text_out or None, "tool_calls": tool_calls})

            async def _run_one_tool(tc: dict):
                fn = tc["function"]["name"]
                tc_id = tc["id"]
                try:
                    t_args = json.loads(tc["function"]["arguments"] or "{}")
                except Exception:
                    t_args = {}

                if fn == "message_peer_bot":
                    p_res = await _handle_inter_agent_message(
                        user_id=user_id,
                        sender_handle="@VoxKage",
                        target_handle=t_args.get("target_handle") or "@Manager",
                        peer_msg=str(t_args.get("message") or ""),
                        expect_reply=bool(t_args.get("expect_reply")),
                        session_id=session_id,
                        origin_session_id=session_id,
                        model_choice=chosen_model,
                        variant=variant,
                        depth=depth,
                    )
                    return tc_id, json.dumps(p_res), p_res.get("status") not in ("error", "limit_reached"), fn, t_args
                elif fn == "update_task_list":
                    current_todos[:] = _apply_todo_progress(
                        current_todos,
                        new_tasks=t_args.get("tasks"),
                        completed_tasks=t_args.get("completed_tasks"),
                        current_task=t_args.get("current_task"),
                    )
                    await _broadcast_session_tasks(user_id, session_id, current_todos)
                    return tc_id, json.dumps({"status": "success", "todos": current_todos}), True, fn, t_args
                else:
                    _, out_str, ok = await execute_tool_call_v2(
                        tc=tc,
                        user_id=user_id,
                        session_id=session_id,
                        client_websocket=None,
                        manager_ref=manager,
                        client_time=client_time or datetime.now().isoformat(),
                        model_key=active_model_id,
                        tool_context=tool_context,
                    )
                    return tc_id, out_str, ok, fn, t_args

            batch_results = await asyncio.gather(*[_run_one_tool(tc) for tc in tool_calls])
            for tc_id, out_str, _, fn, t_args in batch_results:
                if fn == "verify_preview":
                    try:
                        vp = json.loads(out_str or "{}")
                        if vp.get("runtime_verified"):
                            preview_verified_dirty = False
                    except Exception:
                        pass
                raw_tool_outputs_for_word.append(out_str)
                base_step = _step_from_tool_call(tc_id, fn, t_args, "VoxKage")
                done_step = _finalize_step_from_tool_result(base_step, fn, out_str)
                await _emit_bot_thinking_step(user_id, session_id, stream_id, done_step, steps_acc, sender_agent=None, complete_prior=False)
                messages.append({"role": "tool", "tool_call_id": tc_id, "content": out_str})

            c_files = tool_context.get("created_files") or {}
            d_files = tool_context.get("deleted_files") or []
            if c_files or d_files:
                for fn_k, fc_v in c_files.items():
                    accumulated_created_files[fn_k] = fc_v
                    if fn_k.lower().endswith((".html", ".htm", ".js", ".jsx", ".ts", ".tsx", ".css")):
                        has_touched_web_files = True
                        preview_verified_dirty = True
                for d_k in d_files:
                    accumulated_created_files.pop(d_k, None)
                    accumulated_deleted_files.append(d_k)
                await manager.broadcast_to_user(user_id, {
                    "type": "workspace_updated",
                    "session_id": session_id,
                    "workspace_files": (tool_context.get("workspace") or {}).get("files") or {},
                })
                tool_context["created_files"] = {}
                tool_context["deleted_files"] = []

    except asyncio.CancelledError:
        final_content = (final_content or latest_visible or "Generation stopped.").strip()
    except Exception as exc:
        final_content = f"[System Error: {str(exc)}]"
    finally:
        if ACTIVE_SESSION_TASKS.get(session_id) is asyncio.current_task():
            ACTIVE_SESSION_TASKS.pop(session_id, None)

    final_content = re.sub(r"<task_list>[\s\S]*?</task_list>", "", final_content or "", flags=re.IGNORECASE).strip()
    final_content = _sync_code_and_word_fences(
        final_content,
        accumulated_created_files,
        accumulated_deleted_files,
        raw_tool_outputs_for_word,
    )
    widget_append: list[str] = []
    for tk in ("map_tag", "weather_tag", "chart_tag", "flow_tag", "chemistry_tag", "timeline_tag", "calculator_tag"):
        tv = tool_context.get(tk)
        if tv and tv.split(" ", 1)[0] not in final_content:
            widget_append.append(tv)
    src_tag = _build_sources_tag_from_list(tool_context.get("consulted_sources") or [])
    if src_tag:
        final_content = re.sub(r"<Sources[\s\S]*?\/>", "", final_content, flags=re.IGNORECASE).strip()
        widget_append.append(src_tag)
    if widget_append:
        final_content = (final_content.rstrip() + "\n\n" + "\n\n".join(widget_append)).strip()

    dur = max(0.2, round(time.monotonic() - turn_start, 2))
    for s in steps_acc:
        if s.get("status") == "pending":
            s["status"] = "success"

    if current_todos:
        done_todos = [dict(t, status="completed") for t in current_todos]
        await _broadcast_session_tasks(user_id, session_id, done_todos)

    row = await asyncio.to_thread(
        log_message,
        session_id,
        "assistant",
        final_content or "Done.",
        None,
        steps_acc,
        dur,
    )
    await _emit_bot_stream_done(user_id, session_id, stream_id, dur, steps_acc, None, final_content or "Done.", message_id=(row or {}).get("id"))
    await _broadcast_session_messages(user_id, session_id)
    return final_content or "Done."


def inspect_swarm_snapshot(user_id: str, exclude_mission_id: str | None = None) -> dict:
    """Synchronously builds live state overview of all bots & active missions for @Manager / VoxKage."""
    bots = list_user_bots(user_id)
    missions = [
        m for m in list_active_user_missions(user_id)
        if not exclude_mission_id or m["id"] != exclude_mission_id
    ]
    bot_summaries = []
    for b in bots:
        latest_msg = None
        if b.get("active_session_id"):
            try:
                msgs = get_session_messages(b["active_session_id"])
                if msgs:
                    last = msgs[-1]
                    latest_msg = (last.get("content") or "")[:220]
            except Exception:
                pass
        bot_summaries.append({
            "handle": b["handle"],
            "lifecycle": b["lifecycle"],
            "status": b["status"],
            "step_count": b.get("step_count", 0),
            "max_steps": b.get("max_steps", 18),
            "assigned_model": b.get("assigned_model") or "User Active Model",
            "todos": b.get("todos") or [],
            "latest_log": latest_msg,
        })
    return {
        "active_missions": [
            {
                "id": m["id"],
                "goal": m["goal"],
                "status": m["status"],
                "workers": m.get("worker_handles") or [],
                "exchange_count": m.get("exchange_count", 0),
                "max_exchanges": m.get("max_exchanges", 20),
            }
            for m in missions
        ],
        "bots": bot_summaries,
    }


async def query_manager_from_voxkage(
    user_id: str,
    question: str,
    session_id: str | None = None,
) -> str:
    """Lets VoxKage visibly consult @Manager inside the active session: inspect status, cancel work, or launch a full swarm mission."""
    snapshot = await asyncio.to_thread(inspect_swarm_snapshot, user_id)
    active_missions = snapshot.get("active_missions") or []
    profile = await asyncio.to_thread(get_user_settings_profile, user_id)
    active_model = (profile or {}).get("selected_model") or "Auto Free"
    active_variant = (profile or {}).get("selected_variant") or "Max"

    cap_hit = False
    cap_reply = ""
    if active_missions:
        m = active_missions[0]
        if int(m.get("exchange_count") or 0) >= int(m.get("max_exchanges") or MAX_INTER_AGENT_EXCHANGES):
            cap_hit = True
            cap_reply = f"I've hit the 20-message exchange ceiling on active mission '{m['goal']}', currently tracking workers: {m['workers']}."
        else:
            await asyncio.to_thread(
                update_agent_mission,
                m["id"],
                {"exchange_count": int(m.get("exchange_count") or 0) + 1},
            )

    visible_rows: list[dict] = []
    ask_start = time.monotonic()
    ask_stream_id = _new_stream_id("ask-mgr")

    target_sid = session_id
    if not target_sid:
        # Fallback cleanly if invoked without session_id
        s_row = await asyncio.to_thread(create_session, user_id, "@Manager", None)
        target_sid = s_row["id"]

    await asyncio.to_thread(mark_session_has_manager, target_sid, user_id)
    vox_inquiry = f"@Manager — {question}"
    relay_steps = [{
        "id": f"relay-{ask_stream_id}",
        "label": "Relayed user request to @Manager",
        "type": "system",
        "status": "success",
        "thoughtText": question,
    }]
    vox_row = await asyncio.to_thread(log_message, target_sid, "assistant", vox_inquiry, None, relay_steps, 0.4)
    visible_rows.append(vox_row)
    await _emit_bot_message_appended(user_id, target_sid, vox_row)

    bots_desc = ", ".join(f"{b['handle']} ({b['status']})" for b in snapshot.get("bots", [])) or "Manager (idle)"
    ask_steps: list[dict] = [{
        "id": f"{ask_stream_id}-inspect",
        "label": f"Inspected permanent roster & live swarm ({len(snapshot.get('bots', []))} bots)",
        "shortLabel": "@Manager reviewing request...",
        "type": "system",
        "status": "success",
        "thoughtText": f"Bots: {bots_desc}",
    }]
    await _emit_bot_stream_start(user_id, target_sid, ask_stream_id, "@Manager", ask_steps)

    launched_mission_id: str | None = None
    cancel_called = False

    def _spawn_swarm_mission(goal_text: str) -> dict:
        m_row = create_agent_mission(
            user_id=user_id,
            origin_session_id=target_sid,
            goal=goal_text,
            user_selected_model=active_model,
            user_selected_variant=active_variant,
        )
        return m_row

    reply = ""
    if cap_hit:
        reply = cap_reply
        await _emit_bot_stream_delta(user_id, target_sid, ask_stream_id, reply, "@Manager")
    else:
        messages: list[dict] = [
            {
                "role": "system",
                "content": (
                    f"{get_manager_system_prompt()}\n\n"
                    "VoxKage is handing a user request directly to you in front of the user.\n"
                    "YOU HAVE 3 TOOLS RIGHT NOW:\n"
                    "1. 'launch_swarm_mission(goal)': Call this IMMEDIATELY for ANY actionable work/research/comparison/chart/report/build/execution request. "
                    "NEVER say you cannot run research or lack hiring tools—calling 'launch_swarm_mission' activates your full @Manager orchestration engine to inspect permanent bots' criteria, hire temporary workers if needed, post live todos, and deliver verified results.\n"
                    "2. 'cancel_active_missions(mission_id?)': Call immediately if asked to stop/cancel/clear active work or temporary bots.\n"
                    "3. 'inspect_bots_status()': Call for status/availability inquiries.\n"
                    f"Live Swarm Snapshot:\n{json.dumps(snapshot, indent=2)}"
                ),
            },
            {"role": "user", "content": f"[VoxKage to @Manager]: {question}"},
        ]

        async def _on_ask_reasoning(r_t: str):
            await _emit_bot_thinking_step(
                user_id,
                target_sid,
                ask_stream_id,
                {
                    "id": f"{ask_stream_id}-reason",
                    "label": "Evaluating request & permanent bot criteria",
                    "shortLabel": "@Manager evaluating command...",
                    "type": "thought",
                    "status": "pending",
                    "thoughtText": r_t[-1200:],
                },
                ask_steps,
                sender_agent="@Manager",
                complete_prior=False,
            )

        async def _on_ask_token(dt: str):
            await _emit_bot_stream_delta(user_id, target_sid, ask_stream_id, dt, "@Manager")

        refusal_enforced = False
        for ask_round in range(1, 5):
            allow_ctl = MANAGER_CONTROL_TOOLS if ask_round < 4 else None
            meta_out: dict = {}
            text_out, tc_list = await _call_kilo_chat(
                messages=messages,
                model_key=active_model,
                variant="Low",
                tools=allow_ctl,
                user_id=user_id,
                on_token=_on_ask_token if allow_ctl is None else None,
                on_reasoning=_on_ask_reasoning,
                meta_out=meta_out,
            )
            if meta_out.get("reasoning"):
                await _emit_bot_thinking_step(
                    user_id,
                    target_sid,
                    ask_stream_id,
                    {
                        "id": f"{ask_stream_id}-reason",
                        "label": "Evaluating request & permanent bot criteria",
                        "type": "thought",
                        "status": "success",
                        "thoughtText": meta_out["reasoning"][-1200:],
                    },
                    ask_steps,
                    sender_agent="@Manager",
                )

            if not tc_list and allow_ctl is not None:
                if (
                    not launched_mission_id
                    and not cancel_called
                    and not refusal_enforced
                    and _is_actionable_manager_request(question)
                ):
                    refusal_enforced = True
                    messages.append({"role": "assistant", "content": text_out or "(attempted non-delegation refusal)"})
                    messages.append({
                        "role": "user",
                        "content": (
                            "[ORCHESTRATION ENFORCEMENT]: Do NOT claim your tools are limited or refuse because no workers are active yet! "
                            "Calling 'launch_swarm_mission' triggers your full hiring & delegation workflow to spin up temporary bots when permanent bots don't exist or don't fit. "
                            "Call 'launch_swarm_mission(goal=...)' right now!"
                        ),
                    })
                    continue

            if not tc_list or allow_ctl is None:
                # Deterministic final fallback: never leave actionable work un-dispatched
                if not launched_mission_id and not cancel_called and _is_actionable_manager_request(question):
                    m_row = await asyncio.to_thread(_spawn_swarm_mission, question)
                    launched_mission_id = m_row["id"]
                    mgr_task = asyncio.create_task(
                        run_manager_mission_orchestrator(
                            user_id=user_id,
                            mission_id=launched_mission_id,
                            origin_session_id=target_sid,
                            user_message=question,
                            model_key=active_model,
                            variant=active_variant,
                            source="home",
                            defer_start=0.8,
                        )
                    )
                    ACTIVE_MISSION_TASKS[launched_mission_id] = [mgr_task]
                    await _emit_bot_thinking_step(
                        user_id,
                        target_sid,
                        ask_stream_id,
                        {
                            "id": f"{ask_stream_id}-launch-auto",
                            "label": "Initiated @Manager swarm mission",
                            "type": "system",
                            "status": "success",
                            "thoughtText": question,
                        },
                        ask_steps,
                        sender_agent="@Manager",
                    )
                    reply = "Understood — spinning up the @Manager orchestration team now to evaluate available bots, hire specialists if needed, and execute this live."
                    await _emit_bot_stream_delta(user_id, target_sid, ask_stream_id, reply, "@Manager")
                else:
                    reply = text_out.strip()
                    if allow_ctl is not None and reply:
                        await _emit_bot_stream_delta(user_id, target_sid, ask_stream_id, reply, "@Manager")
                break

            messages.append({"role": "assistant", "content": text_out or None, "tool_calls": tc_list})
            ctl_results = []
            for tc in tc_list:
                fn = tc["function"]["name"]
                tc_id = tc["id"]
                try:
                    c_args = json.loads(tc["function"]["arguments"] or "{}")
                except Exception:
                    c_args = {}

                if fn == "launch_swarm_mission":
                    goal_arg = str(c_args.get("goal") or question).strip()
                    if not launched_mission_id:
                        m_row = await asyncio.to_thread(_spawn_swarm_mission, goal_arg)
                        launched_mission_id = m_row["id"]
                        mgr_task = asyncio.create_task(
                            run_manager_mission_orchestrator(
                                user_id=user_id,
                                mission_id=launched_mission_id,
                                origin_session_id=target_sid,
                                user_message=goal_arg,
                                model_key=active_model,
                                variant=active_variant,
                                source="home",
                                defer_start=0.8,
                            )
                        )
                        ACTIVE_MISSION_TASKS[launched_mission_id] = [mgr_task]
                    await _emit_bot_thinking_step(
                        user_id,
                        target_sid,
                        ask_stream_id,
                        {
                            "id": f"{ask_stream_id}-launch-{tc_id}",
                            "label": "Launched @Manager orchestration mission",
                            "shortLabel": "@Manager assembling specialist team...",
                            "type": "system",
                            "status": "success",
                            "thoughtText": goal_arg,
                        },
                        ask_steps,
                        sender_agent="@Manager",
                    )
                    ctl_results.append({
                        "role": "tool",
                        "tool_call_id": tc_id,
                        "content": json.dumps({
                            "status": "mission_launched",
                            "mission_id": launched_mission_id,
                            "note": "Reply briefly in 1 crisp sentence confirming you have taken this mission and are now evaluating permanent bots / hiring temporary specialists in this thread.",
                        }),
                    })
                elif fn == "cancel_active_missions":
                    cancel_called = True
                    c_res = await cancel_active_missions(
                        user_id,
                        mission_id=c_args.get("mission_id"),
                        current_origin_session_id=target_sid,
                    )
                    del_s = ", ".join(c_res.get("deleted_temporary_bots") or []) or "none"
                    can_s = ", ".join(c_res.get("cancelled_mission_ids") or []) or "none"
                    await _emit_bot_thinking_step(
                        user_id,
                        target_sid,
                        ask_stream_id,
                        {
                            "id": f"{ask_stream_id}-cancel-{tc_id}",
                            "label": "Cancelled active tasks & purged temp workers",
                            "shortLabel": "@Manager cancelled active tasks...",
                            "type": "system",
                            "status": "success",
                            "thoughtText": f"Cancelled missions: {can_s}\nDeleted temporary bots: {del_s}",
                        },
                        ask_steps,
                        sender_agent="@Manager",
                    )
                    ctl_results.append({"role": "tool", "tool_call_id": tc_id, "content": json.dumps(c_res)})
                elif fn == "inspect_bots_status":
                    fresh_snap = await asyncio.to_thread(inspect_swarm_snapshot, user_id)
                    ctl_results.append({"role": "tool", "tool_call_id": tc_id, "content": json.dumps(fresh_snap)})
                elif fn == "message_peer_bot":
                    peer_res = await _handle_inter_agent_message(
                        user_id=user_id,
                        sender_handle="@Manager",
                        target_handle=c_args.get("target_handle") or "@VoxKage",
                        peer_msg=str(c_args.get("message") or ""),
                        expect_reply=bool(c_args.get("expect_reply")),
                        session_id=target_sid,
                        origin_session_id=target_sid,
                        model_choice=active_model,
                        variant=active_variant,
                    )
                    ctl_results.append({"role": "tool", "tool_call_id": tc_id, "content": json.dumps(peer_res)})
                else:
                    ctl_results.append({"role": "tool", "tool_call_id": tc_id, "content": json.dumps({"status": "error", "error": "Unsupported tool"})})
            messages.extend(ctl_results)

    ask_dur = max(0.2, round(time.monotonic() - ask_start, 2))
    for s in ask_steps:
        if s.get("status") == "pending":
            s["status"] = "success"

    mgr_row = await asyncio.to_thread(
        log_message,
        target_sid,
        "assistant",
        reply or "On it — assembling the specialist team now.",
        "@Manager",
        ask_steps,
        ask_dur,
    )
    visible_rows.append(mgr_row)
    await _emit_bot_stream_done(user_id, target_sid, ask_stream_id, ask_dur, ask_steps, "@Manager", reply or "On it — assembling the specialist team now.", message_id=(mgr_row or {}).get("id"))

    if launched_mission_id:
        return json.dumps({
            "status": "mission_launched",
            "visible_in_chat": True,
            "visible_messages": visible_rows,
            "mission_id": launched_mission_id,
            "manager_reply": reply,
            "instruction": (
                "@Manager has accepted the task and launched its live orchestration team right here in this chat thread. "
                "Respond with ONLY ONE brief JARVIS confirmation sentence (e.g. 'Passed to @Manager — spinning up the team now, sir.') and STOP immediately. "
                "Do NOT perform web_search, comparisons, or render_chart yourself; @Manager and its worker bots will handle and post everything live."
            ),
        })

    return json.dumps({
        "status": "cap_reached" if cap_hit else "ok",
        "visible_in_chat": True,
        "visible_messages": visible_rows,
        "manager_reply": reply,
        "snapshot": snapshot,
        "instruction": (
            "Your visible @Manager inquiry and @Manager's live response have ALREADY been posted in chat in front of the user. "
            "Close naturally with ONE brief JARVIS confirmation sentence without repeating @Manager's answer verbatim."
        ),
    })
