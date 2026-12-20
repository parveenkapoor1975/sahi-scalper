"""Offline mock provider with the same interface as ``LiveProvider``.

Used with ``SAHI_MOCK=1`` for demos, tests and when the market is closed / the key is not
approved. History is a random walk (seeded, so it is stable between restarts of a day);
live ticks keep running 24x7. Option prices are derived from the index with a simple
premium model, so index and option charts stay coherent.
"""

from __future__ import annotations

import asyncio
import math
import random
import time
from datetime import datetime, timedelta, timezone

from . import candles as cd
from . import config
from .util import ProviderError

BASE = {"NIFTY": 24500.0, "BANKNIFTY": 52000.0, "SENSEX": 81000.0}
VOL = {"NIFTY": 6.0, "BANKNIFTY": 16.0, "SENSEX": 24.0}  # 1-minute std-dev in points
ID_SPACE = 100_000  # option id block per index
OPT_BASE = 5_000_000
SYM_ORDER = ["NIFTY", "BANKNIFTY", "SENSEX"]


def _premium(spot: float, strike: float, opt: str, step: float) -> float:
    """Toy option premium: intrinsic + a time value that decays away from the money."""
    intrinsic = max(0.0, spot - strike) if opt == "CE" else max(0.0, strike - spot)
    dist = abs(spot - strike) / (step * 3)
    time_value = (spot * 0.0035) * math.exp(-(dist ** 2))
    return round(max(0.05, intrinsic + time_value), 2)


