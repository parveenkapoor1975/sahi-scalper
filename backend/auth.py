"""Access-token management: mint once per trading day, reuse across restarts.

Sahi tokens last until 06:00 IST and minting is limited (100/day/key), so the token is
cached in memory and in a git-ignored file (``.sahi_token``).
"""

from __future__ import annotations

import logging
import os
import threading
from datetime import datetime, timedelta, timezone

from sahiapi import get_access_token, token_expires_at
from sahiapi.sahi import exceptions as sx

from . import config
from .util import ProviderError

log = logging.getLogger("trading.auth")


def classify(exc: Exception) -> ProviderError:
    """Map an SDK exception to a browser-safe error."""
    if isinstance(exc, ProviderError):
        return exc
    if isinstance(exc, sx.SahiKeyNotApprovedException):
        return ProviderError("key_not_approved", "API key is not approved for today. Approve it in the Sahi API keys page (a TOTP key approves itself).")
    if isinstance(exc, sx.SahiInvalidTotpException):
        return ProviderError("invalid_totp", "TOTP code rejected. Check SAHI_TOTP_SECRET and your PC clock.")
    if isinstance(exc, sx.SahiAccountLockedException):
        return ProviderError("account_locked", "Sahi account is locked or frozen.")
    if isinstance(exc, sx.SahiAuthenticationException):
        return ProviderError("auth_failed", "Sahi rejected the key id/secret (wrong, expired or revoked).", 401)
    if isinstance(exc, sx.SahiRateLimitException):
        return ProviderError("rate_limited", "Sahi rate limit hit. Retrying shortly.", 429)
    if isinstance(exc, sx.SahiMaintenanceException):
        return ProviderError("maintenance", "Sahi is under maintenance (04:45-07:00 IST).")
    if isinstance(exc, (sx.SahiConnectionException, sx.SahiTimeoutException)):
        return ProviderError("network", "Cannot reach Sahi. Check your internet connection.", 502)
    if isinstance(exc, sx.SahiAPIException):
        return ProviderError("upstream_error", "Sahi returned an error for this request.", 502)
    return ProviderError("internal", "Unexpected server error.", 500)


class TokenManager:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._token: str | None = None

    @staticmethod
    def configured() -> bool:
        return bool(config.KEY_ID and config.SECRET)

    @staticmethod
    def _valid(token: str | None) -> bool:
        if not token:
            return False
        exp = token_expires_at(token)
        return exp is not None and exp > datetime.now(timezone.utc) + timedelta(minutes=2)

    def _load_file(self) -> str | None:
        try:
            tok = config.TOKEN_FILE.read_text().strip()
        except OSError:
            return None
        return tok if self._valid(tok) else None

    def _save_file(self, token: str) -> None:
        try:
            config.TOKEN_FILE.write_text(token)
            os.chmod(config.TOKEN_FILE, 0o600)
        except OSError:
            log.warning("could not persist token file")

    def _mint(self) -> str:
        # Least privilege: the app only reads market data, so never request order scopes.
        kwargs: dict = {"key_id": config.KEY_ID, "secret": config.SECRET, "scopes": ["marketdata.read"]}
        if config.TOTP_SECRET:
            import pyotp

            kwargs["totp"] = pyotp.TOTP(config.TOTP_SECRET).now()
        log.info("minting a Sahi access token")
        token = get_access_token(**kwargs)["access_token"]
        self._save_file(token)
        return token

    def get(self) -> str:
        """Return a valid token, minting only when none is usable. Blocking (use a thread)."""
        if not self.configured():
            raise ProviderError("not_configured", "Set SAHI_KEY_ID and SAHI_SECRET in .env (or run with SAHI_MOCK=1).")
        with self._lock:
            if self._valid(self._token):
                return self._token  # type: ignore[return-value]
            token = self._load_file() or self._mint()
            self._token = token
            return token

    def refresh(self) -> str:
        """Discard the current token and mint a new one (after a 401)."""
        with self._lock:
            self._token = None
            try:
                config.TOKEN_FILE.unlink(missing_ok=True)
            except OSError:
                pass
            self._token = self._mint()
            return self._token
