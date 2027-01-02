import os
import httpx
import time
from supabase import create_client, Client, ClientOptions
from fastapi import HTTPException
from dotenv import load_dotenv

# Load local environment variables from current backend/.env file
env_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env")
load_dotenv(dotenv_path=env_path)

SUPABASE_URL = os.getenv("SUPABASE_URL")
SUPABASE_KEY = os.getenv("SUPABASE_KEY")

_client: Client | None = None

def execute_with_retry(builder, retries=3, delay=1.0):
    for attempt in range(retries):
        try:
            return builder.execute()
        except Exception as e:
            if attempt == retries - 1:
                raise e
            time.sleep(delay)

def get_db() -> Client:
    global _client
    if _client is not None:
        return _client

    if not SUPABASE_URL or not SUPABASE_KEY:
        raise HTTPException(
            status_code=500,
            detail="Supabase credentials (SUPABASE_URL, SUPABASE_KEY) are not set in backend environment."
        )
    try:
        custom_client = httpx.Client(
            http2=False,
            timeout=30.0,
            limits=httpx.Limits(max_connections=20, max_keepalive_connections=10)
        )
        options = ClientOptions(httpx_client=custom_client)
        _client = create_client(SUPABASE_URL, SUPABASE_KEY, options=options)
        return _client
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to connect to Supabase: {str(e)}")

# --- Session Management ---
def create_session(user_id: str, name: str = "New Chat", bot_id: str | None = None) -> dict:
    db = get_db()
    clean_bot_id = bot_id.strip() if bot_id and bot_id.strip() else None
    data = {
        "name": name,
        "user_id": user_id,
        "bot_id": clean_bot_id,
        "has_manager": bool(clean_bot_id and clean_bot_id.lstrip("@").lower() == "manager"),
        "participating_bots": [],
    }
    res = execute_with_retry(db.table("sessions").insert(data))
    if not res.data:
        raise HTTPException(status_code=500, detail="Failed to create session.")
    return res.data[0]


def mark_session_has_manager(session_id: str, user_id: str) -> None:
    try:
        db = get_db()
        execute_with_retry(
            db.table("sessions")
            .update({"has_manager": True})
            .eq("id", session_id)
            .eq("user_id", user_id)
        )
    except Exception as e:
        print(f"[-] Warning: Failed to mark session {session_id} has_manager: {e}")


def mark_session_participant(session_id: str, user_id: str, bot_handle: str) -> None:
    """Adds a non-Manager bot handle to sessions.participating_bots cleanly."""
    clean_h = normalize_bot_handle(bot_handle)
    if not clean_h or clean_h.lower() == "@manager":
        return
    try:
        sess = get_session(session_id, user_id)
        existing = list(sess.get("participating_bots") or [])
        if clean_h not in existing:
            existing.append(clean_h)
            db = get_db()
            execute_with_retry(
                db.table("sessions")
                .update({"participating_bots": existing})
                .eq("id", session_id)
                .eq("user_id", user_id)
            )
    except Exception as e:
        print(f"[-] Warning: Failed to mark session participant {clean_h}: {e}")


def increment_session_exchange_count(session_id: str, user_id: str) -> int:
    try:
        sess = get_session(session_id, user_id)
        new_count = int(sess.get("agent_exchange_count") or 0) + 1
        db = get_db()
        execute_with_retry(
            db.table("sessions")
            .update({"agent_exchange_count": new_count})
            .eq("id", session_id)
            .eq("user_id", user_id)
        )
        return new_count
    except Exception as e:
        print(f"[-] Warning: Failed to increment session exchange count: {e}")
        return 1


def reset_session_exchange_count(session_id: str, user_id: str) -> None:
    try:
        db = get_db()
        execute_with_retry(
            db.table("sessions")
            .update({"agent_exchange_count": 0})
            .eq("id", session_id)
            .eq("user_id", user_id)
        )
    except Exception:
        pass

def list_sessions(user_id: str) -> list:
    db = get_db()
    res = execute_with_retry(db.table("sessions").select("*").eq("user_id", user_id).order("created_at", desc=True))
    return res.data or []

def get_session(session_id: str, user_id: str) -> dict:
    db = get_db()
    res = execute_with_retry(db.table("sessions").select("*").eq("id", session_id).eq("user_id", user_id))
    if not res.data:
        raise HTTPException(status_code=404, detail="Session not found.")
    return res.data[0]

def update_session_name(session_id: str, user_id: str, name: str) -> dict:
    db = get_db()
    res = execute_with_retry(db.table("sessions").update({"name": name}).eq("id", session_id).eq("user_id", user_id))
    if not res.data:
        raise HTTPException(status_code=404, detail="Session not found or rename failed.")
    return res.data[0]

def delete_session(session_id: str, user_id: str) -> dict:
    db = get_db()
    # Clear dangling active_session_id references on any VoxBots before deleting the session row
    try:
        execute_with_retry(
            db.table("vox_bots")
            .update({"active_session_id": None})
            .eq("user_id", user_id)
            .eq("active_session_id", session_id)
        )
    except Exception as e:
        print(f"[-] Warning: Failed to clear active_session_id on bots for deleted session {session_id}: {e}")
    res = execute_with_retry(db.table("sessions").delete().eq("id", session_id).eq("user_id", user_id))
    try:
        delete_session_workspace(session_id)
    except Exception as e:
        print(f"[-] Warning: Failed to delete workspace record for {session_id}: {e}")
    return {"status": "success", "deleted_session_id": session_id}

