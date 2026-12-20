"""Exercises LiveProvider's Sahi parsing with a fake SDK client (documented wire formats: paise, epoch ms)."""

import pytest

from backend.provider_live import LiveProvider, _tick_message
from backend.util import ProviderError, RateLimiter


class FakeApi:
    def __init__(self):
        now_ms = (1793591100 + 4 * 60) * 1000  # last candle Mon 2026-11-02 09:19 IST; first is 09:15 (session open)
        self.candles = [[now_ms - (4 - i) * 60_000, 2_450_000 + i, 2_450_100 + i, 2_449_900 + i, 2_450_050 + i, 100 + i] for i in range(5)]

    def get_candles(self, iid, size, from_ms, to_ms, include_partial=False, **_):
        return {"candles": self.candles, "has_more": False}

    def get_option_chain(self, underlying_id, expiry=None, **_):
        def leg(i, p):
            return {"instrument_id": i, "last_trade_price": p, "open_interest": 123456, "volume_today": 9,
                    "implied_volatility": 12.5, "greeks": {"delta": 0.5}, "prev_close_price": p - 100,
                    "top_bid_price": p - 50, "top_bid_qty": 455, "top_ask_price": p + 5, "top_ask_qty": 1040}

        strikes = [{"strike": 2_450_000 + 5000 * i, "ce": leg(1000 + i, 15000 + i), "pe": leg(2000 + i, 14000 + i)} for i in range(-6, 7)]
        strikes.insert(0, {"strike": 2_000_000, "ce": None, "pe": None})  # unlisted legs must be skipped
        return {"underlying_id": underlying_id, "expiry": "2027-01-05", "last_price": 2_450_700, "strikes": strikes}

    def get_quotes(self, iid, **_):
        return {"data": {str(iid): {"prev_close_price": 2_440_000}}}


@pytest.fixture()
def provider():
    p = LiveProvider()
    p.api, p.ready = FakeApi(), True
    p._lim_candles = p._lim_chain = p._lim_quote = RateLimiter(0)
    return p


def test_candles_converted_to_rupees_and_seconds(provider):
    out = provider._candles_sync(10854, "1m", 300)
    assert out and out[0]["o"] == 24500.0 and out[0]["t"] % 60 == 0 and out[0]["t"] < 2**32


def test_chain_picks_window_around_atm_and_converts(provider):
    ch = provider._chain_sync("NIFTY", 4)
    assert ch["spot"] == 24507.0 and ch["expiry"] == "2027-01-05" and ch["prev_close"] == 24400.0
    assert len(ch["strikes"]) == 9 and ch["atm"] == 24500.0
    assert ch["strikes"][4]["strike"] == 24500.0 and ch["strikes"][4]["ce"]["ltp"] == 150.0
    assert provider.is_known_instrument(ch["strikes"][4]["ce"]["id"])


def test_chain_carries_real_bid_ask_in_rupees(provider):
    leg = provider._chain_sync("NIFTY", 4)["strikes"][4]["ce"]
    assert leg["ltp"] == 150.0 and leg["bid"] == 149.5 and leg["ask"] == 150.05
    assert leg["bid_qty"] == 455 and leg["ask_qty"] == 1040


def test_chain_missing_book_side_is_none_not_zero(provider):
    orig = provider.api.get_option_chain

    def no_book(*a, **k):
        raw = orig(*a, **k)
        for r in raw["strikes"]:
            for side in ("ce", "pe"):
                if r.get(side):
                    r[side].update(top_bid_price=None, top_bid_qty=None, top_ask_price=0, top_ask_qty=None)
        return raw

    provider.api.get_option_chain = no_book
    leg = provider._chain_sync("NIFTY", 4)["strikes"][4]["pe"]
    assert leg["bid"] is None and leg["ask"] is None


def test_chain_without_listed_legs_raises_clean_error(provider):
    provider.api.get_option_chain = lambda *_a, **_k: {"last_price": 1, "strikes": [{"strike": 1, "ce": None, "pe": None}]}
    with pytest.raises(ProviderError) as e:
        provider._chain_sync("NIFTY", 4)
    assert e.value.code == "no_chain"


def test_not_ready_gives_helpful_error():
    p = LiveProvider()
    p.error = ProviderError("key_not_approved", "approve it")
    with pytest.raises(ProviderError) as e:
        p._require_ready()
    assert e.value.code == "key_not_approved"
    assert p.status()["error"]["code"] == "key_not_approved"


def test_tick_message_normalises_paise_and_index_without_time():
    m = _tick_message({"instrument_id": 10854, "last_trade_price": 2_450_075, "prev_close_price": 2_440_000, "volume_today": 5})
    assert m["ltp"] == 24500.75 and m["pc"] == 24400.0 and m["t"] > 1_700_000_000 and m["id"] == 10854
