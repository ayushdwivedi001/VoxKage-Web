import os
import re
import time
import uuid
import shutil
import asyncio
from datetime import datetime, timedelta, timezone
from typing import Optional
from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Query
from jose import jwt, JWTError

from auth import get_current_user, SECRET_KEY, ALGORITHM
from database import (
    list_sessions, create_session, mark_session_has_manager, get_session, get_session_messages,
    delete_session, update_session_name, toggle_session_star, log_message,
    edit_message_and_truncate, log_message_feedback_db,
    clone_session_for_user, get_user_settings_profile, save_user_settings_profile,
    get_session_workspace, save_session_workspace
)
from config import calculate_context_percent, manager
from models_schemas import (
    PreparePayloadRequest, ExecuteToolsRequest, LogAssistantResponseRequest,
    EditMessageRequest, FeedbackRequest, RunSessionBackgroundRequest
)

router = APIRouter(tags=["sessions"])


@router.get("/sessions")
def get_sessions(user: str = Depends(get_current_user)):
    return list_sessions(user)


@router.post("/sessions")
def post_session(
    name: str = "New Chat",
    bot_id: Optional[str] = None,
    user: str = Depends(get_current_user)
):
    return create_session(user, name, bot_id=bot_id)


def _verify_share_token(session_id: str, share_token: str) -> dict:
    """Validate an HS256 chat share token and enforce session_id binding."""
    if not share_token or not share_token.strip():
        raise HTTPException(status_code=403, detail="Missing share token.")
    try:
        payload = jwt.decode(share_token.strip(), SECRET_KEY, algorithms=[ALGORITHM])
    except JWTError:
        raise HTTPException(status_code=403, detail="Invalid or expired share link.")

    if payload.get("purpose") != "chat_share" or payload.get("session_id") != session_id or not payload.get("owner"):
        raise HTTPException(status_code=403, detail="Invalid share link for this conversation.")
    return payload


@router.post("/sessions/{session_id}/share")
def create_session_share(session_id: str, user: str = Depends(get_current_user)):
    """Mint a signed share token for a session owned by the authenticated user."""
    get_session(session_id, user)
    expire = datetime.now(timezone.utc) + timedelta(days=90)
    token = jwt.encode(
        {
            "purpose": "chat_share",
            "session_id": session_id,
            "owner": user,
            "exp": expire,
        },
        SECRET_KEY,
        algorithm=ALGORITHM,
    )
    return {
        "share_token": token,
        "share_path": f"/{session_id}?share={token}",
    }


@router.get("/sessions/shared/{session_id}")
def get_shared_session(session_id: str, share_token: str = Query(..., min_length=1)):
    """Return a sanitized read-only view of a shared session validated by signed token."""
    payload = _verify_share_token(session_id, share_token)
    owner = payload["owner"]
    session = get_session(session_id, owner)
    messages = get_session_messages(session_id)
    workspace = get_session_workspace(session_id, owner)
    percent = calculate_context_percent(messages)
    sanitized_session = {
        "id": session.get("id"),
        "name": session.get("name") or "Shared Chat",
        "created_at": session.get("created_at"),
    }
    return {
        "session": sanitized_session,
        "messages": messages,
        "workspace_files": workspace.get("files") or {},
        "context_percent": percent,
        "shared": True,
    }


@router.post("/sessions/shared/clone")
def clone_shared_session(body: dict, user: str = Depends(get_current_user)):
    """Clone a shared session into the authenticated recipient's own sessions."""
    session_id = (body.get("session_id") or "").strip()
    share_token = (body.get("share_token") or "").strip()
    if not session_id or not share_token:
        raise HTTPException(status_code=400, detail="session_id and share_token are required.")

    payload = _verify_share_token(session_id, share_token)
    owner = payload["owner"]

    # Verify source session still exists under owner
    get_session(session_id, owner)

    if user == owner:
        return {"session_id": session_id, "already_owned": True}

    profile = get_user_settings_profile(user) or {}
    cloned_shares = profile.get("cloned_shares") or {}
    existing_cloned_id = cloned_shares.get(session_id)
    if existing_cloned_id:
        try:
            get_session(existing_cloned_id, user)
            return {"session_id": existing_cloned_id, "already_cloned": True}
        except HTTPException:
            pass

    new_session = clone_session_for_user(session_id, owner, user)
    cloned_shares[session_id] = new_session["id"]
    profile["cloned_shares"] = cloned_shares
    save_user_settings_profile(user, profile)

    return {"session_id": new_session["id"], "already_cloned": False}


