"""Central configuration. Secrets come from environment variables / .env only."""

from __future__ import annotations

import os
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
load_dotenv(ROOT / ".env")

KEY_ID = os.getenv("SAHI_KEY_ID", "").strip()
SECRET = os.getenv("SAHI_SECRET", "").strip()
TOTP_SECRET = os.getenv("SAHI_TOTP_SECRET", "").strip()
MOCK = os.getenv("SAHI_MOCK", "").strip() == "1"

HOST = os.getenv("HOST", "127.0.0.1").strip()
PORT = int(os.getenv("PORT", "8765"))
LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}

TOKEN_FILE = ROOT / ".sahi_token"
FRONTEND_DIR = ROOT / "frontend"
SCRIP_MASTER_URL = "https://assets.sahi.com/external/instruments.csv"

# Index definitions. `names` are the scrip-master `company_name` values of the index
# row; `underlying` is the `underlying_symbol` of its option contracts. `id` / `lot`
# are fallbacks used only when the scrip master cannot be read.
INDICES = {
    "NIFTY": {"label": "NIFTY 50", "names": ["Nifty 50"], "underlying": "NIFTY", "step": 50, "id": 10854, "lot": 65},
    "BANKNIFTY": {"label": "BANKNIFTY", "names": ["Nifty Bank"], "underlying": "BANKNIFTY", "step": 100, "id": 10829, "lot": 30},
    "SENSEX": {"label": "SENSEX", "names": ["Sensex"], "underlying": "SENSEX", "step": 100, "id": 736320, "lot": 25},
}

# UI timeframe -> (native Sahi candle size, whether it is aggregated server-side)
TIMEFRAMES = ("1m", "5m", "15m", "1h", "4h", "1D", "1W", "1M", "1Y")


def assert_loopback_host() -> None:
    """Refuse to bind anywhere but loopback (security policy: never 0.0.0.0)."""
    if HOST not in LOOPBACK_HOSTS:
        raise SystemExit(f"Refusing to bind to HOST={HOST!r}. Use 127.0.0.1 or localhost.")
