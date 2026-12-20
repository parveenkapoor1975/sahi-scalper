"""FastAPI app: REST + WebSocket bridge between the browser and Sahi.

Run:  python run.py       (binds to 127.0.0.1 only)
"""

from __future__ import annotations

import asyncio
import logging
import urllib.parse
from contextlib import asynccontextmanager
from typing import Literal

from fastapi import FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import config
from .auth import TokenManager, classify
from .util import ProviderError

logging.basicConfig(level=logging.INFO, format='{"ts":"%(asctime)s","lvl":"%(levelname)s","log":"%(name)s","msg":"%(message)s"}')
log = logging.getLogger("trading.api")

MAX_BARS = 500
MAX_SUB_IDS = 40


def make_provider(mode: str | None = None):
    """`mode` is 'mock' or 'live'; default follows SAHI_MOCK / --mock at startup."""
    if (mode or ("mock" if config.MOCK else "live")) == "mock":
        from .provider_mock import MockProvider

        return MockProvider()
    from .provider_live import LiveProvider

    return LiveProvider()


class Hub:
    """Fan-out of ticks to browser WebSockets, filtered by each client's subscriptions."""

    def __init__(self) -> None:
        self.clients: dict[WebSocket, set[int]] = {}
        self.loop: asyncio.AbstractEventLoop | None = None
        self._queue: asyncio.Queue[dict] = asyncio.Queue(maxsize=2000)
        self._task: asyncio.Task | None = None

    def start(self) -> None:
        self.loop = asyncio.get_running_loop()
        self._task = asyncio.create_task(self._pump())

    def stop(self) -> None:
        if self._task:
            self._task.cancel()

    def reset(self) -> None:
        """Forget every subscription and queued tick (instrument ids differ between providers)."""
        for ws in self.clients:
            self.clients[ws] = set()
        while not self._queue.empty():
            self._queue.get_nowait()

    def broadcast_threadsafe(self, msg: dict) -> None:
        """Safe to call from any thread (the Sahi feed runs on its own)."""
        if self.loop is None:
            return
        self.loop.call_soon_threadsafe(self._offer, msg)

    def _offer(self, msg: dict) -> None:
        try:
            self._queue.put_nowait(msg)
        except asyncio.QueueFull:  # drop under pressure; ticks are snapshots
            pass

    async def _pump(self) -> None:
        while True:
            msg = await self._queue.get()
            targets = [ws for ws, ids in self.clients.items() if msg.get("id") in ids]
            for ws in targets:
                try:
                    await asyncio.wait_for(ws.send_json(msg), timeout=2)
                except Exception:  # noqa: BLE001 - dead client; receive loop cleans it up
                    self.clients.pop(ws, None)


provider = make_provider()
hub = Hub()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    config.assert_loopback_host()
    hub.start()
    await provider.start(hub.broadcast_threadsafe)
    log.info("started in %s mode", provider.mode)
    yield
    await provider.stop()
    hub.stop()


app = FastAPI(title="SAHI Scalper bridge", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.exception_handler(ProviderError)
async def provider_error_handler(_req: Request, exc: ProviderError):
    return JSONResponse({"error": {"code": exc.code, "message": exc.message}}, status_code=exc.status)


@app.exception_handler(Exception)
async def unhandled(_req: Request, exc: Exception):
    err = classify(exc)
    if err.code == "internal":
        log.error("unhandled %s", type(exc).__name__, exc_info=exc)
    else:
        log.warning("upstream problem: %s", err.code)
    return JSONResponse({"error": {"code": err.code, "message": err.message}}, status_code=err.status)


@app.middleware("http")
async def security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["Cache-Control"] = "no-store"
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
        "connect-src 'self' ws://127.0.0.1:* ws://localhost:*; img-src 'self' data:; frame-ancestors 'none'"
    )
    return response


def _sym(sym: str) -> str:
    sym = sym.upper()
    if sym not in config.INDICES:
        raise HTTPException(status_code=400, detail="unknown index")
    return sym


