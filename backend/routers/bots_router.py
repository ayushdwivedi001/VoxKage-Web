import asyncio
from fastapi import APIRouter, Depends, HTTPException

from auth import get_current_user
from config import manager
from database import (
    cleanup_mission_temporary_bots,
    create_agent_mission,
    create_session,
    create_user_bot,
    delete_user_bot,
    ensure_manager_bot,
    get_agent_mission,
    get_session,
    get_user_bot,
    list_active_user_missions,
    list_user_bots,
    log_message,
    mark_session_has_manager,
    update_agent_mission,
    update_user_bot,
)
from models_schemas import (
    CreateBotRequest,
    DirectBotMessageRequest,
    StartManagerMissionRequest,
    UpdateBotRequest,
)
from swarm_orchestrator import (
    ACTIVE_MISSION_TASKS,
    run_direct_bot_reply,
    run_manager_mission_orchestrator,
)

router = APIRouter(tags=["bots"])


async def _sync_bots_ws(user_id: str):
    bots = await asyncio.to_thread(list_user_bots, user_id)
    await manager.broadcast_to_user(user_id, {"type": "bots_updated", "bots": bots})


@router.get("/bots")
async def get_bots(user: str = Depends(get_current_user)):
    bots = await asyncio.to_thread(list_user_bots, user)
    return {"bots": bots}


@router.post("/bots")
async def create_bot_endpoint(req: CreateBotRequest, user: str = Depends(get_current_user)):
    bot = await asyncio.to_thread(
        create_user_bot,
        user,
        req.name,
        req.instructions,
        lifecycle="permanent",
        assigned_model=req.assigned_model,
    )
    # Provision dedicated permanent room session cleanly
    try:
        sess = await asyncio.to_thread(create_session, user, f"{bot['handle']} Workspace", bot["handle"])
        bot = await asyncio.to_thread(update_user_bot, user, bot["id"], {"active_session_id": sess["id"]})
    except Exception as e:
        print(f"[-] Warning: Failed creating initial room session for {bot.get('handle')}: {e}")

    await _sync_bots_ws(user)
    return {"bot": bot}


@router.put("/bots/{bot_id}")
async def update_bot_endpoint(bot_id: str, req: UpdateBotRequest, user: str = Depends(get_current_user)):
    fields = {}
    if req.name is not None:
        fields["handle"] = req.name
    if req.instructions is not None:
        fields["instructions"] = req.instructions
    if req.assigned_model is not None:
        clean_m = req.assigned_model.strip()
        fields["assigned_model"] = clean_m if clean_m else None

    updated = await asyncio.to_thread(update_user_bot, user, bot_id, fields)
    await _sync_bots_ws(user)
    return {"bot": updated}


@router.delete("/bots/{bot_id}")
async def delete_bot_endpoint(bot_id: str, user: str = Depends(get_current_user)):
    res = await asyncio.to_thread(delete_user_bot, user, bot_id)
    await _sync_bots_ws(user)
    return res


@router.post("/bots/{bot_id}/read")
async def mark_bot_read_endpoint(bot_id: str, user: str = Depends(get_current_user)):
    await asyncio.to_thread(update_user_bot, user, bot_id, {"unread_count": 0})
    await _sync_bots_ws(user)
    return {"status": "ok"}


@router.get("/bots/missions/active")
async def get_active_missions_endpoint(user: str = Depends(get_current_user)):
    missions = await asyncio.to_thread(list_active_user_missions, user)
    return {"missions": missions}


