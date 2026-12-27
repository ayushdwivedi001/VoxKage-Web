import asyncio
from fastapi import APIRouter, Depends

from auth import get_current_user
from database import (
    get_user_favorites, save_user_favorites,
    get_user_settings_profile, save_user_settings_profile,
    get_system_kilo_api_key
)
from memory_engine import (
    recall_user,
    list_user_memories,
    create_user_memory_item,
    update_user_memory_item,
    delete_user_memory_item,
)
from kilo_client import fetch_kilo_models, is_legacy_opencode_model
from tool_schemas import TOOLS_SCHEMA
from models_schemas import (
    SaveFavoritesRequest,
    SaveSettingsProfileRequest,
    CreateUserMemoryRequest,
    UpdateUserMemoryRequest,
)

router = APIRouter(tags=["user"])


@router.get("/user/boot-payload")
async def get_boot_payload(user: str = Depends(get_current_user)):
    async def fetch_soul():
        return await asyncio.to_thread(recall_user, user, "")
    async def fetch_profile():
        return await asyncio.to_thread(get_user_settings_profile, user)
    async def fetch_favorites():
        return await asyncio.to_thread(get_user_favorites, user)

    soul_context, profile, favorites = await asyncio.gather(
        fetch_soul(),
        fetch_profile(),
        fetch_favorites()
    )

    mcp_info = ""
    mcp_tools = []
    connections = profile.get("mcp_connections") or {}
    if connections:
        mcp_info = "\n--- ACTIVE MCP CONNECTIONS ---\n"
        for provider, conn in connections.items():
            if provider == "gmail":
                mcp_info += (
                    "- Gmail is connected and fully authenticated via OAuth.\n"
                    "  You MUST use the 'gmail__search_threads', 'gmail__get_thread', 'gmail__create_draft', 'gmail__list_drafts', and 'gmail__list_labels' tools to access and manage the user's mailbox.\n"
                    "  Do not claim you cannot access emails, do not ask the user for passwords/credentials, and do not suggest opening a browser/laptop client; execute the tools directly.\n"
                )
                from mcp_servers.gmail.gmail_mcp import GMAIL_TOOLS
                tools_list = GMAIL_TOOLS
            elif provider in ("microsoft_word", "word"):
                mcp_info += (
                    "- Microsoft Word (VoxKage Custom MCP) is connected.\n"
                    "  You MUST use 'microsoft_word__create_word_document', 'microsoft_word__edit_word_document', 'microsoft_word__get_word_document', and 'microsoft_word__export_word_document' tools to create, view, edit, and export formatted .docx Word documents.\n"
                    "  Do not claim you cannot create or edit Word documents; call the Microsoft Word tools directly.\n"
                    "  DOCUMENT DESIGN: You have full creative freedom over typography (e.g. 'Georgia', 'Calibri', 'Arial', 'Garamond', 'Times New Roman'), color schemes, structure, and layout. Tables are optional (only include when tabular data is needed).\n"
                    "  MATH FORMULAS: Format all formulas and mathematical symbols in LaTeX notation: use '$$ equation $$' for standalone display equations, and ALWAYS enclose inline math, variables, and table cell equations in single dollar signs like '$E=mc^2$', '$c$', '$\\hbar$', '$i\\hbar\\frac{\\partial}{\\partial t}\\Psi=\\hat{H}\\Psi$'.\n"
                )
                from word_mcp import WORD_TOOLS
                tools_list = WORD_TOOLS
            else:
                mcp_info += f"- {provider.title()} is connected.\n"
                tools_list = conn.get("tools") if isinstance(conn.get("tools"), list) and conn["tools"] and isinstance(conn["tools"][0], dict) else []

            for t in tools_list:
                mcp_tools.append({
                    "type": "function",
                    "function": {
                        "name": f"{provider}__{t['name']}",
                        "description": f"[{provider.upper()} MCP] {t['description']}",
                        "parameters": t.get("inputSchema") or {"type": "object", "properties": {}}
                    }
                })

    models = await fetch_kilo_models(get_system_kilo_api_key())

    raw_selected_model = profile.get("selected_model") or profile.get("selectedModel") or "Auto Free"
    if is_legacy_opencode_model(raw_selected_model):
        raw_selected_model = "Auto Free"

    return {
        "user_name": profile.get("userName") or profile.get("user_name") or "",
        "avatar_url": profile.get("avatar_url") or profile.get("avatarUrl") or "",
        "custom_proxy_url": profile.get("custom_proxy_url") or profile.get("customProxyUrl") or "",
        "selected_model": raw_selected_model,
        "selected_variant": profile.get("selected_variant") or profile.get("selectedVariant") or "Max",
        "build_mode": profile.get("build_mode") or profile.get("buildMode") or "Work",
        "theme_mode": profile.get("theme_mode") or "",
        "soul_context": soul_context,
        "mcp_connections": list(connections.keys()),
        "mcp_tools": TOOLS_SCHEMA + mcp_tools,
        "mcp_info": mcp_info,
        "favorites": favorites,
        "models": models
    }


@router.get("/user/favorites")
def get_favorites(user: str = Depends(get_current_user)):
    return {"favorite_models": get_user_favorites(user)}


@router.post("/user/favorites")
def save_favorites(
    req: SaveFavoritesRequest,
    user: str = Depends(get_current_user)
):
    saved_favs = save_user_favorites(user, req.favorites)
    return {"favorite_models": saved_favs}


@router.get("/user/settings-profile")
def get_settings_profile(user: str = Depends(get_current_user)):
    profile = get_user_settings_profile(user)
    if not isinstance(profile, dict):
        profile = {}
    profile["user_id"] = user
    return {"settings_profile": profile}


@router.post("/user/settings-profile")
def save_settings_profile(
    req: SaveSettingsProfileRequest,
    user: str = Depends(get_current_user)
):
    existing = get_user_settings_profile(user)
    if not isinstance(existing, dict):
        existing = {}

    profile = req.settings_profile
    if not isinstance(profile, dict):
        profile = {}

    merged = {**existing, **profile}
    merged["user_id"] = user
    saved_profile = save_user_settings_profile(user, merged)
    return {"settings_profile": saved_profile}


@router.get("/user/memories")
def get_memories_endpoint(user: str = Depends(get_current_user)):
    return {"memories": list_user_memories(user)}


@router.post("/user/memories")
def create_memory_endpoint(
    req: CreateUserMemoryRequest,
    user: str = Depends(get_current_user)
):
    saved = create_user_memory_item(user, req.category, req.title, req.content)
    return {"memory": saved}


@router.put("/user/memories/{memory_id}")
def update_memory_endpoint(
    memory_id: str,
    req: UpdateUserMemoryRequest,
    user: str = Depends(get_current_user)
):
    updated = update_user_memory_item(user, memory_id, req.category, req.title, req.content)
    return {"memory": updated}


@router.delete("/user/memories/{memory_id}")
def delete_memory_endpoint(
    memory_id: str,
    user: str = Depends(get_current_user)
):
    return delete_user_memory_item(user, memory_id)
