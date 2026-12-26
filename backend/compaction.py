import asyncio
import httpx
from database import get_db, get_system_kilo_api_key
from kilo_client import get_kilo_model_dynamic, DEFAULT_KILO_FALLBACK_MODEL, KILO_API_GATEWAY_URL


async def compact_session_history(
    session_id: str,
    user_id: str,
    model_key: str,
    manager_ref=None,
    client_websocket=None
) -> str:
    """
    Summarizes the chat history using the user's active Kilo Code model first,
    falling back to kilo-auto/free if needed, deletes old message logs,
    and inserts a single compacted brief message in the database.
    """
    # 1. Fetch all database messages for the session
    db = get_db()
    res = db.table("messages").select("*").eq("session_id", session_id).order("timestamp", desc=False).execute()
    messages = res.data or []
    if not messages:
        return "No messages to compact."

    # 2. Format history into a plain text block
    history_lines = []
    for msg in messages:
        role = msg.get("role", "unknown")
        content = msg.get("content", "")
        if content.startswith("[COMPACTED CONTEXT BRIEF:"):
            history_lines.append(f"--- PREVIOUS COMPACTED CONTEXT BRIEF ---\n{content}\n")
        else:
            history_lines.append(f"{role.upper()}: {content}")
    history_text = "\n\n".join(history_lines)

    # 3. Instruct model to summarize history
    system_instr = (
        "You are a professional compiler. Your job is to summarize the chat history between the user and VoxKage (an advanced agentic AI assistant) into a single dense context brief.\n"
        "Extract all key facts about the user, completed laptop commands, modified files, active projects, decisions made, and pending action items.\n"
        "Keep the summary extremely detailed, precise, and developer-oriented. Do not lose critical technical details, file modifications, or decisions made.\n"
        "Output ONLY the detailed developer summary. Do not include any conversational filler, intro, or outro."
    )

    messages_payload = [
        {"role": "system", "content": system_instr},
        {"role": "user", "content": f"Here is the chat history to compact:\n\n{history_text}"}
    ]

    kilo_api_key = get_system_kilo_api_key()
    if not kilo_api_key:
        raise Exception("KILO_API_KEY is not configured in Supabase or environment.")

    primary_model = await get_kilo_model_dynamic(model_key, api_key=kilo_api_key)
    candidates = [primary_model]
    if primary_model != DEFAULT_KILO_FALLBACK_MODEL:
        candidates.append(DEFAULT_KILO_FALLBACK_MODEL)

    summary_text = ""
    last_error = ""
    headers = {
        "Authorization": f"Bearer {kilo_api_key.strip()}",
        "Content-Type": "application/json"
    }
    url = f"{KILO_API_GATEWAY_URL}/chat/completions"

    for candidate_model in candidates:
        req_body = {
            "model": candidate_model,
            "messages": messages_payload,
            "temperature": 0.3,
            "stream": False
        }
        for attempt in range(3):
            try:
                async with httpx.AsyncClient(timeout=90.0) as client:
                    resp = await client.post(url, headers=headers, json=req_body)
                    if resp.status_code == 200:
                        res_json = resp.json()
                        summary_text = res_json["choices"][0]["message"]["content"].strip()
                        if summary_text:
                            print(f"[+] Compaction succeeded using Kilo model '{candidate_model}'!")
                            break
                    else:
                        last_error = f"Kilo API HTTP {resp.status_code}: {resp.text}"
            except Exception as e:
                last_error = str(e)
                print(f"[-] Kilo compaction attempt {attempt+1} ({candidate_model}) failed: {e}")
            await asyncio.sleep(2.0)
        if summary_text:
            break

    if not summary_text:
        raise Exception(f"Failed to generate compaction summary: {last_error or 'Empty response from models.'}")

    # 4. Perform transaction: delete old messages and insert compacted assistant brief
    try:
        db.table("messages").delete().eq("session_id", session_id).execute()
    except Exception as e:
        raise Exception(f"Database error deleting old history: {e}")

    compacted_content = f"[COMPACTED CONTEXT BRIEF:\n{summary_text}\n]"
    try:
        db.table("messages").insert({
            "session_id": session_id,
            "role": "assistant",
            "content": compacted_content
        }).execute()
    except Exception as e:
        raise Exception(f"Database error saving compacted brief: {e}")

    return summary_text