class MockProvider:
    mode = "mock"

    def __init__(self) -> None:
        self.ready = True
        self.error = None
        self.indices = {k: dict(v) for k, v in config.INDICES.items()}
        for sym, cfg in self.indices.items():
            cfg["id"] = {"NIFTY": 10854, "BANKNIFTY": 10829, "SENSEX": 736320}[sym]
        self._broadcast = lambda _m: None
        self._rng = random.Random(int(time.time() // 86400))
        self._spot: dict[str, float] = {}
        self._prev_close: dict[str, float] = {}
        self._m1: dict[str, list[list[float]]] = {}
        self._d1: dict[str, list[list[float]]] = {}
        self._subs: set[int] = set()
        self._task: asyncio.Task | None = None
        for sym in SYM_ORDER:
            self._seed_history(sym)

    # ---- history ----------------------------------------------------------
    def _seed_history(self, sym: str) -> None:
        rng, price, vol = self._rng, BASE[sym], VOL[sym]
        # daily series ~ 2.5 years of weekdays
        d1: list[list[float]] = []
        day = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=900)
        px = price * 0.8
        while day.date() < datetime.now(timezone.utc).date():
            if day.weekday() < 5:
                o = px
                c = max(100.0, o + rng.gauss(0.0004 * o, vol * 7))
                h, l = max(o, c) + abs(rng.gauss(0, vol * 4)), min(o, c) - abs(rng.gauss(0, vol * 4))
                t = int(day.timestamp()) - cd.IST_OFFSET
                d1.append([t, o, h, l, c, rng.uniform(5e7, 2e8)])
                px = c
            day += timedelta(days=1)
        # scale so the series ends near BASE
        k = price / d1[-1][4]
        d1 = [[r[0], r[1] * k, r[2] * k, r[3] * k, r[4] * k, r[5]] for r in d1]
        self._d1[sym] = d1
        # 1-minute series for the last ~10 weekdays, sessions only
        m1: list[list[float]] = []
        px = d1[-1][4]
        now = time.time()
        days_back, collected = 0, 0
        starts: list[int] = []
        while collected < 10 and days_back < 30:
            d = datetime.fromtimestamp(now - days_back * 86400 + cd.IST_OFFSET, tz=timezone.utc)
            if d.weekday() < 5:
                s = int(datetime(d.year, d.month, d.day, tzinfo=timezone.utc).timestamp()) - cd.IST_OFFSET + cd.SESSION_OPEN
                starts.append(s)
                collected += 1
            days_back += 1
        for s in sorted(starts):
            for i in range(375):
                t = s + i * 60
                if t > now:
                    break
                o = px
                c = max(50.0, o + rng.gauss(0, vol))
                h, l = max(o, c) + abs(rng.gauss(0, vol * 0.4)), min(o, c) - abs(rng.gauss(0, vol * 0.4))
                m1.append([t, o, h, l, c, float(rng.randint(2000, 90000))])
                px = c
        self._m1[sym] = m1
        self._spot[sym] = px
        self._prev_close[sym] = d1[-1][4]

    # ---- lifecycle --------------------------------------------------------
    async def start(self, broadcast) -> None:
        self._broadcast = broadcast
        self._task = asyncio.create_task(self._ticker())

    async def stop(self) -> None:
        if self._task:
            self._task.cancel()

    async def _ticker(self) -> None:
        rng = random.Random()
        while True:
            await asyncio.sleep(0.5)
            now = int(time.time())
            for sym in SYM_ORDER:
                spot = max(50.0, self._spot[sym] + rng.gauss(0, VOL[sym] * 0.18))
                self._spot[sym] = spot
                self._apply_tick(sym, now, spot)
                self._broadcast({"type": "tick", "id": self.indices[sym]["id"], "ltp": round(spot, 2), "t": now,
                                 "pc": self._prev_close[sym]})
            for oid in list(self._subs):
                dec = self._decode(oid)
                if dec:
                    sym, strike, opt = dec
                    ltp = _premium(self._spot[sym], strike, opt, self.indices[sym]["step"])
                    self._broadcast({"type": "tick", "id": oid, "ltp": ltp, "t": now})

    def _apply_tick(self, sym: str, now: int, price: float) -> None:
        rows = self._m1[sym]
        minute = now - now % 60
        if rows and rows[-1][0] == minute:
            r = rows[-1]
            r[2], r[3], r[4], r[5] = max(r[2], price), min(r[3], price), price, r[5] + 5
        else:
            rows.append([minute, price, price, price, price, 5.0])
        if len(rows) > 6000:
            del rows[:1000]

    # ---- ids --------------------------------------------------------------
    def _encode(self, sym: str, strike: float, opt: str) -> int:
        step = self.indices[sym]["step"]
        return OPT_BASE + SYM_ORDER.index(sym) * ID_SPACE + int(round(strike / step)) * 2 + (0 if opt == "CE" else 1)

    def _decode(self, oid: int) -> tuple[str, float, str] | None:
        n = oid - OPT_BASE
        if n < 0 or n >= ID_SPACE * len(SYM_ORDER):
            return None
        sym = SYM_ORDER[n // ID_SPACE]
        k, half = divmod(n % ID_SPACE, 2)
        return sym, k * self.indices[sym]["step"], "CE" if half == 0 else "PE"

    # ---- interface --------------------------------------------------------
    def status(self) -> dict:
        return {"mode": self.mode, "ready": True, "error": None}

    async def config(self) -> dict:
        return {
            k: {"label": v["label"], "id": v["id"], "lot": v["lot"], "step": v["step"]}
            for k, v in self.indices.items()
        }

    def subscribe(self, ids: list[int]) -> None:
        self._subs.update(i for i in ids if self._decode(i))

    def is_known_instrument(self, instrument_id: int) -> bool:
        return self._decode(instrument_id) is not None or any(v["id"] == instrument_id for v in self.indices.values())

    def _series_for(self, sym: str, tf: str, bars: int, transform=None) -> list[dict]:
        base = self._d1[sym] if tf in ("1D", "1W", "1M", "1Y") else self._m1[sym]
        rows = [list(r) for r in base]
        if transform:
            rows = [transform(r) for r in rows]
        if tf == "1h" or tf == "4h":
            # intraday sessions are 375 minutes; build hourly bars from minutes
            rows = cd.aggregate("1h", rows)
        elif tf in ("5m", "15m"):
            rows = cd.aggregate(tf, rows)
        if tf == "4h":
            rows = cd.aggregate("4h", rows)
        if tf in ("1W", "1M", "1Y"):
            rows = cd.aggregate(tf, rows)
        return cd.to_json(rows[-bars:])

    async def candles(self, sym: str, tf: str, bars: int) -> list[dict]:
        return self._series_for(sym, tf, bars)

    async def option_candles(self, instrument_id: int, tf: str, bars: int) -> list[dict]:
        dec = self._decode(instrument_id)
        if not dec:
            raise ProviderError("unknown_instrument", "Unknown instrument.", 404)
        sym, strike, opt = dec
        step = self.indices[sym]["step"]

        def to_opt(r: list[float]) -> list[float]:
            o, h, l, c = (_premium(r[i], strike, opt, step) for i in (1, 2, 3, 4))
            return [r[0], o, max(o, h, l, c), min(o, h, l, c), c, r[5]]

        return self._series_for(sym, tf, bars, to_opt)

    @staticmethod
    def _book(ltp: float, rng: random.Random) -> dict:
        """Synthetic top-of-book on the 0.05 tick: bid < ltp <= ask, spread ~0.3% of price (min 1 tick)."""
        ticks = max(1, round(ltp * 0.003 / 0.05))
        bid = math.floor(ltp / 0.05 - 1e-9) * 0.05 - (ticks - 1) * 0.05
        ask = math.ceil(ltp / 0.05 - 1e-9) * 0.05 + (ticks - 1) * 0.05
        bid, ask = round(bid, 2), round(ask, 2)
        if bid >= ltp:  # ltp sat exactly on a tick
            bid = round(bid - 0.05, 2)
        return {"bid": bid if bid > 0 else None, "ask": ask,
                "bid_qty": rng.randint(50, 1500), "ask_qty": rng.randint(50, 1500)}

    async def chain(self, sym: str, width: int) -> dict:
        cfg = self.indices[sym]
        step, spot = cfg["step"], self._spot[sym]
        atm = round(spot / step) * step
        today = datetime.now(timezone.utc).date()
        expiry = today + timedelta(days=(3 - today.weekday()) % 7 or 7)
        strikes = []
        for i in range(-width, width + 1):
            k = atm + i * step
            rng = random.Random(f"{sym}{k}{today}")
            leg = lambda opt: (lambda p: {  # noqa: E731
                "id": self._encode(sym, k, opt),
                "ltp": p,
                "oi": rng.randint(50_000, 4_000_000),
                "vol": rng.randint(10_000, 900_000),
                "iv": round(rng.uniform(10, 18), 2),
                "delta": None,
                "pc": None,
                **self._book(p, rng),
            })(_premium(spot, k, opt, step))
            strikes.append({"strike": float(k), "ce": leg("CE"), "pe": leg("PE")})
        return {"sym": sym, "expiry": expiry.isoformat(), "spot": round(spot, 2), "prev_close": self._prev_close[sym],
                "atm": float(atm), "strikes": strikes}
