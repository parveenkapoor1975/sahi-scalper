"""Pure candle helpers: parsing, session filtering and timeframe aggregation.

Sahi serves 1m/3m/5m/15m/30m/1h/1d. The UI also offers 4h, 1W, 1M and 1Y, which are
built here from 1h (4h) and 1d (1W/1M/1Y). Times are epoch *seconds*, prices rupees.
A candle row is ``[t, o, h, l, c, v]``.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

IST_OFFSET = 19800  # UTC+05:30 in seconds
SESSION_OPEN = 9 * 3600 + 15 * 60  # 09:15 IST
SESSION_CLOSE = 15 * 3600 + 30 * 60  # 15:30 IST
DAY = 86400

BUCKET_SEC = {"1m": 60, "5m": 300, "15m": 900, "1h": 3600, "4h": 14400}
INTRADAY = tuple(BUCKET_SEC)
NATIVE_SIZE = {"1m": "1m", "5m": "5m", "15m": "15m", "1h": "1h", "1D": "1d"}
DERIVED_SOURCE = {"4h": "1h", "1W": "1D", "1M": "1D", "1Y": "1D"}

# Calendar days of history to request for ~300 bars of each UI timeframe (or more).
LOOKBACK_DAYS = {"1m": 6, "5m": 12, "15m": 30, "1h": 100, "4h": 260, "1D": 520, "1W": 2300, "1M": 9500, "1Y": 9500}


def parse_api_candles(raw: list[list]) -> list[list[float]]:
    """Sahi candles (epoch ms, paise) -> [t_sec, o, h, l, c, v] in rupees."""
    return [
        [row[0] // 1000, row[1] / 100, row[2] / 100, row[3] / 100, row[4] / 100, float(row[5])]
        for row in raw
    ]


def _ist(t: float) -> datetime:
    return datetime.fromtimestamp(t + IST_OFFSET, tz=timezone.utc)


def in_session(t: float) -> bool:
    """True for a weekday timestamp inside 09:15-15:30 IST."""
    d = _ist(t)
    if d.weekday() >= 5:
        return False
    sec = d.hour * 3600 + d.minute * 60 + d.second
    return SESSION_OPEN <= sec < SESSION_CLOSE


def group_key(tf: str, t: float):
    """Key identifying the candle of timeframe ``tf`` that contains timestamp ``t``."""
    if tf in BUCKET_SEC:
        return int((t + IST_OFFSET - SESSION_OPEN) // BUCKET_SEC[tf])
    d = _ist(t)
    if tf == "1D":
        return (d.year, d.month, d.day)
    if tf == "1W":
        monday = d.date() - timedelta(days=d.weekday())
        return (monday.year, monday.month, monday.day)
    if tf == "1M":
        return (d.year, d.month)
    if tf == "1Y":
        return (d.year,)
    raise ValueError(f"unknown timeframe {tf!r}")


def bucket_start(tf: str, t: float) -> int:
    """Epoch-second start of the ``tf`` candle containing ``t``."""
    if tf in BUCKET_SEC:
        return int(group_key(tf, t) * BUCKET_SEC[tf] + SESSION_OPEN - IST_OFFSET)
    d = _ist(t)
    if tf == "1D":
        start = datetime(d.year, d.month, d.day, tzinfo=timezone.utc)
    elif tf == "1W":
        monday = d.date() - timedelta(days=d.weekday())
        start = datetime(monday.year, monday.month, monday.day, tzinfo=timezone.utc)
    elif tf == "1M":
        start = datetime(d.year, d.month, 1, tzinfo=timezone.utc)
    elif tf == "1Y":
        start = datetime(d.year, 1, 1, tzinfo=timezone.utc)
    else:
        raise ValueError(f"unknown timeframe {tf!r}")
    return int(start.timestamp() - IST_OFFSET)


def drop_off_session(rows: list[list[float]]) -> list[list[float]]:
    """Remove padding candles outside market hours (weekends, nights) for intraday data."""
    return [r for r in rows if in_session(r[0])]


def drop_flat_empty(rows: list[list[float]]) -> list[list[float]]:
    """Remove holiday/weekend padding: zero-volume candles with no price movement."""
    return [r for r in rows if not (r[5] == 0 and r[1] == r[2] == r[3] == r[4])]


def aggregate(tf: str, rows: list[list[float]]) -> list[list[float]]:
    """Group ascending base candles into ``tf`` candles."""
    out: list[list[float]] = []
    last_key = None
    for t, o, h, l, c, v in rows:
        key = group_key(tf, t)
        if key != last_key:
            out.append([bucket_start(tf, t), o, h, l, c, v])
            last_key = key
        else:
            cur = out[-1]
            cur[2] = max(cur[2], h)
            cur[3] = min(cur[3], l)
            cur[4] = c
            cur[5] += v
    return out


def build_timeframe(tf: str, base_rows: list[list[float]], bars: int) -> list[list[float]]:
    """Turn base-size candles into the requested UI timeframe and keep the last ``bars``."""
    rows = sorted(base_rows, key=lambda r: r[0])
    if tf in DERIVED_SOURCE:
        rows = drop_off_session(rows) if tf == "4h" else drop_flat_empty(rows)
        rows = aggregate(tf, rows)
    elif tf == "1D":
        rows = aggregate("1D", drop_flat_empty(rows))  # also normalises start to IST midnight
    else:
        rows = drop_off_session(rows)
    return rows[-bars:]


def to_json(rows: list[list[float]]) -> list[dict]:
    return [{"t": int(r[0]), "o": r[1], "h": r[2], "l": r[3], "c": r[4], "v": r[5]} for r in rows]
