import json
import os
import tempfile
from pathlib import Path


def read_json(path: Path, default):
    """读取 JSON 文件；不存在或解析失败时返回 default，绝不抛异常。"""
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return default


def write_json(path: Path, data):
    """原子写入：先写临时文件再 os.replace，避免写一半导致文件损坏。

    临时文件与目标文件放在同一目录，保证 os.replace 在同一分区内（POSIX/Windows
    均保证同分区 rename 是原子操作）。写失败时清理临时文件并向上抛异常。
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_fd, tmp_path = tempfile.mkstemp(
        dir=str(path.parent), suffix=".tmp", prefix=path.name + "."
    )
    try:
        with os.fdopen(tmp_fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.replace(tmp_path, path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise
