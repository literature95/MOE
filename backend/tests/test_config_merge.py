"""merge_config 字段级合并的单元测试。

可两种方式运行：
  - pytest:  `python -m pytest backend/tests/test_config_merge.py`
  - 直接跑:  `python backend/tests/test_config_merge.py`
"""

import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from store.config import merge_config


def test_scalar_overwrite():
    r = merge_config({"model": "a", "provider": "x"}, {"model": "b"})
    assert r["model"] == "b"
    assert r["provider"] == "x"  # 未传字段保留


def test_models_upsert_update_existing():
    r = merge_config(
        {"models": [{"id": "x", "model": "a", "apiKey": "old"}]},
        {"models": [{"id": "x", "model": "b"}]},
    )
    assert r["models"][0]["model"] == "b"
    assert r["models"][0]["apiKey"] == "old"  # 未提及的字段保留


def test_models_upsert_append_new():
    r = merge_config(
        {"models": [{"id": "x", "model": "a"}]},
        {"models": [{"id": "z", "model": "new"}]},
    )
    ids = [m["id"] for m in r["models"]]
    assert ids == ["x", "z"]  # 新 id 追加到末尾


def test_models_upsert_keeps_unmentioned():
    r = merge_config(
        {"models": [{"id": "x", "model": "a"}, {"id": "y", "model": "old"}]},
        {"models": [{"id": "x", "model": "b"}]},
    )
    ids = [m["id"] for m in r["models"]]
    assert ids == ["x", "y"]  # patch 未提及的 id 保留


def test_array_replace():
    # activeSkills / workspaceFiles 整表替换
    r = merge_config({"activeSkills": ["a", "b"]}, {"activeSkills": ["c"]})
    assert r["activeSkills"] == ["c"]


def test_patch_none_skip():
    r = merge_config({"model": "a"}, {"model": None, "provider": "x"})
    assert r["model"] == "a"  # None 不覆盖
    assert r["provider"] == "x"


def test_empty_stored():
    r = merge_config({}, {"model": "a"})
    assert r["model"] == "a"


def test_dict_recursive_merge():
    r = merge_config({"a": {"x": 1, "y": 2}}, {"a": {"y": 9}})
    assert r["a"] == {"x": 1, "y": 9}


if __name__ == "__main__":
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_") and callable(v)]
    for t in tests:
        t()
        print(f"PASS {t.__name__}")
    print(f"ALL {len(tests)} PASS")