@router.get("/sessions/{session_id}")
def get_single_session(session_id: str, user: str = Depends(get_current_user)):
    from swarm_orchestrator import ACTIVE_SESSION_STREAMS
    session = get_session(session_id, user)
    messages = get_session_messages(session_id)
    workspace = get_session_workspace(session_id, user)
    percent = calculate_context_percent(messages)
    return {
        "session": session,
        "messages": messages,
        "workspace_files": workspace.get("files") or {},
        "context_percent": percent,
        "active_stream": ACTIVE_SESSION_STREAMS.get(session_id)
    }


@router.post("/sessions/{session_id}/upload")
async def upload_session_file(
    session_id: str,
    file: UploadFile = File(...),
    user: str = Depends(get_current_user)
):
    file.file.seek(0, 2)
    size = file.file.tell()
    file.file.seek(0)
    if size > 50 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="File size exceeds maximum limit of 50MB.")

    timestamp = int(time.time())
    unique_id = uuid.uuid4().hex[:6]
    safe_filename = f"{timestamp}-{unique_id}-{file.filename}"

    session_dir = os.path.join("uploads", str(session_id))
    os.makedirs(session_dir, exist_ok=True)
    file_path = os.path.join(session_dir, safe_filename)

    with open(file_path, "wb") as f:
        content = await file.read()
        f.write(content)

    num_pages = None
    _, ext = os.path.splitext(file.filename.lower())
    if ext == ".pdf":
        try:
            import pypdf
            reader = pypdf.PdfReader(file_path)
            num_pages = len(reader.pages)
        except Exception as e:
            print(f"Error reading PDF page count: {e}")

    url = f"/uploads/{session_id}/{safe_filename}"

    return {
        "filename": safe_filename,
        "original_name": file.filename,
        "url": url,
        "type": file.content_type or "application/octet-stream",
        "size": size,
        "num_pages": num_pages
    }


@router.delete("/sessions/{session_id}/files/{filename}")
def delete_session_file(session_id: str, filename: str, user: str = Depends(get_current_user)):
    file_path = os.path.join("uploads", str(session_id), filename)
    if os.path.exists(file_path):
        try:
            os.remove(file_path)
            return {"status": "success", "detail": f"File {filename} deleted."}
        except Exception as e:
            raise HTTPException(status_code=500, detail=f"Failed to delete file: {e}")
    raise HTTPException(status_code=404, detail="File not found.")


@router.post("/sessions/{session_id}/adopt-draft/{draft_id}")
def adopt_draft_files(session_id: str, draft_id: str, user: str = Depends(get_current_user)):
    draft_dir = os.path.join("uploads", str(draft_id))
    session_dir = os.path.join("uploads", str(session_id))
    if os.path.exists(draft_dir):
        os.makedirs(session_dir, exist_ok=True)
        for filename in os.listdir(draft_dir):
            src = os.path.join(draft_dir, filename)
            dst = os.path.join(session_dir, filename)
            if os.path.exists(dst):
                os.remove(dst)
            shutil.move(src, dst)
        try:
            shutil.rmtree(draft_dir)
        except Exception:
            pass
        return {"status": "success", "detail": "Draft files adopted successfully."}
    return {"status": "success", "detail": "No draft files to adopt."}


@router.delete("/sessions/{session_id}")
async def delete_single_session(session_id: str, user: str = Depends(get_current_user)):
    res = await asyncio.to_thread(delete_session, session_id, user)

    session_dir = os.path.join("uploads", str(session_id))
    if os.path.exists(session_dir):
        try:
            shutil.rmtree(session_dir)
            print(f"[+] Cleaned up uploads folder for deleted session: {session_id}")
        except Exception as e:
            print(f"[-] Failed to delete uploads folder: {e}")

    try:
        from database import list_user_bots
        bots = await asyncio.to_thread(list_user_bots, user)
        await manager.broadcast_to_user(user, {"type": "bots_updated", "bots": bots})
    except Exception:
        pass

    return res


@router.put("/sessions/{session_id}/rename")
def rename_session(session_id: str, name: str, user: str = Depends(get_current_user)):
    return update_session_name(session_id, user, name)


@router.put("/sessions/{session_id}/star")
def star_session_endpoint(session_id: str, starred: bool, user: str = Depends(get_current_user)):
    return toggle_session_star(session_id, user, starred)