@router.post("/bots/mission/start")
async def start_manager_mission_endpoint(
    req: StartManagerMissionRequest,
    user: str = Depends(get_current_user),
):
    query = (req.message or "").strip()
    if not query:
        raise HTTPException(status_code=400, detail="Message cannot be empty.")

    session_obj = None
    origin_session_id = req.origin_session_id

    if origin_session_id:
        session_obj = await asyncio.to_thread(get_session, origin_session_id, user)
        await asyncio.to_thread(mark_session_has_manager, origin_session_id, user)
    else:
        words = query.split()
        default_name = " ".join(words[:4]) + ("..." if len(words) > 4 else "")
        bot_tag = "@Manager" if (req.source or "bots") == "bots" else None
        session_obj = await asyncio.to_thread(create_session, user, default_name or "New Chat", bot_tag)
        origin_session_id = session_obj["id"]
        if not bot_tag:
            await asyncio.to_thread(mark_session_has_manager, origin_session_id, user)
            session_obj["has_manager"] = True

    db_content = query
    if req.attachments:
        parts = ["<attachments>"]
        for att in req.attachments:
            fn_esc = str(att.get("filename", "")).replace('"', "&quot;")
            on_esc = str(att.get("original_name", "")).replace('"', "&quot;")
            url_esc = str(att.get("url", "")).replace('"', "&quot;")
            tp_esc = str(att.get("type", "")).replace('"', "&quot;")
            sz_esc = str(att.get("size", 0))
            pg_esc = str(att.get("num_pages", ""))
            parts.append(
                f'  <attachment filename="{fn_esc}" original_name="{on_esc}" url="{url_esc}" type="{tp_esc}" size="{sz_esc}" num_pages="{pg_esc}" />'
            )
        parts.append("</attachments>")
        db_content = f"{query}\n\n" + "\n".join(parts)

    await asyncio.to_thread(log_message, origin_session_id, "user", db_content)
    await asyncio.to_thread(ensure_manager_bot, user)

    mission = await asyncio.to_thread(
        create_agent_mission,
        user,
        origin_session_id,
        query,
        req.model or "Auto Free",
        req.variant or "Max",
        20,
    )

    mgr_task = asyncio.create_task(
        run_manager_mission_orchestrator(
            user_id=user,
            mission_id=mission["id"],
            origin_session_id=origin_session_id,
            user_message=query,
            model_key=req.model or "Auto Free",
            variant=req.variant or "Max",
            attachments=req.attachments or [],
            client_time=req.client_time,
            source=req.source or "bots",
        )
    )
    ACTIVE_MISSION_TASKS[mission["id"]] = [mgr_task]

    return {
        "status": "running",
        "mission_id": mission["id"],
        "session_id": origin_session_id,
        "session": session_obj,
    }


@router.post("/bots/mission/{mission_id}/cancel")
async def cancel_manager_mission_endpoint(mission_id: str, user: str = Depends(get_current_user)):
    mission = await asyncio.to_thread(get_agent_mission, mission_id)
    if not mission or mission.get("user_id") != user:
        raise HTTPException(status_code=404, detail="Mission not found.")

    tasks = ACTIVE_MISSION_TASKS.pop(mission_id, [])
    for t in tasks:
        if not t.done():
            t.cancel()

    await asyncio.to_thread(cleanup_mission_temporary_bots, user, mission_id)
    mgr = await asyncio.to_thread(ensure_manager_bot, user)
    await asyncio.to_thread(update_user_bot, user, mgr["id"], {"status": "idle", "current_mission_id": None, "step_count": 0})
    await asyncio.to_thread(update_agent_mission, mission_id, {"status": "failed"})
    await _sync_bots_ws(user)
    return {"status": "cancelled", "mission_id": mission_id}


@router.post("/bots/{bot_id}/message")
async def message_bot_endpoint(
    bot_id: str,
    req: DirectBotMessageRequest,
    user: str = Depends(get_current_user),
):
    query = (req.message or "").strip()
    if not query:
        raise HTTPException(status_code=400, detail="Message cannot be empty.")

    bot = await asyncio.to_thread(get_user_bot, user, bot_id)
    if bot.get("status") == "working":
        raise HTTPException(
            status_code=409,
            detail=f"{bot['handle']} is currently busy working on an assigned task. Ask @Manager for live status updates.",
        )

    if bot.get("is_system"):
        # Route @Manager messages through start_manager_mission_endpoint cleanly
        mission_req = StartManagerMissionRequest(
            origin_session_id=bot.get("active_session_id"),
            message=query,
            model=req.model or "Auto Free",
            variant=req.variant or "Max",
            attachments=req.attachments or [],
            client_time=req.client_time,
            source="bots",
        )
        return await start_manager_mission_endpoint(mission_req, user=user)

    if not bot.get("active_session_id"):
        sess = await asyncio.to_thread(create_session, user, f"{bot['handle']} Direct Chat", bot["handle"])
        bot = await asyncio.to_thread(update_user_bot, user, bot["id"], {"active_session_id": sess["id"]})

    asyncio.create_task(
        run_direct_bot_reply(
            user_id=user,
            bot_id=bot["id"],
            user_message=query,
            model_override=req.model,
            variant=req.variant or "Max",
            attachments=req.attachments or [],
        )
    )
    return {
        "status": "running",
        "bot_id": bot["id"],
        "session_id": bot["active_session_id"],
    }
