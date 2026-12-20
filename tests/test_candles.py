from datetime import datetime, timezone

from backend import candles as cd


def ist(y, mo, d, h, mi):
    """IST wall-clock -> epoch seconds."""
    return int(datetime(y, mo, d, h, mi, tzinfo=timezone.utc).timestamp()) - cd.IST_OFFSET


MON = (2026, 11, 2)  # a Monday


def test_parse_api_candles_converts_units():
    out = cd.parse_api_candles([[1747798200000, 250000, 250125, 249850, 249975, 12450]])
    assert out == [[1747798200, 2500.0, 2501.25, 2498.5, 2499.75, 12450.0]]


def test_in_session_boundaries_and_weekend():
    assert cd.in_session(ist(*MON, 9, 15))
    assert cd.in_session(ist(*MON, 15, 29))
    assert not cd.in_session(ist(*MON, 15, 30))
    assert not cd.in_session(ist(*MON, 9, 14))
    assert not cd.in_session(ist(2026, 11, 7, 10, 0))  # Saturday


def test_bucket_start_is_aligned_to_session_open():
    t = ist(*MON, 10, 7)
    assert cd.bucket_start("5m", t) == ist(*MON, 10, 5)
    assert cd.bucket_start("15m", t) == ist(*MON, 10, 0)
    assert cd.bucket_start("1h", t) == ist(*MON, 9, 15)
    assert cd.bucket_start("1h", ist(*MON, 10, 16)) == ist(*MON, 10, 15)


def test_aggregate_5m_from_1m():
    rows = [[ist(*MON, 9, 15 + i), 100 + i, 101 + i, 99 + i, 100.5 + i, 10.0] for i in range(10)]
    out = cd.aggregate("5m", rows)
    assert len(out) == 2
    first = out[0]
    assert first[0] == ist(*MON, 9, 15)
    assert first[1] == 100 and first[4] == 104.5  # open of first, close of fifth
    assert first[2] == 105 and first[3] == 99  # max high, min low
    assert first[5] == 50.0


def test_4h_builds_from_hourly_inside_session_only():
    rows = [[ist(*MON, h, 15), 1, 2, 0.5, 1.5, 1.0] for h in range(9, 16)]  # 09:15..15:15
    rows.append([ist(*MON, 20, 0), 9, 9, 9, 9, 1.0])  # evening padding must be dropped
    out = cd.build_timeframe("4h", rows, 50)
    assert [r[0] for r in out] == [ist(*MON, 9, 15), ist(*MON, 13, 15)]


def test_weekly_monthly_yearly_from_daily():
    days = [[ist(2026, 11, d, 0, 0), 10 + d, 20 + d, 5, 15 + d, 1.0] for d in (2, 3, 4, 5, 6, 9)]
    weekly = cd.build_timeframe("1W", days, 10)
    assert len(weekly) == 2 and weekly[0][0] == ist(2026, 11, 2, 0, 0) and weekly[0][5] == 5.0
    assert len(cd.build_timeframe("1M", days, 10)) == 1
    assert cd.build_timeframe("1Y", days, 10)[0][0] == ist(2026, 1, 1, 0, 0)


def test_build_timeframe_limits_bars_and_sorts():
    rows = [[ist(*MON, 9, 15) + i * 60, 1, 1, 1, 1, 1.0] for i in range(60)][::-1]
    out = cd.build_timeframe("1m", rows, 20)
    assert len(out) == 20 and out == sorted(out, key=lambda r: r[0])
