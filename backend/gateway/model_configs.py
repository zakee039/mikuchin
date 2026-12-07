"""Safe public metadata for locally registered native model configurations."""
from __future__ import annotations

import json
import os
import re
from pathlib import Path

NAME = re.compile(r"[A-Za-z0-9_-][A-Za-z0-9_.-]{0,94}\.json")

def read_json(path):
    if path.stat().st_size > 256 * 1024:
        raise ValueError("configuration too large")
    obj = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(obj, dict):
        raise ValueError("invalid configuration")
    return obj

def registered(root, name):
    if not isinstance(name, str) or not NAME.fullmatch(name) or ".." in name:
        raise ValueError("invalid model configuration filename")
    folder = (Path(root) / "config").resolve()
    path = folder / name
    if not path.is_file() or path.is_symlink() or path.resolve().parent != folder:
        raise ValueError("configuration not registered")
    obj = read_json(path)
    if not isinstance(obj.get("exe"), str) or not isinstance(obj.get("args"), list) or not all(isinstance(a, str) for a in obj["args"]):
        raise ValueError("invalid native model configuration")
    return obj

def current(root):
    root = Path(root)
    try:
        prefs = read_json(root / "launcher" / "preferences.json")
        active = read_json(root / "active-model-config.json")
        name = active.get("mikuchin_config_file")
        if not name:
            name = prefs.get("model_config")
            if registered(root, name).get("model_name") != active.get("model_name"):
                return "", active
        return name, active
    except (OSError, ValueError, TypeError):
        return "", {}

def catalog(root):
    root = Path(root)
    active, config = current(root)
    choices = []
    for path in sorted((root / "config").glob("*.json")):
        try:
            obj = registered(root, path.name)
        except (OSError, ValueError, TypeError):
            continue
        model = str(obj.get("model_name") or path.stem)[:180]
        choices.append({"id": path.name, "name": str(obj.get("display_name") or model)[:180],
                        "model": model, "current": path.name == active})
    return {"configs": choices, "current": active,
            "display_name": str(config.get("display_name") or config.get("model_name") or "")[:180]}

def atomic_json(path, obj):
    path = Path(path)
    temp = path.with_name(path.name + ".model-switch.tmp")
    try:
        temp.write_text(json.dumps(obj, ensure_ascii=False, indent=2), encoding="utf-8")
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)