@router.post("/sessions/{session_id}/prepare")
async def prepare_agent_payload(
    session_id: str,
    req: PreparePayloadRequest,
    user: str = Depends(get_current_user)
):
    from swarm_orchestrator import build_voxkage_turn_payload
    built = await build_voxkage_turn_payload(
        session_id=session_id,
        user_id=user,
        query=req.message,
        attachments=req.attachments,
        model=req.model,
        variant=req.variant,
        skip_tools=bool(req.skip_tools),
        plan_mode=bool(req.plan_mode),
        editing_file=req.editing_file,
        target_agent=req.target_agent,
        client_time=req.client_time,
        log_user_msg=True,
    )
    return {
        "model": built["model"],
        "messages": built["messages"],
        "tools": built["tools"],
        "variant_overrides": built["variant_overrides"],
        "responding_agent": built["responding_agent"],
    }


@router.post("/sessions/{session_id}/run")
async def run_session_background(
    session_id: str,
    req: RunSessionBackgroundRequest,
    user: str = Depends(get_current_user),
):
    """Runs @VoxKage asynchronously on HF Spaces so responses finish even if tab/phone disconnects."""
    from swarm_orchestrator import (
        ACTIVE_SESSION_TASKS,
        _extract_attachments_for_prompt,
        run_voxkage_background_turn,
    )
    from database import reset_session_exchange_count

    query = (req.message or "").strip()
    if not query:
        raise HTTPException(status_code=400, detail="Message cannot be empty.")

    await asyncio.to_thread(get_session, session_id, user)

    existing_task = ACTIVE_SESSION_TASKS.pop(session_id, None)
    if existing_task and not existing_task.done():
        existing_task.cancel()

    if not req.skip_user_log:
        _, xml_block = await _extract_attachments_for_prompt(session_id, req.attachments or [], req.model or "kilo-auto/free")
        db_content = f"{query}\n\n{xml_block}" if xml_block else query
        await asyncio.to_thread(log_message, session_id, "user", db_content)
        await asyncio.to_thread(reset_session_exchange_count, session_id, user)

    task = asyncio.create_task(
        run_voxkage_background_turn(
            user_id=user,
            session_id=session_id,
            user_message=query,
            attachments=req.attachments or [],
            model_override=req.model or "kilo-auto/free",
            variant=req.variant or "Max",
            client_time=req.client_time,
            plan_mode=bool(req.plan_mode),
            editing_file=req.editing_file,
            skip_user_log=bool(req.skip_user_log),
        )
    )
    ACTIVE_SESSION_TASKS[session_id] = task
    return {"status": "running", "session_id": session_id}


@router.post("/sessions/{session_id}/cancel")
async def cancel_session_background(
    session_id: str,
    user: str = Depends(get_current_user),
):
    from swarm_orchestrator import ACTIVE_SESSION_TASKS
    await asyncio.to_thread(get_session, session_id, user)
    task = ACTIVE_SESSION_TASKS.pop(session_id, None)
    if task and not task.done():
        task.cancel()
    return {"status": "cancelled", "session_id": session_id}


@router.post("/sessions/{session_id}/execute-tools")
async def execute_agent_tools(
    session_id: str,
    req: ExecuteToolsRequest,
    user: str = Depends(get_current_user)
):
    from agent_loop import execute_tool_call_v2
    workspace = await asyncio.to_thread(get_session_workspace, session_id, user)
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

    tasks = [
        execute_tool_call_v2(
            tc=tc,
            user_id=user,
            session_id=session_id,
            client_websocket=None,
            manager_ref=manager,
            client_time=datetime.now().isoformat(),
            model_key="kilo-auto/free",
            tool_context=tool_context
        ) for tc in req.tool_calls
    ]

    results = await asyncio.gather(*tasks)

    response_list = []
    for tc_id, out, success in results:
        response_list.append({
            "role": "tool",
            "tool_call_id": tc_id,
            "content": out
        })

    consulted_sources = tool_context.get("consulted_sources") or []
    web_search_called = tool_context.get("web_search_called") or False
    sources_tag = None
    if web_search_called or consulted_sources:
        if not consulted_sources:
            consulted_sources.append({"title": "Google Search", "url": "https://www.google.com"})
        seen_urls = set()
        unique_sources = []
        for s in consulted_sources:
            if s.get("url") and s["url"] not in seen_urls:
                seen_urls.add(s["url"])
                unique_sources.append(s)
        if unique_sources:
            sources_parts = []
            for s in unique_sources:
                t_clean = str(s.get("title", "")).replace("|", "-").replace("<", "").replace(">", "").replace('"', '&quot;')
                u_clean = str(s.get("url", "")).replace("|", "%7C").replace('"', '&quot;')
                snip_clean = str(s.get("snippet", "empty")).replace("|", "-").replace("<", "").replace(">", "").replace('"', '&quot;').replace("\n", " ")
                sources_parts.append(f"{t_clean}|{u_clean}|{snip_clean}")
            sources_str = "||".join(sources_parts)
            sources_tag = f'<Sources data="{sources_str}" />'

    tags = {
        "map_tag": tool_context.get("map_tag"),
        "weather_tag": tool_context.get("weather_tag"),
        "chart_tag": tool_context.get("chart_tag"),
        "flow_tag": tool_context.get("flow_tag"),
        "chemistry_tag": tool_context.get("chemistry_tag"),
        "timeline_tag": tool_context.get("timeline_tag"),
        "calculator_tag": tool_context.get("calculator_tag"),
        "sources_tag": sources_tag
    }

    created_files = tool_context.get("created_files", {})
    deleted_files = tool_context.get("deleted_files", [])
    final_ws_files = (tool_context.get("workspace") or {}).get("files") or {}

    return {
        "results": response_list,
        "tags": tags,
        "created_files": created_files,
        "deleted_files": deleted_files,
        "workspace_files": final_ws_files
    }


