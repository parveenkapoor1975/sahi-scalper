"""Entry point:  python run.py  [--mock]"""

import sys

if "--mock" in sys.argv:
    import os

    os.environ["SAHI_MOCK"] = "1"

import uvicorn

from backend import config

if __name__ == "__main__":
    config.assert_loopback_host()
    uvicorn.run("backend.main:app", host=config.HOST, port=config.PORT, log_level="info")