def toggle_session_star(session_id: str, user_id: str, is_starred: bool) -> dict:
    db = get_db()
    res = execute_with_retry(db.table("sessions").update({"is_starred": is_starred}).eq("id", session_id).eq("user_id", user_id))
    if not res.data:
        raise HTTPException(status_code=404, detail="Session not found or star toggle failed.")
    return res.data[0]

# --- Messages Management ---
def log_message(
    session_id: str,
    role: str,
    content: str,
    sender_agent: str | None = None,
    thinking_steps: list | None = None,
    thinking_duration: float | None = None,
) -> dict:
    db = get_db()
    data: dict = {
        "session_id": session_id,
        "role": role,
        "content": content,
    }
    if sender_agent:
        data["sender_agent"] = sender_agent
    if thinking_steps is not None:
        data["thinking_steps"] = thinking_steps
    if thinking_duration is not None:
        data["thinking_duration"] = round(float(thinking_duration), 2)
    res = execute_with_retry(db.table("messages").insert(data))
    if not res.data:
        raise HTTPException(status_code=500, detail="Failed to log message.")
    return res.data[0]


def clone_session_for_user(source_session_id: str, source_owner_id: str, target_user_id: str) -> dict:
    """Clone an existing session, its messages, and uploaded files into another user's workspace."""
    import shutil
    from datetime import datetime, timedelta, timezone

    source_session = get_session(source_session_id, source_owner_id)
    source_messages = get_session_messages(source_session_id)

    new_session = create_session(target_user_id, source_session.get("name") or "Shared Chat")
    new_session_id = new_session["id"]

    src_uploads = os.path.join("uploads", str(source_session_id))
    dst_uploads = os.path.join("uploads", str(new_session_id))
    if os.path.exists(src_uploads):
        shutil.copytree(src_uploads, dst_uploads, dirs_exist_ok=True)

    if source_messages:
        db = get_db()
        base_time = datetime.now(timezone.utc)
        src_prefix = f"/uploads/{source_session_id}/"
        dst_prefix = f"/uploads/{new_session_id}/"
        rows = []
        for idx, msg in enumerate(source_messages):
            content = (msg.get("content") or "").replace(src_prefix, dst_prefix)
            row = {
                "session_id": new_session_id,
                "role": msg.get("role", "assistant"),
                "content": content,
                "timestamp": (base_time + timedelta(milliseconds=idx)).isoformat(),
            }
            if msg.get("sender_agent"):
                row["sender_agent"] = msg["sender_agent"]
            if msg.get("thinking_steps") is not None:
                row["thinking_steps"] = msg["thinking_steps"]
            if msg.get("thinking_duration") is not None:
                row["thinking_duration"] = msg["thinking_duration"]
            rows.append(row)
        execute_with_retry(db.table("messages").insert(rows))

    try:
        src_workspace = get_session_workspace(source_session_id, source_owner_id)
        if src_workspace.get("files") or src_workspace.get("deleted"):
            save_session_workspace(new_session_id, src_workspace, target_user_id)
    except Exception as e:
        print(f"[-] Warning: Failed to clone workspace for {source_session_id}: {e}")

    return new_session

def get_session_messages(session_id: str) -> list:
    db = get_db()
    res = execute_with_retry(db.table("messages").select("*").eq("session_id", session_id).order("timestamp", desc=False))
    return res.data or []

def edit_message_and_truncate(session_id: str, message_id: str, new_content: str) -> dict:
    import re
    import uuid as _uuid
    db = get_db()

    # --- Resolve client IDs to real DB UUIDs ---
    # Frontend generates IDs like "user-1783042764666" or "assistant-1783042764666".
    # Supabase messages.id is a UUID — we must resolve to real UUID first.
    real_message_id = message_id
    is_client_id = False
    try:
        _uuid.UUID(message_id)  # will throw if not a valid UUID
    except (ValueError, AttributeError):
        is_client_id = True

    if is_client_id:
        # Extract embedded timestamp from "user-TIMESTAMP" or "assistant-TIMESTAMP"
        ts_match = re.search(r'-(\d{10,15})$', message_id)
        if not ts_match:
            raise HTTPException(status_code=400, detail=f"Cannot resolve message_id to a database record: {message_id}")
        
        ts_ms = int(ts_match.group(1))
        # Determine role from prefix
        role = "user" if message_id.startswith("user-") else "assistant"
        
        # Query all messages in this session with matching role, ordered by timestamp
        all_msgs_res = execute_with_retry(
            db.table("messages")
            .select("id, timestamp, role")
            .eq("session_id", session_id)
            .eq("role", role)
            .order("timestamp", desc=False)
        )
        if not all_msgs_res.data:
            raise HTTPException(status_code=404, detail=f"No {role} messages found in session to resolve against.")
        
        # Find the message whose timestamp is closest to ts_ms
        from datetime import datetime, timezone, timedelta
        target_dt = datetime.fromtimestamp(ts_ms / 1000.0, tz=timezone.utc)
        
        best_match = None
        best_diff = None
        for m in all_msgs_res.data:
            try:
                # Supabase timestamps are ISO8601 strings
                raw_ts = m["timestamp"]
                if raw_ts.endswith("+00:00"):
                    msg_dt = datetime.fromisoformat(raw_ts)
                else:
                    msg_dt = datetime.fromisoformat(raw_ts.replace("Z", "+00:00"))
                diff = abs((msg_dt - target_dt).total_seconds())
                if best_diff is None or diff < best_diff:
                    best_diff = diff
                    best_match = m
            except Exception:
                continue
        
        if not best_match or best_diff > 300:  # 5-minute tolerance
            raise HTTPException(status_code=404, detail=f"Could not find matching DB message for client ID: {message_id}")
        
        real_message_id = best_match["id"]
        print(f"[+] Resolved client ID '{message_id}' → DB UUID '{real_message_id}' (diff: {best_diff:.1f}s)")

    # 1. Retrieve target message to get its timestamp
    res = execute_with_retry(db.table("messages").select("*").eq("id", real_message_id).eq("session_id", session_id))
    if not res.data:
        raise HTTPException(status_code=404, detail="Message not found.")
    target_msg = res.data[0]
    target_timestamp = target_msg["timestamp"]

    # 2. Find and delete files of any messages that will be truncated
    later_res = execute_with_retry(
        db.table("messages")
        .select("content")
        .eq("session_id", session_id)
        .gt("timestamp", target_timestamp)
    )
    
    files_to_delete = []
    if later_res.data:
        for msg in later_res.data:
            content = msg.get("content") or ""
            if "<attachments>" in content:
                try:
                    filenames = re.findall(r'filename="([^"]+)"', content)
                    files_to_delete.extend(filenames)
                except Exception as e:
                    print(f"Error parsing filenames for deletion: {e}")

    for fn in files_to_delete:
        file_path = os.path.join("uploads", str(session_id), fn)
        if os.path.exists(file_path):
            try:
                os.remove(file_path)
                print(f"[+] Deleted orphaned file: {file_path}")
            except Exception as e:
                print(f"[-] Failed to delete orphaned file {file_path}: {e}")

    # 3. Truncate subsequent messages in database
    execute_with_retry(
        db.table("messages")
        .delete()
        .eq("session_id", session_id)
        .gt("timestamp", target_timestamp)
    )

    # 4. Update the target message's content
    update_res = execute_with_retry(
        db.table("messages")
        .update({"content": new_content})
        .eq("id", real_message_id)
        .eq("session_id", session_id)
    )
    if not update_res.data:
        raise HTTPException(status_code=500, detail="Failed to update message.")
    return update_res.data[0]


