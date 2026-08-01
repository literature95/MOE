import json, time, math
from pathlib import Path

_MAX_BYTES = 1_048_576

_SESSIONS_DIR = Path.home() / ".moe-agent" / "sessions"


def _session_path(session_id):
    _SESSIONS_DIR.mkdir(parents=True, exist_ok=True)
    return _SESSIONS_DIR / f"{session_id}.json"


def _turn_count(messages):
    return sum(1 for m in messages if m.get("role") == "user")


def save_messages(session_id, messages):
    path = _session_path(session_id)
    raw = json.dumps(messages, ensure_ascii=False)
    while len(raw.encode("utf-8")) > _MAX_BYTES and len(messages) > 1:
        messages.pop(0)
        raw = json.dumps(messages, ensure_ascii=False)
    path.write_text(raw, encoding="utf-8")


def load_messages(session_id):
    path = _session_path(session_id)
    if not path.exists():
        return []
    return json.loads(path.read_text(encoding="utf-8"))


def list_sessions():
    if not _SESSIONS_DIR.exists():
        return []
    sessions = []
    for p in sorted(_SESSIONS_DIR.iterdir(), key=lambda x: x.stat().st_mtime, reverse=True):
        if p.suffix == ".json":
            try:
                msgs = json.loads(p.read_text(encoding="utf-8")) if p.stat().st_size > 0 else []
                sessions.append({
                    "id": p.stem,
                    "updated_at": time.strftime("%Y-%m-%d %H:%M", time.localtime(p.stat().st_mtime)),
                    "size": p.stat().st_size,
                    "turn_count": _turn_count(msgs if isinstance(msgs, list) else []),
                })
            except:
                pass
    return sessions[:20]


def get_memory_usage(session_id):
    path = _session_path(session_id)
    used = path.stat().st_size if path.exists() else 0
    msgs = load_messages(session_id) if path.exists() else []
    return {
        "used_bytes": used,
        "capacity_bytes": _MAX_BYTES,
        "percent": round(used / _MAX_BYTES * 100, 1),
        "turn_count": _turn_count(msgs),
    }


def get_compress_candidates(session_id, ratio=0.4):
    msgs = load_messages(session_id)
    if not msgs:
        return [], 0
    count = max(1, int(len(msgs) * ratio))
    return msgs[:count], count


def apply_compression(session_id, count, summary_text):
    msgs = load_messages(session_id)
    if count <= 0 or not msgs:
        return
    summary_msg = {"role": "system", "content": f"[对话摘要] {summary_text}"}
    remaining = msgs[count:]
    save_messages(session_id, [summary_msg] + remaining)


def delete_session(session_id):
    path = _session_path(session_id)
    if path.exists():
        path.unlink()


def rename_session(session_id, new_name):
    old_path = _session_path(session_id)
    if not old_path.exists():
        return
    new_path = _SESSIONS_DIR / f"{new_name}.json"
    old_path.rename(new_path)