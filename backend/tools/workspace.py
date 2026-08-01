from pathlib import Path
from typing import List, Optional
import json

from langchain_core.tools import tool

_workspace_root: Optional[Path] = None

def set_workspace(path: str):
    global _workspace_root
    _workspace_root = Path(path).resolve()
    if not _workspace_root.exists():
        _workspace_root.mkdir(parents=True, exist_ok=True)

def _resolve(path: str) -> Path:
    if _workspace_root is None:
        raise RuntimeError("Workspace not set")
    full = (_workspace_root / path).resolve()
    if not str(full).startswith(str(_workspace_root)):
        raise PermissionError(f"Access denied: {path} is outside workspace")
    return full


@tool
def read_file(path: str) -> str:
    """Read a file from the workspace. path is relative to workspace root."""
    return _resolve(path).read_text(encoding="utf-8")


@tool
def write_file(path: str, content: str):
    """Write content to a file in the workspace. Creates parent directories if needed."""
    full = _resolve(path)
    full.parent.mkdir(parents=True, exist_ok=True)
    full.write_text(content, encoding="utf-8")


@tool
def edit_file(path: str, old: str, new: str):
    """Replace 'old' text with 'new' text in a file in the workspace."""
    full = _resolve(path)
    content = full.read_text(encoding="utf-8")
    if old not in content:
        raise ValueError(f"Pattern not found in {path}")
    content = content.replace(old, new)
    full.write_text(content, encoding="utf-8")


@tool
def list_files(pattern: str = "*") -> str:
    """List files in the workspace matching a glob pattern. Returns JSON array."""
    if _workspace_root is None:
        return "[]"
    files = [str(p.relative_to(_workspace_root)) for p in _workspace_root.rglob(pattern) if p.is_file()]
    return json.dumps(files, ensure_ascii=False)


@tool
def grep(pattern: str, include: str = "*.py") -> str:
    """Search for a pattern in workspace files matching include glob. Returns JSON array."""
    if _workspace_root is None:
        return "[]"
    results = []
    for p in _workspace_root.rglob(include):
        if not p.is_file():
            continue
        for i, line in enumerate(p.read_text(encoding="utf-8").splitlines(), 1):
            if pattern in line:
                results.append({"file": str(p.relative_to(_workspace_root)), "line": i, "content": line.strip()})
    return json.dumps(results, ensure_ascii=False)


WORKSPACE_TOOLS = [read_file, write_file, edit_file, list_files, grep]