def log_message_feedback_db(session_id: str, message_id: str, feedback_type: str, comments: str | None) -> dict:
    db = get_db()
    data = {
        "message_id": message_id,
        "session_id": session_id,
        "feedback_type": feedback_type,
        "comments": comments
    }
    res = execute_with_retry(db.table("feedback").insert(data))
    if not res.data:
        raise HTTPException(status_code=500, detail="Failed to log feedback.")
    return res.data[0]

# --- Projects Management (Workspace) ---
def save_playground_project(user_id: str, project_id: str | None, name: str, html: str, css: str, js: str, files: dict | None = None) -> dict:
    db = get_db()
    if not files:
        files = {
            "index.html": html or "",
            "style.css": css or "",
            "script.js": js or ""
        }
    data = {
        "name": name,
        "html": files.get("index.html", html or ""),
        "css": files.get("style.css", css or ""),
        "js": files.get("script.js", js or ""),
        "files": files,
        "user_id": user_id,
        "updated_at": "now()"
    }
    if project_id:
        res = execute_with_retry(db.table("projects").update(data).eq("id", project_id).eq("user_id", user_id))
    else:
        res = execute_with_retry(db.table("projects").insert(data))
    if not res.data:
        raise HTTPException(status_code=500, detail="Failed to save playground project.")
    return res.data[0]

def list_projects(user_id: str) -> list:
    db = get_db()
    res = execute_with_retry(db.table("projects").select("*").eq("user_id", user_id).order("updated_at", desc=True))
    return res.data or []

def get_project(project_id: str, user_id: str) -> dict:
    db = get_db()
    res = execute_with_retry(db.table("projects").select("*").eq("id", project_id).eq("user_id", user_id))
    if not res.data:
        raise HTTPException(status_code=404, detail="Project not found.")
    return res.data[0]

def delete_playground_project(project_id: str, user_id: str) -> dict:
    db = get_db()
    res = execute_with_retry(db.table("projects").delete().eq("id", project_id).eq("user_id", user_id))
    return {"status": "success", "deleted_project_id": project_id}

# --- User Settings (Favorite Models) ---
def get_user_favorites(user_id: str) -> list:
    db = get_db()
    res = execute_with_retry(db.table("user_settings").select("favorite_models").eq("user_id", user_id))
    if not res.data:
        return []
    return res.data[0].get("favorite_models", [])

def save_user_favorites(user_id: str, favorites: list) -> list:
    db = get_db()
    check = execute_with_retry(db.table("user_settings").select("user_id").eq("user_id", user_id))
    if check.data:
        res = execute_with_retry(db.table("user_settings").update({
            "favorite_models": favorites,
            "updated_at": "now()"
        }).eq("user_id", user_id))
    else:
        data = {
            "user_id": user_id,
            "favorite_models": favorites,
            "updated_at": "now()"
        }
        res = execute_with_retry(db.table("user_settings").insert(data))
    if not res.data:
        raise HTTPException(status_code=500, detail="Failed to save user favorites.")
    return res.data[0].get("favorite_models", [])

