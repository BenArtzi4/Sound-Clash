"""Conditional Sentry init.

Skips initialization in tests (``PYTEST_CURRENT_TEST`` is set by pytest)
and when ``SENTRY_DSN_BACKEND`` is empty.

Startup writes one line saying whether Sentry is on, through uvicorn's own
logger (the app configures no logging of its own, so a plain app logger's INFO
line never reaches the Render log). In December 2026 the backend project had
no event in 90 days and nothing on the service showed whether the DSN was set;
this line answers that from the Render log after each deploy.
"""

from __future__ import annotations

import logging
import os

from app.config import get_settings

_startup_log = logging.getLogger("uvicorn.error")


def install() -> None:
    if os.environ.get("PYTEST_CURRENT_TEST"):
        return
    dsn = get_settings().sentry_dsn_backend
    if not dsn:
        _startup_log.warning("sentry: off (SENTRY_DSN_BACKEND is not set)")
        return

    import sentry_sdk

    sentry_sdk.init(dsn=dsn, traces_sample_rate=0.0, send_default_pii=False)
    _startup_log.info("sentry: on")
