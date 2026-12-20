"""Live market-data provider backed by the official ``sahiapi`` SDK.

Read-only: only market-data endpoints are used (scope ``marketdata.read``). No order is
ever sent to Sahi; the UI's trading is paper trading.
"""

from __future__ import annotations

import asyncio
import logging
import threading
import time
from typing import Any, Callable

from sahiapi import SahiAPI, SahiFeed
from sahiapi.sahi import exceptions as sx

from . import candles as cd
from . import config
from .auth import TokenManager, classify
from .util import ProviderError, RateLimiter, TTLCache

log = logging.getLogger("trading.live")

Broadcast = Callable[[dict], None]


def _tick_message(data: dict) -> dict:
    """Normalise an SDK tick (paise) into the browser message (rupees)."""

    def rupees(key: str) -> float | None:
        v = data.get(key)
        return None if v is None else v / 100

    ltt = data.get("last_trade_time")
    return {
        "type": "tick",
        "id": data["instrument_id"],
        "ltp": rupees("last_trade_price"),
        "t": (ltt // 1000) if ltt else int(time.time()),
        "vol": data.get("volume_today"),
        "oi": data.get("open_interest"),
        "pc": rupees("prev_close_price") or None,
        "o": rupees("open_price") or None,
        "h": rupees("high_price") or None,
        "l": rupees("low_price") or None,
    }


class FeedThread:
    """Runs ``SahiFeed.consume()`` on a worker thread, rebuilding it after fatal errors."""

    def __init__(self, tokens: TokenManager, broadcast: Broadcast, initial_ids: list[int]):
        self._tokens = tokens
        self._broadcast = broadcast
        self._ids: set[int] = set(initial_ids)
        self._lock = threading.Lock()
        self._feed: SahiFeed | None = None
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, name="sahi-feed", daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        feed = self._feed
        if feed is not None:
            try:
                feed.stop()
            except Exception:  # noqa: BLE001 - shutting down
                pass

    def subscribe(self, ids: list[int]) -> None:
        with self._lock:
            new = [i for i in ids if i not in self._ids]
            self._ids.update(new)
            feed = self._feed
        if new and feed is not None:
            try:
                feed.subscribe_quote(new)
            except Exception:  # noqa: BLE001
                log.exception("subscribe failed")

    def _on_data(self, data: dict, meta: dict) -> None:
        kind = meta.get("type")
        if kind in ("quote_tick", "ltp_tick", "depth_tick"):
            self._broadcast(_tick_message(data))
        elif kind == "error":
            log.warning("feed error event: %s", meta)

    def _run(self) -> None:
        backoff = 2.0
        while not self._stop.is_set():
            try:
                token = self._tokens.get()
                feed = SahiFeed(SahiAPI(token))
                with self._lock:
                    self._feed = feed
                    ids = list(self._ids)
                feed.subscribe_quote(ids, on_data_received=self._on_data)
                backoff = 2.0
                feed.consume()
            except sx.SahiFeedAuthExpiredException:
                log.info("feed token expired; minting a new one")
                try:
                    self._tokens.refresh()
                except Exception as exc:  # noqa: BLE001
                    log.warning("token refresh failed: %s", classify(exc).code)
            except Exception as exc:  # noqa: BLE001
                log.warning("feed stopped: %s", type(exc).__name__)
            finally:
                with self._lock:
                    self._feed = None
            if self._stop.wait(backoff):
                break
            backoff = min(backoff * 2, 60.0)


class LiveProvider:
    mode = "live"

    def __init__(self) -> None:
        self.tokens = TokenManager()
        self.api: SahiAPI | None = None
        self.indices: dict[str, dict] = {k: dict(v) for k, v in config.INDICES.items()}
        self.ready = False
        self.error: ProviderError | None = None
        self._broadcast: Broadcast = lambda _msg: None
        self._feed: FeedThread | None = None
        self._cache = TTLCache()
        self._lim_candles = RateLimiter(0.6)
        self._lim_chain = RateLimiter(0.6)
        self._lim_quote = RateLimiter(1.1)
        self._known_option_ids: set[int] = set()
        self._task: asyncio.Task | None = None

    # ---- lifecycle --------------------------------------------------------
    async def start(self, broadcast: Broadcast) -> None:
        self._broadcast = broadcast
        self._task = asyncio.create_task(self._connect_loop())

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()
        if self._feed:
            self._feed.stop()

    async def _connect_loop(self) -> None:
        while not self.ready:
            try:
                await asyncio.to_thread(self._init_sync)
                self.ready, self.error = True, None
                log.info("live provider ready")
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                self.error = classify(exc)
                if self.error.code == "internal":
                    log.exception("unexpected init failure")
                else:
                    log.warning("live init failed: %s", self.error.code)
                await asyncio.sleep(60)  # mint limit is per minute

    def _init_sync(self) -> None:
        token = self.tokens.get()
        self.api = SahiAPI(token)
        self._resolve_instruments()
        self._feed = FeedThread(self.tokens, self._broadcast, [v["id"] for v in self.indices.values()])
        self._feed.start()

    def _resolve_instruments(self) -> None:
        """Look up index ids and lot sizes in the scrip master; keep fallbacks on failure."""
        assert self.api is not None
        try:
            rows = self.api.get_instruments()
        except Exception as exc:  # noqa: BLE001
            log.warning("scrip master unavailable (%s); using built-in ids", type(exc).__name__)
            return
        by_name = {r["company_name"]: r for r in rows if r.get("instrument_type") == "IDX"}
        lots: dict[str, int] = {}
        for r in rows:
            if r.get("instrument_type") == "OPTIDX" and r.get("underlying_symbol") not in lots:
                lots[r["underlying_symbol"]] = int(r["lot_size"])
        for sym, cfg in self.indices.items():
            for name in cfg["names"]:
                if name in by_name:
                    cfg["id"] = int(by_name[name]["id"])
                    break
            if cfg["underlying"] in lots:
                cfg["lot"] = lots[cfg["underlying"]]

    # ---- helpers ----------------------------------------------------------
    def _require_ready(self) -> SahiAPI:
        if not self.ready or self.api is None:
            raise self.error or ProviderError("starting", "Connecting to Sahi...")
        return self.api

    def _call(self, limiter: RateLimiter, fn_name: str, *args: Any, **kwargs: Any) -> Any:
        """Call an SDK method with rate limiting and one re-auth retry on 401."""
        for attempt in (1, 2):
            api = self._require_ready()
            limiter.wait()
            try:
                return getattr(api, fn_name)(*args, **kwargs)
            except sx.SahiAuthenticationException:
                if attempt == 2:
                    raise
                api.set_access_token(self.tokens.refresh())
        raise ProviderError("internal", "Unexpected server error.", 500)

    def status(self) -> dict:
        return {
            "mode": self.mode,
            "ready": self.ready,
            "error": None if self.ready or not self.error else {"code": self.error.code, "message": self.error.message},
        }

    async def config(self) -> dict:
        return {
            k: {"label": v["label"], "id": v["id"], "lot": v["lot"], "step": v["step"]}
            for k, v in self.indices.items()
        }

    def subscribe(self, ids: list[int]) -> None:
        if self._feed:
            self._feed.subscribe(ids)

    def is_known_instrument(self, instrument_id: int) -> bool:
        return instrument_id in self._known_option_ids or any(v["id"] == instrument_id for v in self.indices.values())

    # ---- candles ----------------------------------------------------------
    def _candles_sync(self, instrument_id: int, tf: str, bars: int) -> list[dict]:
        key = ("candles", instrument_id, tf, bars)
        cached = self._cache.get(key)
        if cached is not None:
            return cached
        size = cd.NATIVE_SIZE.get(tf) or cd.NATIVE_SIZE[cd.DERIVED_SOURCE[tf]]
        now_ms = int(time.time() * 1000)
        floor_ms = now_ms - cd.LOOKBACK_DAYS[tf] * 86_400_000
        to_ms, base_rows, result = now_ms, [], []
        for _ in range(6):  # each page holds up to 2500 candles
            page = self._call(self._lim_candles, "get_candles", instrument_id, size, floor_ms, to_ms, include_partial=True)
            raw = page.get("candles") or []
            if not raw:
                break
            base_rows = cd.parse_api_candles(raw) + base_rows
            result = cd.build_timeframe(tf, base_rows, bars)
            if len(result) >= bars or not page.get("has_more"):
                break
            to_ms = raw[0][0] - 1
            if to_ms <= floor_ms:
                break
        out = cd.to_json(result)
        self._cache.put(key, out, 4.0)
        return out

    async def candles(self, sym: str, tf: str, bars: int) -> list[dict]:
        iid = self.indices[sym]["id"]
        return await asyncio.to_thread(self._candles_sync, iid, tf, bars)

    async def option_candles(self, instrument_id: int, tf: str, bars: int) -> list[dict]:
        return await asyncio.to_thread(self._candles_sync, instrument_id, tf, bars)

    # ---- option chain -----------------------------------------------------
    @staticmethod
    def _leg(leg: dict | None) -> dict | None:
        if not leg:
            return None
        g = leg.get("greeks") or {}

        def rupees(key: str) -> float | None:
            return (leg.get(key) or 0) / 100 or None   # missing / zero book side -> None

        return {
            "id": leg["instrument_id"],
            "ltp": leg["last_trade_price"] / 100,
            "bid": rupees("top_bid_price"),
            "ask": rupees("top_ask_price"),
            "bid_qty": leg.get("top_bid_qty"),
            "ask_qty": leg.get("top_ask_qty"),
            "oi": leg.get("open_interest"),
            "vol": leg.get("volume_today"),
            "iv": leg.get("implied_volatility"),
            "delta": g.get("delta"),
            "pc": (leg.get("prev_close_price") or 0) / 100 or None,
        }

    def _chain_sync(self, sym: str, width: int) -> dict:
        cfg = self.indices[sym]
        key = ("chain", sym, width)
        cached = self._cache.get(key)
        if cached is not None:
            return cached
        raw = self._call(self._lim_chain, "get_option_chain", cfg["id"])
        spot = raw.get("last_price")
        rows = [r for r in raw.get("strikes", []) if r.get("ce") and r.get("pe")]
        if not rows:
            raise ProviderError("no_chain", "No option chain is available for this index right now.", 404)
        if spot is None:
            spot = rows[len(rows) // 2]["strike"]
        atm_i = min(range(len(rows)), key=lambda i: abs(rows[i]["strike"] - spot))
        picked = rows[max(0, atm_i - width): atm_i + width + 1]
        strikes = []
        for r in picked:
            ce, pe = self._leg(r["ce"]), self._leg(r["pe"])
            self._known_option_ids.update([ce["id"], pe["id"]])  # type: ignore[index]
            strikes.append({"strike": r["strike"] / 100, "ce": ce, "pe": pe})
        out = {
            "sym": sym,
            "expiry": raw.get("expiry"),
            "spot": spot / 100,
            "prev_close": self._prev_close(cfg["id"]),
            "atm": rows[atm_i]["strike"] / 100,
            "strikes": strikes,
        }
        self._cache.put(key, out, 3.0)
        return out

    def _prev_close(self, instrument_id: int) -> float | None:
        key = ("pc", instrument_id)
        cached = self._cache.get(key)
        if cached is not None:
            return cached or None
        try:
            q = self._call(self._lim_quote, "get_quotes", instrument_id)["data"].get(str(instrument_id)) or {}
            pc = (q.get("prev_close_price") or 0) / 100
        except Exception as exc:  # noqa: BLE001
            log.info("prev close unavailable: %s", type(exc).__name__)
            pc = 0
        self._cache.put(key, pc, 300.0)
        return pc or None

    async def chain(self, sym: str, width: int) -> dict:
        return await asyncio.to_thread(self._chain_sync, sym, width)