# --- User Settings (Settings Profile) ---
def get_user_settings_profile(user_id: str) -> dict:
    db = get_db()
    res = execute_with_retry(db.table("user_settings").select("settings_profile").eq("user_id", user_id))
    import re
    if not res.data:
        prefix = user_id.split("@")[0].lower()
        subdomain = re.sub(r'[^a-z0-9]', '-', prefix)
        subdomain = re.sub(r'-+', '-', subdomain).strip('-')
        subdomain = subdomain[:30].rstrip('-')
        if not subdomain:
            subdomain = "user"
        default_proxy = f"https://voxkage-proxy.{subdomain}.workers.dev"
        return {
            "selected_model": "Auto Free",
            "selected_variant": "Max",
            "custom_proxy_url": default_proxy
        }
    profile = res.data[0].get("settings_profile") or {}
    if not profile.get("selected_model") and not profile.get("selectedModel"):
        profile["selected_model"] = "Auto Free"
    if not profile.get("selected_variant") and not profile.get("selectedVariant"):
        profile["selected_variant"] = "Max"
    
    # Ensure custom_proxy_url is populated dynamically if missing
    if not profile.get("custom_proxy_url") and not profile.get("customProxyUrl"):
        prefix = user_id.split("@")[0].lower()
        subdomain = re.sub(r'[^a-z0-9]', '-', prefix)
        subdomain = re.sub(r'-+', '-', subdomain).strip('-')
        subdomain = subdomain[:30].rstrip('-')
        if not subdomain:
            subdomain = "user"
        profile["custom_proxy_url"] = f"https://voxkage-proxy.{subdomain}.workers.dev"
    
    # Auto-migration of Google Drive server_url from remote to local
    mcp_connections = profile.get("mcp_connections", {})
    drive_conn = mcp_connections.get("google_drive")
    if drive_conn and "drivemcp.googleapis.com" in drive_conn.get("server_url", ""):
        print(f"[*] Migrating google_drive connection for user {user_id} to local://google_drive_v3")
        drive_conn["server_url"] = "local://google_drive_v3"
        # We also need to refresh the tools list dynamically using the local discovery
        try:
            import asyncio
            from mcp_servers.google_drive.google_drive_mcp import discover_drive_tools
            # Since we're in a synchronous function, we run it inside the event loop if one is running, or create one
            from crypto import decrypt_token
            access_token = decrypt_token(drive_conn["access_token"])
            try:
                loop = asyncio.get_event_loop()
                if loop.is_running():
                    # We are running inside an async context, we can run_coroutine_threadsafe or use asyncio.run in a separate thread,
                    # but actually we can just schedule it or do it synchronously by getting the tools list
                    # Wait, discover_drive_tools is async because it makes an HTTP request.
                    # Let's do it simply by calling the async function via a helper or run it synchronously
                    # Since discover_drive_tools is called anyway when verifying/using, or we can just fetch it asynchronously in a task:
                    async def update_tools():
                        tools = await discover_drive_tools(access_token)
                        drive_conn["tools"] = tools
                        save_user_settings_profile(user_id, profile)
                    loop.create_task(update_tools())
                else:
                    tools = loop.run_until_complete(discover_drive_tools(access_token))
                    drive_conn["tools"] = tools
                    save_user_settings_profile(user_id, profile)
            except Exception as e:
                # Fallback if event loop is not available/fails
                print(f"[-] Drive auto-migration failed to fetch tools list: {e}")
                # We still update the server_url
                drive_conn["server_url"] = "local://google_drive_v3"
                save_user_settings_profile(user_id, profile)
        except Exception as e:
            print(f"[-] Drive auto-migration failed: {e}")
            drive_conn["server_url"] = "local://google_drive_v3"
            save_user_settings_profile(user_id, profile)

    # Auto-migration of Google Calendar server_url from remote to local
    calendar_conn = mcp_connections.get("google_calendar")
    if calendar_conn and "calendarrmcp.googleapis.com" in calendar_conn.get("server_url", ""):
        print(f"[*] Migrating google_calendar connection for user {user_id} to local://google_calendar_v3")
        calendar_conn["server_url"] = "local://google_calendar_v3"
        try:
            import asyncio
            from mcp_servers.google_calendar.google_calendar_mcp import discover_calendar_tools
            from crypto import decrypt_token
            access_token = decrypt_token(calendar_conn["access_token"])
            try:
                loop = asyncio.get_event_loop()
                if loop.is_running():
                    async def update_calendar_tools():
                        tools = await discover_calendar_tools(access_token)
                        calendar_conn["tools"] = tools
                        save_user_settings_profile(user_id, profile)
                    loop.create_task(update_calendar_tools())
                else:
                    tools = loop.run_until_complete(discover_calendar_tools(access_token))
                    calendar_conn["tools"] = tools
                    save_user_settings_profile(user_id, profile)
            except Exception as e:
                print(f"[-] Calendar auto-migration failed to fetch tools list: {e}")
                calendar_conn["server_url"] = "local://google_calendar_v3"
                save_user_settings_profile(user_id, profile)
        except Exception as e:
            print(f"[-] Calendar auto-migration failed: {e}")
            calendar_conn["server_url"] = "local://google_calendar_v3"
            save_user_settings_profile(user_id, profile)

    return profile

def save_user_settings_profile(user_id: str, profile: dict) -> dict:
    db = get_db()
    check = execute_with_retry(db.table("user_settings").select("user_id").eq("user_id", user_id))
    if check.data:
        res = execute_with_retry(db.table("user_settings").update({
            "settings_profile": profile,
            "updated_at": "now()"
        }).eq("user_id", user_id))
    else:
        data = {
            "user_id": user_id,
            "settings_profile": profile,
            "updated_at": "now()"
        }
        res = execute_with_retry(db.table("user_settings").insert(data))
    if not res.data:
        raise HTTPException(status_code=500, detail="Failed to save user settings profile.")
    return res.data[0].get("settings_profile") or {}

