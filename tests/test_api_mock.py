import pytest
from fastapi.testclient import TestClient

from backend.main import app


@pytest.fixture(scope="module")
def client():
    with TestClient(app) as c:
        yield c


def test_status_and_config(client):
    s = client.get("/api/status").json()
    assert s["mode"] == "mock" and s["ready"] is True
    cfg = client.get("/api/config").json()
    assert set(cfg["indices"]) == {"NIFTY", "BANKNIFTY", "SENSEX"}
    assert cfg["indices"]["NIFTY"]["lot"] == 65


@pytest.mark.parametrize("tf", ["1m", "5m", "15m", "1h", "4h", "1D", "1W", "1M", "1Y"])
def test_candles_every_timeframe(client, tf):
    r = client.get("/api/candles", params={"sym": "NIFTY", "tf": tf, "bars": 100})
    assert r.status_code == 200
    c = r.json()["candles"]
    assert 1 <= len(c) <= 100
    for k in c:
        assert k["l"] <= min(k["o"], k["c"]) and k["h"] >= max(k["o"], k["c"])
    assert [k["t"] for k in c] == sorted(k["t"] for k in c)


def test_chain_shape(client):
    ch = client.get("/api/chain", params={"sym": "BANKNIFTY", "width": 4}).json()
    assert len(ch["strikes"]) == 9
    mid = ch["strikes"][4]
    assert mid["strike"] == ch["atm"]
    assert mid["ce"]["id"] != mid["pe"]["id"] and mid["ce"]["ltp"] > 0


@pytest.mark.parametrize("sym", ["NIFTY", "BANKNIFTY", "SENSEX"])
def test_chain_legs_carry_a_sane_book(client, sym):
    for row in client.get("/api/chain", params={"sym": sym, "width": 6}).json()["strikes"]:
        for leg in (row["ce"], row["pe"]):
            assert leg["ask"] >= leg["ltp"] > 0
            assert leg["bid"] is None or leg["bid"] < leg["ltp"]
            assert leg["bid_qty"] > 0 and leg["ask_qty"] > 0


def test_option_candles_use_chain_ids(client):
    ch = client.get("/api/chain", params={"sym": "NIFTY"}).json()
    oid = ch["strikes"][4]["ce"]["id"]
    r = client.get("/api/option-candles", params={"id": oid, "tf": "5m", "bars": 60})
    assert r.status_code == 200 and len(r.json()["candles"]) > 10


@pytest.mark.parametrize("params", [
    {"sym": "DOGE", "tf": "1m"}, {"sym": "NIFTY", "tf": "2m"}, {"sym": "NIFTY", "tf": "1m", "bars": 99999},
])
def test_candles_rejects_bad_input(client, params):
    assert client.get("/api/candles", params=params).status_code in (400, 422)


def test_option_candles_unknown_id(client):
    assert client.get("/api/option-candles", params={"id": 7, "tf": "1m"}).status_code == 404


def test_security_headers(client):
    h = client.get("/api/status").headers
    assert h["x-content-type-options"] == "nosniff" and "frame-ancestors 'none'" in h["content-security-policy"]


def test_websocket_streams_ticks_for_subscribed_ids_only(client):
    cfg = client.get("/api/config").json()["indices"]
    nifty = cfg["NIFTY"]["id"]
    with client.websocket_connect("/ws") as ws:
        assert ws.receive_json()["type"] == "hello"
        ws.send_json({"type": "sub", "ids": [nifty, 424242, "x"]})
        assert ws.receive_json() == {"type": "subscribed", "ids": [nifty]}
        for _ in range(3):
            msg = ws.receive_json()
            assert msg["type"] == "tick" and msg["id"] == nifty and msg["ltp"] > 0


def test_websocket_rejects_foreign_origin(client):
    with pytest.raises(Exception):
        with client.websocket_connect("/ws", headers={"origin": "https://evil.example"}) as ws:
            ws.receive_json()


# ---- runtime data-source switch (POST /api/mode) ------------------------------------------------
class _FakeLive:
    mode = "live"
    ready = False        # like a real LiveProvider still waiting for Sahi / key approval

    async def start(self, broadcast):
        self.broadcast = broadcast

    async def stop(self):
        pass

    def status(self):
        return {"mode": "live", "ready": False, "error": None}


def test_status_reports_available_sources(client):
    s = client.get("/api/status").json()
    assert s["available"]["mock"] is True
    assert isinstance(s["available"]["live"], bool)


def test_mode_rejects_unknown_value(client):
    assert client.post("/api/mode", json={"mode": "paper"}).status_code == 422


def test_mode_rejects_foreign_origin(client):
    r = client.post("/api/mode", json={"mode": "mock"}, headers={"origin": "https://evil.example"})
    assert r.status_code == 403


def test_live_refused_without_credentials(client, monkeypatch):
    from backend.main import TokenManager

    monkeypatch.setattr(TokenManager, "configured", staticmethod(lambda: False))
    r = client.post("/api/mode", json={"mode": "live"})
    assert r.status_code == 409 and r.json()["error"]["code"] == "not_configured"
    assert client.get("/api/status").json()["mode"] == "mock"      # nothing changed


def test_switch_to_live_and_back_to_mock(client, monkeypatch):
    import backend.main as m

    real_make = m.make_provider
    monkeypatch.setattr(m.TokenManager, "configured", staticmethod(lambda: True))
    monkeypatch.setattr(m, "make_provider", lambda mode=None: _FakeLive() if mode == "live" else real_make(mode))
    assert client.post("/api/mode", json={"mode": "live"}).json()["mode"] == "live"
    assert client.get("/api/status").json()["mode"] == "live"
    back = client.post("/api/mode", json={"mode": "mock"}).json()
    assert back["mode"] == "mock" and back["ready"] is True
    assert client.get("/api/candles", params={"sym": "NIFTY", "tf": "5m", "bars": 50}).status_code == 200


def test_switch_clears_websocket_subscriptions(client):
    cfg = client.get("/api/config").json()["indices"]
    ids = [v["id"] for v in cfg.values()]
    with client.websocket_connect("/ws") as ws:
        ws.receive_json()
        ws.send_json({"type": "sub", "ids": ids})
        assert ws.receive_json()["type"] == "subscribed"
        import backend.main as m
        assert m.hub.clients and any(m.hub.clients.values())
        m.hub.reset()
        assert not any(m.hub.clients.values())


def test_live_selected_again_restarts_a_stuck_provider(client, monkeypatch):
    import backend.main as m

    made = []
    real_make = m.make_provider
    monkeypatch.setattr(m.TokenManager, "configured", staticmethod(lambda: True))
    monkeypatch.setattr(m, "make_provider", lambda mode=None: (made.append(mode), _FakeLive() if mode == "live" else real_make(mode))[1])
    client.post("/api/mode", json={"mode": "live"})
    client.post("/api/mode", json={"mode": "live"})          # still not ready -> a fresh provider is created
    assert made.count("live") == 2
    client.post("/api/mode", json={"mode": "mock"})
    assert client.get("/api/status").json()["mode"] == "mock"
