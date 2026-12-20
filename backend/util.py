"""Small shared helpers: TTL cache, per-endpoint rate limiter and provider errors."""

from __future__ import annotations

import threading
import time
from typing import Any, Callable


class ProviderError(Exception):
    """An error that is safe to show to the browser (no secrets, no internals)."""

    def __init__(self, code: str, message: str, status: int = 503):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


class TTLCache:
    def __init__(self, max_items: int = 512):
        self._d: dict[Any, tuple[float, Any]] = {}
        self._lock = threading.Lock()
        self._max = max_items

    def get(self, key: Any) -> Any | None:
        with self._lock:
            hit = self._d.get(key)
            if hit and hit[0] > time.monotonic():
                return hit[1]
            self._d.pop(key, None)
            return None

    def put(self, key: Any, value: Any, ttl: float) -> None:
        with self._lock:
            if len(self._d) >= self._max:
                now = time.monotonic()
                for k in [k for k, (exp, _) in self._d.items() if exp <= now]:
                    self._d.pop(k, None)
                if len(self._d) >= self._max:
                    self._d.pop(next(iter(self._d)))
            self._d[key] = (time.monotonic() + ttl, value)

    def get_or_set(self, key: Any, ttl: float, factory: Callable[[], Any]) -> Any:
        hit = self.get(key)
        if hit is not None:
            return hit
        value = factory()
        self.put(key, value, ttl)
        return value


class RateLimiter:
    """Blocks callers so calls are at least ``min_interval`` seconds apart."""

    def __init__(self, min_interval: float):
        self._interval = min_interval
        self._next = 0.0
        self._lock = threading.Lock()

    def wait(self) -> None:
        with self._lock:
            now = time.monotonic()
            delay = self._next - now
            self._next = max(now, self._next) + self._interval
        if delay > 0:
            time.sleep(delay)