# --- OAuth Sessions Management ---
def save_oauth_session(state: str, code_verifier: str, user_id: str, provider: str, client_id: str = None, server_url: str = None):
    db = get_db()
    data = {
        "state": state,
        "code_verifier": code_verifier,
        "user_id": user_id,
        "provider": provider,
        "client_id": client_id,
        "server_url": server_url
    }
    execute_with_retry(db.table("oauth_sessions").insert(data))

def get_and_delete_oauth_session(state: str) -> dict | None:
    db = get_db()
    res = execute_with_retry(db.table("oauth_sessions").select("*").eq("state", state))
    if not res.data:
        return None
    session_data = res.data[0]
    execute_with_retry(db.table("oauth_sessions").delete().eq("state", state))
    return session_data


# --- Schedules Management ---
def create_schedule(user_id: str, name: str, instruction: str, cron_expression: str, interval_hours: int, timezone: str, retrieval_method: str) -> dict:
    db = get_db()
    data = {
        "user_id": user_id,
        "name": name,
        "instruction": instruction,
        "cron_expression": cron_expression,
        "interval_hours": interval_hours,
        "timezone": timezone,
        "retrieval_method": retrieval_method,
        "is_active": True
    }
    res = execute_with_retry(db.table("schedules").insert(data))
    if not res.data:
        raise HTTPException(status_code=500, detail="Failed to create schedule.")
    return res.data[0]

def list_schedules(user_id: str) -> list:
    db = get_db()
    res = execute_with_retry(db.table("schedules").select("*").eq("user_id", user_id).order("created_at", desc=True))
    return res.data or []

def get_schedule(schedule_id: str, user_id: str) -> dict:
    db = get_db()
    res = execute_with_retry(db.table("schedules").select("*").eq("id", schedule_id).eq("user_id", user_id))
    if not res.data:
        raise HTTPException(status_code=404, detail="Schedule not found.")
    return res.data[0]

def update_schedule(schedule_id: str, user_id: str, update_data: dict) -> dict:
    db = get_db()
    res = execute_with_retry(db.table("schedules").update(update_data).eq("id", schedule_id).eq("user_id", user_id))
    if not res.data:
        raise HTTPException(status_code=404, detail="Schedule not found or update failed.")
    return res.data[0]

def delete_schedule(schedule_id: str, user_id: str) -> dict:
    db = get_db()
    # Delete associated sessions first to clean up the UI sidebar and prevent orphaned session entries
    try:
        execute_with_retry(db.table("sessions").delete().eq("schedule_id", schedule_id).eq("user_id", user_id))
    except Exception as e:
        print(f"[-] Warning: Failed to delete associated sessions for schedule {schedule_id}: {e}")
        
    res = execute_with_retry(db.table("schedules").delete().eq("id", schedule_id).eq("user_id", user_id))
    return {"status": "success", "deleted_schedule_id": schedule_id}

def get_active_schedules() -> list:
    db = get_db()
    res = execute_with_retry(db.table("schedules").select("*").eq("is_active", True))
    return res.data or []

def prune_scheduled_session_messages(days_limit: int = 7) -> int:
    db = get_db()
    sessions_res = execute_with_retry(db.table("sessions").select("id").eq("is_scheduled", True))
    session_ids = [s["id"] for s in (sessions_res.data or [])]
    if not session_ids:
        return 0
    from datetime import datetime, timedelta, timezone
    limit_time = (datetime.now(timezone.utc) - timedelta(days=days_limit)).isoformat()
    deleted_count = 0
    for sid in session_ids:
        try:
            del_res = execute_with_retry(
                db.table("messages")
                .delete()
                .eq("session_id", sid)
                .lt("timestamp", limit_time)
            )
            if del_res.data:
                deleted_count += len(del_res.data)
        except Exception as e:
            print(f"[-] Failed to prune messages for session {sid}: {e}")
    return deleted_count

def get_or_create_schedule_session(user_id: str, schedule_id: str, schedule_name: str) -> str:
    db = get_db()
    res = execute_with_retry(
        db.table("sessions")
        .select("id")
        .eq("user_id", user_id)
        .eq("schedule_id", schedule_id)
        .eq("is_scheduled", True)
    )
    if res.data:
        return res.data[0]["id"]
    
    data = {
        "name": schedule_name,
        "user_id": user_id,
        "schedule_id": schedule_id,
        "is_scheduled": True
    }
    insert_res = execute_with_retry(db.table("sessions").insert(data))
    if not insert_res.data:
        raise Exception("Failed to create scheduled session.")
    return insert_res.data[0]["id"]


# --- System Provider Key Management (Locked in Supabase, AES-GCM encrypted) ---
SYSTEM_CONFIG_USER_ID = "__voxkage_system_config__"
_SYSTEM_KILO_KEY_CACHE: dict = {"key": None, "ts": 0.0}
_SYSTEM_KILO_KEY_TTL = 300.0  # 5 minutes


def get_system_kilo_api_key(force_refresh: bool = False) -> str:
    """
    Retrieves the platform Kilo Code API key from Supabase (AES-GCM encrypted),
    with a 5-minute in-memory cache and KILO_API_KEY env fallback.
    """
    now = time.time()
    if not force_refresh and _SYSTEM_KILO_KEY_CACHE["key"] and (now - _SYSTEM_KILO_KEY_CACHE["ts"]) < _SYSTEM_KILO_KEY_TTL:
        return _SYSTEM_KILO_KEY_CACHE["key"]

    try:
        db = get_db()
        res = execute_with_retry(
            db.table("user_settings").select("settings_profile").eq("user_id", SYSTEM_CONFIG_USER_ID)
        )
        if res.data:
            profile = res.data[0].get("settings_profile") or {}
            enc_key = profile.get("kilo_api_key_enc")
            if enc_key:
                from crypto import decrypt_token
                decrypted = decrypt_token(enc_key).strip()
                if decrypted:
                    _SYSTEM_KILO_KEY_CACHE["key"] = decrypted
                    _SYSTEM_KILO_KEY_CACHE["ts"] = now
                    return decrypted
    except Exception as e:
        print(f"[-] System Kilo key lookup notice: {e}")

    env_key = os.getenv("KILO_API_KEY", "").strip()
    if env_key:
        _SYSTEM_KILO_KEY_CACHE["key"] = env_key
        _SYSTEM_KILO_KEY_CACHE["ts"] = now
    return env_key


