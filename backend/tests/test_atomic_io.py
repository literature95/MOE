"""_io 原子写 + memory/config 复用验证。

可两种方式运行：
  - pytest:  python -m pytest backend/tests/test_atomic_io.py
  - 直接跑:  python backend/tests/test_atomic_io.py

注意：不实际写 ~/.moe-agent/config.json（避免污染真实配置），
只测 _io（临时目录隔离）、memory（独立 sid 测完清理）、merge_config（纯函数）。
"""

import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from store._io import read_json, write_json
from store.memory import save_messages, load_messages, _session_path, _SESSIONS_DIR
from store.config import merge_config


def test_write_json_atomic_and_readable():
    tmpf = Path(tempfile.mkdtemp()) / "x.json"
    write_json(tmpf, {"k": 1})
    assert read_json(tmpf, None) == {"k": 1}
    os.unlink(tmpf)


def test_write_json_no_tmp_residue():
    """原子写后同目录不应残留 .tmp 文件。"""
    tmpf = Path(tempfile.mkdtemp()) / "x.json"
    write_json(tmpf, {"k": 1})
    residue = [p.name for p in tmpf.parent.iterdir() if p.suffix == ".tmp"]
    assert residue == [], f"残留临时文件: {residue}"
    os.unlink(tmpf)


def test_read_json_missing_returns_default():
    tmpf = Path(tempfile.mkdtemp()) / "nope.json"
    assert read_json(tmpf, {"default": True}) == {"default": True}


def test_read_json_corrupt_returns_default():
    tmpf = Path(tempfile.mkdtemp()) / "bad.json"
    tmpf.write_text("{not json", encoding="utf-8")
    assert read_json(tmpf, []) == []
    os.unlink(tmpf)


def test_save_load_messages_roundtrip():
    sid = "test-atomic-roundtrip"
    payload = [
        {"role": "user", "content": "hi"},
        {"role": "assistant", "content": "hello"},
    ]
    save_messages(sid, payload)
    assert load_messages(sid) == payload
    os.unlink(_session_path(sid))


def test_save_messages_no_tmp_residue():
    sid = "test-atomic-no-residue"
    save_messages(sid, [{"role": "user", "content": "x"}])
    residue = [p.name for p in _SESSIONS_DIR.iterdir() if p.suffix == ".tmp"]
    assert residue == [], f"残留临时文件: {residue}"
    os.unlink(_session_path(sid))


def test_merge_config_still_works():
    """回归保护：merge_config 纯函数行为不变。"""
    assert merge_config({"model": "a"}, {"model": "b"})["model"] == "b"
    assert merge_config(
        {"models": [{"id": "x", "model": "a"}]},
        {"models": [{"id": "x", "model": "b"}]},
    )["models"][0]["model"] == "b"


if __name__ == "__main__":
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_") and callable(v)]
    for t in tests:
        t()
        print(f"PASS {t.__name__}")
    print(f"ALL {len(tests)} PASS")