def _tf(tf: str) -> str:
    if tf not in config.TIMEFRAMES:
        raise HTTPException(status_code=400, detail="unknown timeframe")
    return tf


def _full_status() -> dict:
    return {**provider.status(), "available": {"mock": True, "live": TokenManager.configured()}}


class ModeBody(BaseModel):
    mode: Literal["mock", "live"]


_switch_lock = asyncio.Lock()


@app.get("/api/status")
async def status():
    return _full_status()


@app.post("/api/mode")
async def set_mode(request: Request, body: ModeBody):
    """Swap the data provider at runtime (the page's SIM / MOCK / LIVE dropdown). Paper only either way."""
    origin = request.headers.get("origin")
    if origin and urllib.parse.urlparse(origin).hostname not in config.LOOPBACK_HOSTS:
        raise HTTPException(status_code=403, detail="forbidden origin")
    if body.mode == "live" and not TokenManager.configured():
        raise ProviderError("not_configured", "Live data needs SAHI_KEY_ID and SAHI_SECRET in .env.", 409)
    global provider
    async with _switch_lock:
        # also restart a live provider that is stuck (e.g. key was approved just now), so retry is instant
        if provider.mode != body.mode or not getattr(provider, "ready", True):
            await provider.stop()
            hub.reset()
            provider = make_provider(body.mode)
            await provider.start(hub.broadcast_threadsafe)
            log.info("switched to %s mode", provider.mode)
    return _full_status()


@app.get("/api/config")
async def get_config():
    return {"mode": provider.mode, "indices": await provider.config(), "timeframes": list(config.TIMEFRAMES)}


@app.get("/api/candles")
async def get_candles(sym: str = Query(..., max_length=12), tf: str = Query("1m", max_length=4),
                      bars: int = Query(300, ge=20, le=MAX_BARS)):
    return {"sym": _sym(sym), "tf": _tf(tf), "candles": await provider.candles(_sym(sym), _tf(tf), bars)}


@app.get("/api/option-candles")
async def get_option_candles(id: int = Query(..., ge=1, le=10**9), tf: str = Query("1m", max_length=4),
                             bars: int = Query(300, ge=20, le=MAX_BARS)):
    if not provider.is_known_instrument(id):
        raise HTTPException(status_code=404, detail="unknown instrument")
    return {"id": id, "tf": _tf(tf), "candles": await provider.option_candles(id, _tf(tf), bars)}


@app.get("/api/chain")
async def get_chain(sym: str = Query(..., max_length=12), width: int = Query(4, ge=1, le=12)):
    return await provider.chain(_sym(sym), width)


@app.websocket("/ws")
async def ws_endpoint(ws: WebSocket):
    origin = ws.headers.get("origin")
    if origin:
        host = urllib.parse.urlparse(origin).hostname
        if host not in config.LOOPBACK_HOSTS:
            await ws.close(code=4403)
            return
    await ws.accept()
    hub.clients[ws] = set()
    try:
        await ws.send_json({"type": "hello", **provider.status()})
        while True:
            msg = await ws.receive_json()
            if not isinstance(msg, dict) or msg.get("type") != "sub":
                continue
            ids = msg.get("ids")
            if not isinstance(ids, list) or len(ids) > MAX_SUB_IDS:
                continue
            clean = {i for i in ids if isinstance(i, int) and not isinstance(i, bool) and provider.is_known_instrument(i)}
            hub.clients[ws] = clean
            provider.subscribe(sorted(clean))
            await ws.send_json({"type": "subscribed", "ids": sorted(clean)})
    except (WebSocketDisconnect, RuntimeError, ValueError):
        pass
    finally:
        hub.clients.pop(ws, None)


@app.get("/")
async def index():
    return FileResponse(config.FRONTEND_DIR / "index.html")


if config.FRONTEND_DIR.exists():
    app.mount("/static", StaticFiles(directory=config.FRONTEND_DIR), name="static")