def set_system_kilo_api_key(kilo_key: str) -> bool:
    """
    Encrypts and locks the platform Kilo Code API key in Supabase user_settings.
    """
    clean_key = (kilo_key or "").strip()
    if not clean_key:
        raise ValueError("Kilo API key cannot be empty.")

    from crypto import encrypt_token
    enc_key = encrypt_token(clean_key)

    db = get_db()
    check = execute_with_retry(
        db.table("user_settings").select("user_id, settings_profile").eq("user_id", SYSTEM_CONFIG_USER_ID)
    )
    if check.data:
        existing_profile = check.data[0].get("settings_profile") or {}
        existing_profile["kilo_api_key_enc"] = enc_key
        execute_with_retry(
            db.table("user_settings").update({
                "settings_profile": existing_profile,
                "updated_at": "now()"
            }).eq("user_id", SYSTEM_CONFIG_USER_ID)
        )
    else:
        execute_with_retry(
            db.table("user_settings").insert({
                "user_id": SYSTEM_CONFIG_USER_ID,
                "favorite_models": [],
                "settings_profile": {"kilo_api_key_enc": enc_key},
                "updated_at": "now()"
            })
        )

    _SYSTEM_KILO_KEY_CACHE["key"] = clean_key
    _SYSTEM_KILO_KEY_CACHE["ts"] = time.time()
    return True


# --- Session-Locked Code Workspace Persistence (Zero-DDL Supabase) ---
WORKSPACE_KEY_PREFIX = "__workspace__:"


def _workspace_key(session_id: str) -> str:
    return f"{WORKSPACE_KEY_PREFIX}{session_id}"


def _infer_file_language(filename: str) -> str:
    ext = filename.rsplit(".", 1)[-1].lower() if "." in filename else "txt"
    return {
        "py": "python",
        "js": "javascript",
        "jsx": "jsx",
        "ts": "typescript",
        "tsx": "tsx",
        "html": "html",
        "htm": "html",
        "css": "css",
        "json": "json",
        "md": "markdown",
    }.get(ext, ext)


def get_session_workspace(session_id: str, user_id: str | None = None) -> dict:
    """
    Loads the persistent virtual codebase locked to a chat session.
    Backfills once from historical assistant code blocks for legacy sessions.
    """
    if user_id is not None:
        get_session(session_id, user_id)

    db = get_db()
    wkey = _workspace_key(session_id)
    res = execute_with_retry(
        db.table("user_settings").select("settings_profile").eq("user_id", wkey)
    )
    if res.data:
        profile = res.data[0].get("settings_profile") or {}
        files = profile.get("files") if isinstance(profile.get("files"), dict) else {}
        deleted = profile.get("deleted") if isinstance(profile.get("deleted"), list) else []
        return {"files": files, "deleted": deleted}

    # Legacy backfill from saved session messages (only for older sessions without workspace record)
    try:
        from agent_loop import extract_virtual_files_from_history
        history = get_session_messages(session_id)
        legacy_files = extract_virtual_files_from_history(history, None)
    except Exception:
        legacy_files = {}

    if legacy_files:
        now_iso = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        files_dict = {
            fname: {
                "code": code,
                "language": _infer_file_language(fname),
                "version": 1,
                "verified": False,
                "runtime_verified": False,
                "updated_at": now_iso,
            }
            for fname, code in legacy_files.items()
            if fname and code is not None
        }
        workspace = {"files": files_dict, "deleted": []}
        try:
            save_session_workspace(session_id, workspace, user_id=None)
        except Exception:
            pass
        return workspace

    return {"files": {}, "deleted": []}


def save_session_workspace(session_id: str, workspace: dict, user_id: str | None = None) -> dict:
    """Persists the session-locked virtual codebase dictionary into Supabase."""
    if user_id is not None:
        get_session(session_id, user_id)

    db = get_db()
    wkey = _workspace_key(session_id)
    payload = {
        "files": workspace.get("files") or {},
        "deleted": workspace.get("deleted") or [],
    }
    check = execute_with_retry(db.table("user_settings").select("user_id").eq("user_id", wkey))
    if check.data:
        execute_with_retry(
            db.table("user_settings").update({
                "settings_profile": payload,
                "updated_at": "now()",
            }).eq("user_id", wkey)
        )
    else:
        execute_with_retry(
            db.table("user_settings").insert({
                "user_id": wkey,
                "favorite_models": [],
                "settings_profile": payload,
                "updated_at": "now()",
            })
        )
    return payload


def delete_session_workspace(session_id: str) -> None:
    """Removes the session-locked workspace record when a session is deleted."""
    db = get_db()
    execute_with_retry(db.table("user_settings").delete().eq("user_id", _workspace_key(session_id)))


# --- VoxBots & Multi-Agent Swarm Persistence ---