@router.post("/sessions/{session_id}/log")
async def log_agent_response(
    session_id: str,
    req: LogAssistantResponseRequest,
    user: str = Depends(get_current_user)
):
    import re
    final_content = req.content or ""
    if req.created_files and isinstance(req.created_files, dict):
        for fname, fcode in req.created_files.items():
            if not fname or not fcode:
                continue
            ext = fname.split(".")[-1].lower() if "." in fname else "txt"
            lang_tag = "html" if ext == "html" else "css" if ext == "css" else "python" if ext == "py" else "javascript" if ext in ["js", "jsx"] else "typescript" if ext in ["ts", "tsx"] else ext
            code_block_header = f"```{lang_tag} {fname}"
            replacement_block = f"{code_block_header}\n{fcode}\n```"
            existing_pattern = re.compile(rf"```{re.escape(lang_tag)}\s+{re.escape(fname)}\r?\n[\s\S]*?```")
            if existing_pattern.search(final_content):
                final_content = existing_pattern.sub(lambda _: replacement_block, final_content, count=1)
            else:
                final_content += f"\n\n{replacement_block}"

    if req.workspace_snapshot and isinstance(req.workspace_snapshot, dict):
        try:
            ws = await asyncio.to_thread(get_session_workspace, session_id, user)
            ws_files = ws.setdefault("files", {})
            for fn, meta in req.workspace_snapshot.items():
                if fn in ws_files and isinstance(meta, dict):
                    if "runtime_verified" in meta:
                        ws_files[fn]["runtime_verified"] = bool(meta["runtime_verified"])
                    if "verified" in meta:
                        ws_files[fn]["verified"] = bool(meta["verified"])
            await asyncio.to_thread(save_session_workspace, session_id, ws, user)
        except Exception as e:
            print(f"[-] Workspace snapshot sync warning: {e}")

    asyncio.create_task(
        asyncio.to_thread(
            log_message,
            session_id,
            "assistant",
            final_content,
            req.sender_agent,
            req.thinking_steps,
            req.thinking_duration,
        )
    )
    return {"status": "success"}


@router.post("/sessions/{session_id}/compact")
async def compact_session_endpoint(
    session_id: str,
    body: dict = {},
    user: str = Depends(get_current_user)
):
    from compaction import compact_session_history
    model_key = body.get("model", "kilo-auto/free")

    log_message(session_id, "user", "/compact")

    summary = await compact_session_history(
        session_id=session_id,
        user_id=user,
        model_key=model_key,
        manager_ref=manager,
        client_websocket=None
    )

    confirm_header = "\n[Chat history has been successfully compacted.]\n\n**Compaction Summary Brief:**\n"
    confirm_footer = "\n"
    full_compact_msg = f"{confirm_header}{summary}{confirm_footer}"

    log_message(session_id, "assistant", full_compact_msg)

    latest_msgs = get_session_messages(session_id)
    new_percent = calculate_context_percent(latest_msgs)

    return {
        "summary": summary,
        "full_message": full_compact_msg,
        "messages": latest_msgs,
        "context_percent": new_percent
    }


@router.put("/sessions/{session_id}/messages/{message_id}/edit")
def edit_session_message(
    session_id: str,
    message_id: str,
    req: EditMessageRequest,
    user: str = Depends(get_current_user)
):
    return edit_message_and_truncate(session_id, message_id, req.new_content)


@router.post("/sessions/{session_id}/messages/{message_id}/feedback")
def log_message_feedback(
    session_id: str,
    message_id: str,
    req: FeedbackRequest,
    user: str = Depends(get_current_user)
):
    return log_message_feedback_db(session_id, message_id, req.feedback_type, req.comments)
