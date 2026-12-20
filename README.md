# SAHI Scalper v24 — live-data paper-trading terminal

A mobile-first trading screen (NIFTY / BANKNIFTY / SENSEX) that shows **real market data from Sahi**
and lets you **paper-trade** on it. **No order is ever sent to Sahi** — the API key only needs the
`marketdata.read` scope.

```
Browser (frontend/)  <-- HTTP + WebSocket -->  Python backend (backend/)  <-- HTTPS / WSS -->  Sahi API
                                               holds the key + secret
```

The secret never reaches the browser. The backend binds to `127.0.0.1` only.

## Quick start

```powershell
cd C:\Users\AkashKapoor\Desktop\Trading
python -m venv .venv
.\.venv\Scripts\python -m pip install -r requirements.txt
```

1. Put your credentials in `.env` (copy `.env.example`; `.env` is git-ignored):
   ```
   SAHI_KEY_ID=pk_...
   SAHI_SECRET=sahi_sk_...
   SAHI_TOTP_SECRET=          # only if the key is a TOTP key
   ```
2. **Approve the key for today** in the Sahi *API keys* page (Regular keys must be approved every
   trading day; approval lapses at 06:00 IST). A TOTP key approves itself when you set `SAHI_TOTP_SECRET`.
3. Run and open the page:
   ```powershell
   .\.venv\Scripts\python run.py
   # open http://127.0.0.1:8765
   ```

The top-left pill tells you what you are looking at:

| Pill | Meaning |
|---|---|
| `LIVE` (green) | Real Sahi data, streaming |
| `LIVE · RECONNECTING` (red) | Stream dropped, reconnecting automatically |
| `MOCK FEED` (purple) | Synthetic data from the backend (`--mock`) |
| `SIM` / `SIM · LIVE OFFLINE` | Offline random data (backend down or key not approved). A red banner says why; the page retries every 30 s |

## Data source dropdown (SIM / MOCK / LIVE)

Click the pill (it ends in `▾`) to open the menu and pick a source. It works like a toggle and needs no restart:

| Choice | What you get | Needs |
|---|---|---|
| `SIM` | Offline random-walk prices generated in the browser. Speed chips 1x / 15x / 60x are available | Nothing, works even without the backend |
| `MOCK FEED` | Synthetic prices streamed by the backend (same path as live, so it exercises the whole pipeline) | Backend running (`python run.py`) |
| `LIVE` | Real Sahi candles, option chain and ticks | `SAHI_KEY_ID` / `SAHI_SECRET` in `.env`, key approved today (before 09:15 IST) |

Things to know:

- Prices differ between sources, so switching **closes all open paper positions and cancels pending orders**.
  The page asks you to confirm first if you have any.
- `LIVE` is greyed out with a hint when no credentials are in `.env` or the backend is not running.
- If `LIVE` cannot connect (for example the key is not approved yet) the page falls back to `SIM`, the pill reads
  `SIM · LIVE OFFLINE` and the red banner says exactly what to fix. Pick `LIVE` again to retry.
- Your choice sticks. A source you picked is not overridden by the 30 s auto-retry.
- Close the menu with `Esc` or by clicking elsewhere.
- Every mode is paper-only. Nothing is ever sent to Sahi as an order.

## Demo without credentials / outside market hours

```powershell
.\.venv\Scripts\python run.py --mock
```

## Paper trading with the mock data (step by step)

1. **Start the backend in mock mode.** In the project folder run
   `.\.venv\Scripts\python run.py --mock` and leave the window open. (Or start it normally with
   `python run.py` and choose `MOCK FEED` from the pill in step 3.)
2. **Open the page** at <http://127.0.0.1:8765> (not by double-clicking `index.html`, which would only give SIM).
3. **Check the pill** reads `MOCK FEED` (purple) and a purple banner says the prices are synthetic. If it says `SIM`,
   click the pill and choose `MOCK FEED`.
4. **Pick what to trade.** Index selector top-left (NIFTY / BANKNIFTY / SENSEX), timeframe chips (1m ... 1Y), and
   the chart view: `INDEX`, `CE`, `PE` or `SPLIT 3x`.
5. **Pick a strike.** Open `CHAIN`, tap a CE or PE price to select that strike (ATM is highlighted).
6. **Set the risk.** In the order dock use the `-` / `+` stepper for lots (quantity = lots x lot size), and set `SL` and `TGT`
   (points from entry; `0` = off) and `TSL pts` for a trailing stop. The gear icon shows or hides the SL / TGT / TSL row.
   Dashed preview lines appear on the chart.
7. **Place the trade.** The panel has one green `Buy at <price>` and one red `Sell at <price>` button, each with its margin.
   The price follows the chart view: `INDEX` trades the index (spot), `CE` / `PE` trade that strike's call / put
   (Buy fills at the ask, Sell at the bid; the header shows e.g. `NIFTY 24 Dec 25750 Call`). In `SPLIT 3x` pick
   INDEX / CE / PE above the buttons.
   - `1-Tap Limit` fills instantly at the shown price.
   - `Limit/Trigger` lets you type a price. A *Limit* at or through the market fills at once at the best price,
     otherwise it waits (Buy limit below the market, Sell limit above) and fills at your price. A *Trigger* is a stop:
     Buy above / Sell below the last price, filled when the price runs through it.
   Margin drops (virtual ₹2,00,000 start) and a flat fee of ₹10 per order is charged. Bid / ask come from Sahi's option
   chain (refreshed every few seconds); SENSEX options have no book while the market is closed, so the last price is used.
   The index has no bid / ask, so it always uses the spot price.