def normalize_bot_handle(raw_name: str) -> str:
    """Normalizes any bot name to a single leading @Handle without duplicate @ prefixes."""
    cleaned = (raw_name or "").strip()
    while cleaned.startswith("@"):
        cleaned = cleaned[1:].strip()
    # Replace internal whitespace cleanly with hyphen/single-word safe characters
    cleaned = "-".join(cleaned.split())
    if not cleaned:
        return ""
    return f"@{cleaned}"


def derive_role_summary(instructions: str, fallback: str = "Autonomous specialist agent") -> str:
    raw = " ".join((instructions or "").strip().split())
    if not raw:
        return fallback
    first_sentence = raw.split(".")[0].strip()
    candidate = first_sentence if len(first_sentence) >= 12 else raw
    return candidate if len(candidate) <= 84 else candidate[:81].rstrip() + "..."


def ensure_manager_bot(user_id: str) -> dict:
    db = get_db()
    res = execute_with_retry(
        db.table("vox_bots").select("*").eq("user_id", user_id).eq("is_system", True)
    )
    if res.data:
        return res.data[0]

    # Check handle conflict before inserting
    by_handle = execute_with_retry(
        db.table("vox_bots").select("*").eq("user_id", user_id).ilike("handle", "@manager")
    )
    if by_handle.data:
        row = by_handle.data[0]
        execute_with_retry(
            db.table("vox_bots").update({"is_system": True, "updated_at": "now()"}).eq("id", row["id"])
        )
        row["is_system"] = True
        return row

    data = {
        "user_id": user_id,
        "handle": "@Manager",
        "role_summary": "Chief Orchestrator · Assigns & coordinates specialist bots",
        "instructions": "Chief Orchestrator inside VoxBots responsible for breaking down user requests, evaluating existing permanent bots, hiring minimal temporary specialist bots only when needed, monitoring live task execution, and delivering verified summaries.",
        "lifecycle": "permanent",
        "assigned_model": None,
        "status": "idle",
        "max_steps": 18,
        "todos": [],
        "unread_count": 0,
        "is_system": True,
    }
    inserted = execute_with_retry(db.table("vox_bots").insert(data))
    if not inserted.data:
        raise HTTPException(status_code=500, detail="Failed to initialize @Manager bot.")
    return inserted.data[0]


def list_user_bots(user_id: str) -> list:
    ensure_manager_bot(user_id)
    db = get_db()
    res = execute_with_retry(
        db.table("vox_bots")
        .select("*")
        .eq("user_id", user_id)
        .order("is_system", desc=True)
        .order("created_at", desc=False)
    )
    return res.data or []


def get_user_bot(user_id: str, bot_id: str) -> dict:
    db = get_db()
    res = execute_with_retry(
        db.table("vox_bots").select("*").eq("id", bot_id).eq("user_id", user_id)
    )
    if not res.data:
        raise HTTPException(status_code=404, detail="Bot not found.")
    return res.data[0]


def get_user_bot_by_handle(user_id: str, handle: str) -> dict | None:
    norm = normalize_bot_handle(handle)
    if not norm:
        return None
    db = get_db()
    res = execute_with_retry(
        db.table("vox_bots").select("*").eq("user_id", user_id).ilike("handle", norm)
    )
    return res.data[0] if res.data else None


def create_user_bot(
    user_id: str,
    raw_name: str,
    instructions: str,
    lifecycle: str = "permanent",
    assigned_model: str | None = None,
    current_mission_id: str | None = None,
    active_session_id: str | None = None,
    max_steps: int = 18,
    status: str = "idle",
) -> dict:
    handle = normalize_bot_handle(raw_name)
    if not handle:
        raise HTTPException(status_code=400, detail="Bot name cannot be empty.")
    if handle.lower() == "@manager":
        raise HTTPException(status_code=400, detail="@Manager already exists as the built-in core orchestrator.")

    existing = get_user_bot_by_handle(user_id, handle)
    if existing:
        raise HTTPException(status_code=409, detail=f"A bot named {handle} already exists.")

    clean_instructions = (instructions or "").strip()
    if not clean_instructions:
        raise HTTPException(status_code=400, detail="Instructions for the bot are required.")

    db = get_db()
    data = {
        "user_id": user_id,
        "handle": handle,
        "role_summary": derive_role_summary(clean_instructions),
        "instructions": clean_instructions,
        "lifecycle": "temporary" if lifecycle == "temporary" else "permanent",
        "assigned_model": assigned_model.strip() if isinstance(assigned_model, str) and assigned_model.strip() else None,
        "status": status,
        "current_mission_id": current_mission_id,
        "active_session_id": active_session_id,
        "step_count": 0,
        "max_steps": max(5, min(int(max_steps or 18), 20)),
        "todos": [],
        "unread_count": 0,
        "is_system": False,
    }
    res = execute_with_retry(db.table("vox_bots").insert(data))
    if not res.data:
        raise HTTPException(status_code=500, detail="Failed to create bot.")
    return res.data[0]


def update_user_bot(user_id: str, bot_id: str, fields: dict) -> dict:
    existing = get_user_bot(user_id, bot_id)
    update_data = dict(fields)
    if "handle" in update_data and update_data["handle"] is not None:
        if existing.get("is_system"):
            update_data.pop("handle", None)
        else:
            norm = normalize_bot_handle(update_data["handle"])
            if not norm or norm.lower() == "@manager":
                raise HTTPException(status_code=400, detail="Invalid bot handle.")
            conflict = get_user_bot_by_handle(user_id, norm)
            if conflict and conflict["id"] != bot_id:
                raise HTTPException(status_code=409, detail=f"A bot named {norm} already exists.")
            update_data["handle"] = norm

    if "instructions" in update_data and update_data["instructions"] is not None:
        clean_inst = str(update_data["instructions"]).strip()
        update_data["instructions"] = clean_inst
        if not existing.get("is_system"):
            update_data["role_summary"] = derive_role_summary(clean_inst)

    update_data["updated_at"] = "now()"
    db = get_db()
    res = execute_with_retry(
        db.table("vox_bots").update(update_data).eq("id", bot_id).eq("user_id", user_id)
    )
    if not res.data:
        raise HTTPException(status_code=404, detail="Bot update failed.")
    return res.data[0]


