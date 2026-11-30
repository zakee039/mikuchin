"""Resolve the serving directory of the pinned official PolyStrata engine."""
from pathlib import Path


def serving_root(checkout: Path) -> Path:
    terminal = checkout.resolve() / "terminal"
    if not (terminal / "serve" / "server.py").is_file():
        raise FileNotFoundError("Pinned official PolyStrata checkout is missing terminal/serve/server.py")
    return terminal