8. **Watch it.** `Positions` shows average price, LTP and live P&L; `Orders` lists every order; the header shows Net P&L
   and the remaining margin. The trade pill on the chart has `MKT` and `LMT` exit buttons and quick `+SL` / `+TGT`.
9. **Adjust levels.** Drag the SL / TGT / LMT lines on the chart, or edit the numbers in the Positions card and press Save.
10. **Optional pending orders.** Press and hold on the chart to show the crosshair, press the yellow `+`,
    then `Buy ... TRG` / `Sell ... LMT`. It fills only when the live price reaches that level.
11. **Exit.** SL, TGT and trailing stop exit automatically. Otherwise press `Exit All` on a position, `MKT` on the chart pill,
    or `KILL ALL` (also cancels pending orders).
12. **Review.** Open the `Trades` tab for entry, exit, reason and P&L of every closed trade.

Tip: strategies (`ORB`, `EMA X`, `RSI Scalp`, `ST Flip`) can place paper trades for you on mock data too. Mock prices
move continuously, so this is a good way to rehearse before using `LIVE` on a trading day.

## What is live vs simulated

| Feature | Source |
|---|---|
| Index LTP, tick stream, candles (1m 5m 15m 1h 1D native; 4h, 1W, 1M, 1Y built by the backend) | Sahi |
| Option chain (9 strikes around ATM, nearest expiry), CE/PE prices, OI, option candles | Sahi |
| Orders, positions, margin (₹2,00,000 virtual), P&L, SL / TGT / trailing SL / limit exit | Local paper engine |
| Strategies ORB, EMA X, RSI Scalp, ST Flip | Local, fire on **completed** bars of the active timeframe, paper only |

Outside 09:15–15:30 IST the page shows the last session's data and the clock reads `CLOSED`; no
new candles are invented. Live ticks arrive only while the market is open.
## Chart tools (crosshair)

Press and hold on a chart to drop the yellow crosshair. It shows the price on the right axis and the
bar's date and time at the bottom. Drag to move it; tap it once to dismiss. The yellow **+** button
opens the action sheet:

| Action | What it does (paper only) |
|---|---|
| Buy N at P TRG | Pending order. Fills at P when the live price reaches P, using your lots, SL, TGT and TSL |
| Sell N at P LMT | Same, for a sell |
| Create alert | Marks the order TRIGGERED and shows a toast when the price reaches P. Opens no position |
| Draw horizontal line | Per-instrument line. Drag it, or tap it to change price, style, thickness and colour |

Pending orders sit in the **Orders** tab with a Cancel button. KILL ALL cancels them too. Every fill is
its own row in **Positions** with its own Exit; the chart shows them together as one `TOTAL` position.



## Testing

```powershell
.\.venv\Scripts\python -m pytest -q
```
31 tests: candle aggregation/session logic, the REST + WebSocket API (mock), and the Sahi parsing
path using a fake SDK client. They never touch the network or your credentials.

Manual check of the real connection:
```powershell
Invoke-RestMethod http://127.0.0.1:8765/api/status     # {"mode":"live","ready":true,...}
Invoke-RestMethod "http://127.0.0.1:8765/api/candles?sym=NIFTY&tf=5m&bars=50"
Invoke-RestMethod "http://127.0.0.1:8765/api/chain?sym=NIFTY"
```
If `ready` is `false`, `error.message` says exactly what to fix.

## Troubleshooting

| Message | Fix |
|---|---|
| API key is not approved for today | Approve it in the Sahi API keys page (or use a TOTP key) |
| Sahi rejected the key id/secret | Key revoked or secret wrong; create a new key |
| TOTP code rejected | Check `SAHI_TOTP_SECRET` and your PC clock |
| Sahi rate limit hit | Wait a minute; tokens are cached in `.sahi_token` so restarts don't re-mint (100 mints/day) |
| Port in use | Set `PORT=` in `.env` |

## Security notes

- **Rotate the key you pasted in chat** (revoke it in Sahi and create a new one); anything pasted into
  a chat should be treated as exposed. Update `.env` afterwards.
- `.env` and `.sahi_token` are in `.gitignore`. Never commit them.
- The server refuses to bind anywhere except loopback, rejects WebSocket connections from non-local
  origins, validates all query parameters, sets a strict CSP, and never returns internal error details.
- Use a key with **only `marketdata.read`**.

## Layout

```
backend/   config, auth (token cache), candles (aggregation), provider_live (Sahi SDK),
           provider_mock, main (FastAPI + WS hub)
frontend/  index.html, app.css, js/{core,data,trading,chart,ui}.js
tests/     pytest suite
run.py     entry point  (python run.py [--mock])
```

Not financial advice. Paper-trading results do not account for slippage, liquidity or exchange rules.