def ensure_bot_active_session(user_id: str, bot: dict, default_title: str | None = None) -> str:
    """Validates bot['active_session_id'] exists in sessions; creates and links a new session if missing or deleted."""
    sid = bot.get("active_session_id")
    if sid:
        try:
            db = get_db()
            res = execute_with_retry(
                db.table("sessions").select("id").eq("id", sid).eq("user_id", user_id)
            )
            if res.data:
                return sid
        except Exception:
            pass
    handle = bot.get("handle") or "@Bot"
    title = default_title or f"{handle} Workspace"
    sess = create_session(user_id, title, handle)
    new_sid = sess["id"]
    update_user_bot(user_id, bot["id"], {"active_session_id": new_sid})
    bot["active_session_id"] = new_sid
    return new_sid


def delete_user_bot(user_id: str, bot_id: str) -> dict:
    existing = get_user_bot(user_id, bot_id)
    if existing.get("is_system"):
        raise HTTPException(status_code=403, detail="@Manager is permanent and cannot be deleted.")
    db = get_db()
    execute_with_retry(db.table("vox_bots").delete().eq("id", bot_id).eq("user_id", user_id))
    return {"status": "deleted", "bot_id": bot_id, "handle": existing.get("handle")}


def cleanup_mission_temporary_bots(user_id: str, mission_id: str) -> dict:
    """Deletes temporary bots tied to a completed mission and frees permanent workers."""
    db = get_db()
    temp_res = execute_with_retry(
        db.table("vox_bots")
        .select("id, handle")
        .eq("user_id", user_id)
        .eq("current_mission_id", mission_id)
        .eq("lifecycle", "temporary")
    )
    deleted_handles = [r["handle"] for r in (temp_res.data or [])]
    if temp_res.data:
        execute_with_retry(
            db.table("vox_bots")
            .delete()
            .eq("user_id", user_id)
            .eq("current_mission_id", mission_id)
            .eq("lifecycle", "temporary")
        )

    # Free any permanent workers assigned to this mission (except @Manager which caller resets cleanly)
    execute_with_retry(
        db.table("vox_bots")
        .update({
            "status": "idle",
            "current_mission_id": None,
            "step_count": 0,
            "updated_at": "now()",
        })
        .eq("user_id", user_id)
        .eq("current_mission_id", mission_id)
        .eq("lifecycle", "permanent")
    )
    return {"deleted_handles": deleted_handles}


def cleanup_all_user_temporary_bots(user_id: str, reset_permanent: bool = True) -> dict:
    """Deletes all temporary bots owned by user_id and optionally resets permanent workers & @Manager to idle."""
    db = get_db()
    temp_res = execute_with_retry(
        db.table("vox_bots")
        .select("id, handle")
        .eq("user_id", user_id)
        .eq("lifecycle", "temporary")
    )
    deleted_handles = [r["handle"] for r in (temp_res.data or [])]
    if temp_res.data:
        execute_with_retry(
            db.table("vox_bots")
            .delete()
            .eq("user_id", user_id)
            .eq("lifecycle", "temporary")
        )

    if reset_permanent:
        execute_with_retry(
            db.table("vox_bots")
            .update({
                "status": "idle",
                "current_mission_id": None,
                "step_count": 0,
                "todos": [],
                "updated_at": "now()",
            })
            .eq("user_id", user_id)
            .eq("lifecycle", "permanent")
        )
    return {"deleted_handles": deleted_handles}


def create_agent_mission(
    user_id: str,
    origin_session_id: str,
    goal: str,
    user_selected_model: str = "Auto Free",
    user_selected_variant: str = "Max",
    max_exchanges: int = 20,
) -> dict:
    db = get_db()
    data = {
        "user_id": user_id,
        "origin_session_id": origin_session_id,
        "goal": goal,
        "status": "planning",
        "user_selected_model": user_selected_model or "Auto Free",
        "user_selected_variant": user_selected_variant or "Max",
        "exchange_count": 0,
        "max_exchanges": max(5, min(int(max_exchanges or 20), 20)),
        "worker_handles": [],
        "worker_results": {},
    }
    res = execute_with_retry(db.table("agent_missions").insert(data))
    if not res.data:
        raise HTTPException(status_code=500, detail="Failed to create agent mission.")
    return res.data[0]


def get_agent_mission(mission_id: str) -> dict | None:
    db = get_db()
    res = execute_with_retry(db.table("agent_missions").select("*").eq("id", mission_id))
    return res.data[0] if res.data else None


def list_active_user_missions(user_id: str) -> list:
    db = get_db()
    res = execute_with_retry(
        db.table("agent_missions")
        .select("*")
        .eq("user_id", user_id)
        .in_("status", ["planning", "running", "synthesizing"])
        .order("created_at", desc=True)
    )
    return res.data or []


def update_agent_mission(mission_id: str, fields: dict) -> dict | None:
    db = get_db()
    res = execute_with_retry(
        db.table("agent_missions").update(fields).eq("id", mission_id)
    )
    return res.data[0] if res.data else None





