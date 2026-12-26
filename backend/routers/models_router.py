import httpx
import asyncio
from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse

from auth import get_current_user
from database import get_system_kilo_api_key
from kilo_client import fetch_kilo_models, get_kilo_model_dynamic, KILO_API_GATEWAY_URL

router = APIRouter(tags=["models"])


@router.get("/models")
async def get_models(user: str = Depends(get_current_user)):
    return await fetch_kilo_models(get_system_kilo_api_key())


@router.get("/models/kilo")
async def get_kilo_models_endpoint(kilo_api_key: str = Query(None), user: str = Depends(get_current_user)):
    return await fetch_kilo_models(kilo_api_key or get_system_kilo_api_key())


@router.post("/completions/proxy")
async def completions_proxy(
    body: dict,
    user: str = Depends(get_current_user)
):
    kilo_api_key = get_system_kilo_api_key()
    if not kilo_api_key:
        raise HTTPException(status_code=500, detail="Kilo API key is not configured.")

    model_str = body.get("model", "")
    resolved_model = await get_kilo_model_dynamic(model_str, api_key=kilo_api_key)
    forward_body = {**body, "model": resolved_model}

    async def stream_generator():
        async with httpx.AsyncClient() as client:
            try:
                url = f"{KILO_API_GATEWAY_URL}/chat/completions"

                last_err = ""
                for attempt in range(3):
                    try:
                        async with client.stream(
                            "POST",
                            url,
                            headers={
                                "Content-Type": "application/json",
                                "Authorization": f"Bearer {kilo_api_key}"
                            },
                            json=forward_body,
                            timeout=60.0
                        ) as response:
                            if response.status_code == 200:
                                async for chunk in response.aiter_bytes():
                                    yield chunk
                                return
                            else:
                                err_bytes = await response.aread()
                                last_err = f"HTTP {response.status_code}: {err_bytes.decode(errors='ignore')}"
                                if response.status_code == 429:
                                    await asyncio.sleep(2.0)
                    except Exception as e:
                        last_err = str(e)
                        await asyncio.sleep(2.0)

                yield f"data: Error (Proxy Retry Failure): {last_err}\n\n".encode()
            except Exception as e:
                yield f"data: Error (Proxy Exception): {str(e)}\n\n".encode()

    return StreamingResponse(stream_generator(), media_type="text/event-stream")
