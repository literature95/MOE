from pathlib import Path

from store._io import read_json, write_json

_DATA_DIR = Path.home() / ".moe-agent"
_CONFIG_PATH = _DATA_DIR / "config.json"
_ROLES_PATH = _DATA_DIR / "roles.json"


def load_config() -> dict:
    return read_json(_CONFIG_PATH, {})


def save_config(data: dict):
    write_json(_CONFIG_PATH, data)


def load_roles() -> list:
    return read_json(_ROLES_PATH, [])


def save_roles(data: list):
    write_json(_ROLES_PATH, data)


# 需要按 id upsert 的数组字段（元素是 dict 且含 id）
_UPSERT_ARRAY_FIELDS = {"models"}


def _upsert_by_id(stored_list: list, patch_list: list) -> list:
    """按 id 合并：命中同 id 则合并更新，否则追加；stored 中 patch 未提及的 id 保留。"""
    result: list = []
    patch_by_id = {
        item["id"]: item for item in patch_list if isinstance(item, dict) and "id" in item
    }
    used_ids: set = set()
    for item in stored_list:
        if isinstance(item, dict) and "id" in item and item["id"] in patch_by_id:
            result.append({**item, **patch_by_id[item["id"]]})
            used_ids.add(item["id"])
        else:
            result.append(item)
    for item in patch_list:
        if isinstance(item, dict) and "id" in item and item["id"] not in used_ids:
            result.append(item)
            used_ids.add(item["id"])
    return result


def _merge_value(stored, patch):
    """单字段合并：dict 递归合并，其他类型（标量/数组）直接用 patch 覆盖。"""
    if isinstance(stored, dict) and isinstance(patch, dict):
        merged = dict(stored)
        for k, v in patch.items():
            merged[k] = _merge_value(merged.get(k), v) if k in merged else v
        return merged
    return patch


def merge_config(stored: dict, patch: dict) -> dict:
    """字段级合并 config：标量覆盖；models 按 id upsert；其余数组整表替换。

    用于 PATCH /api/config，避免整体 PUT 并发写入互相覆盖丢字段。
    """
    if not stored:
        return dict(patch) if patch else {}
    merged = dict(stored)
    for key, patch_val in patch.items():
        if patch_val is None:
            continue
        if (
            key in _UPSERT_ARRAY_FIELDS
            and isinstance(patch_val, list)
            and isinstance(merged.get(key), list)
        ):
            merged[key] = _upsert_by_id(merged[key], patch_val)
        else:
            merged[key] = _merge_value(merged.get(key), patch_val)
    return merged
