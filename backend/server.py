import sys, os
sys.path.insert(0, os.path.dirname(__file__))

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from sse_starlette.sse import EventSourceResponse
from pydantic import BaseModel
import json, re, time, uuid
from pathlib import Path
from langchain_core.messages import AIMessageChunk, AIMessage

from models.base import get_llm
from models.providers import list_providers
from models.usage import record_usage, get_usage
from skills.manager import load_skills_from_dir, build_system_prompt, match_triggers
from store.memory import save_messages, load_messages, list_sessions, get_memory_usage, get_compress_candidates, apply_compression, delete_session, rename_session
from store.config import load_config, save_config, merge_config, load_roles, save_roles
from tools.workspace import set_workspace, WORKSPACE_TOOLS


def _execute_tool_call(tc: dict):
    """Execute a single tool call. Returns (result_str, ok)."""
    name = tc.get("name", "")
    args = tc.get("args", {}) or {}
    for t in WORKSPACE_TOOLS:
        if t.name == name:
            try:
                result = t.invoke(args)
                return str(result), True
            except Exception as e:
                return f"Error: {e}", False
    return f"Unknown tool: {name}", False

app = FastAPI(title="MOE Agent API")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


class ChatRequest(BaseModel):
    message: str
    session_id: str = ""
    config: dict = {}


class TestRequest(BaseModel):
    provider: str = "openai"
    base_url: str = ""
    api_key: str = ""
    model: str = "gpt-4o"


class CompressRequest(BaseModel):
    session_id: str
    provider: str = ""
    base_url: str = ""
    api_key: str = ""
    model: str = ""
@app.get("/api/health")
async def health():
    return {"status": "ok"}


@app.post("/api/test")
async def test_connection(body: TestRequest):
    try:
        llm = get_llm(body.model_dump())
        t0 = time.time()
        await llm.ainvoke("Respond with OK")
        latency = int((time.time() - t0) * 1000)
        return {"ok": True, "latency_ms": latency, "model": body.model}
    except Exception as e:
        return {"ok": False, "error": str(e)}


@app.get("/api/models/providers")
async def models_providers():
    return {"providers": list_providers()}


@app.get("/api/skills")
async def skills_api():
    root_skills = Path(__file__).resolve().parent.parent / "skills"
    all_skills = load_skills_from_dir(str(root_skills)) if root_skills.exists() else []
    payload = []
    for skill in all_skills:
        payload.append({
            "name": skill.name,
            "description": skill.description,
            "instructions": skill.instructions,
            "tools": skill.tools,
            "triggers": skill.triggers,
            "model": skill.model,
        })
    return {"skills": payload}


@app.get("/api/models/usage")
async def models_usage():
    return get_usage()


@app.get("/api/messages")
async def get_messages(session_id: str = ""):
    if not session_id:
        return {"messages": []}
    msgs = load_messages(session_id)
    return {"messages": msgs}


@app.get("/api/sessions")
async def list_sessions_api():
    return {"sessions": list_sessions()}


@app.get("/api/memory/usage")
async def memory_usage(session_id: str = ""):
    if not session_id:
        return {"used_bytes": 0, "capacity_bytes": 1048576, "percent": 0}
    return get_memory_usage(session_id)


@app.post("/api/memory/compress")
async def compress_memory(body: CompressRequest):
    old_msgs, count = get_compress_candidates(body.session_id)
    if count == 0:
        return {"ok": False, "error": "no messages to compress"}
    config_dict = {
        "provider": body.provider,
        "base_url": body.base_url,
        "api_key": body.api_key,
        "model": body.model,
    }
    try:
        llm = get_llm(config_dict)
        prompt = f"将以下对话压缩为一段摘要（中文），保留关键信息和决策：\n\n"
        for m in old_msgs:
            prompt += f"{m.get('role', 'unknown')}: {m.get('content', '')}\n"
        result = await llm.ainvoke(prompt)
        summary = result.content if hasattr(result, 'content') else str(result)
        apply_compression(body.session_id, count, summary)
        return {"ok": True, "summary": summary}
    except Exception as e:
        return {"ok": False, "error": str(e)}


@app.get("/api/config")
async def get_config():
    """读取持久化配置（模型/角色/技能/会话ID等），origin 无关。"""
    return load_config()


@app.put("/api/config")
async def put_config(body: dict):
    """整体覆盖写入持久化配置。"""
    try:
        save_config(body)
        return {"ok": True}
    except Exception as e:
        return {"ok": False, "error": str(e)}


@app.patch("/api/config")
async def patch_config(body: dict):
    """字段级合并写入配置：标量覆盖、models 按 id upsert、其余数组整表替换。

    用于前端 setConfig 的增量持久化，避免整体 PUT 并发覆盖丢字段。
    """
    try:
        stored = load_config()
        merged = merge_config(stored, body)
        save_config(merged)
        return {"ok": True, "config": merged}
    except Exception as e:
        return {"ok": False, "error": str(e)}


@app.get("/api/roles")
async def get_roles():
    """读取自定义角色列表（内置角色由前端合并）。"""
    return {"roles": load_roles()}


@app.put("/api/roles")
async def put_roles(body: dict):
    """整体覆盖写入自定义角色列表。"""
    roles = body.get("roles", [])
    if not isinstance(roles, list):
        return {"ok": False, "error": "roles must be a list"}
    try:
        save_roles(roles)
        return {"ok": True}
    except Exception as e:
        return {"ok": False, "error": str(e)}

@app.post("/api/chat")
async def chat(req: ChatRequest):
    config = req.config
    custom_prompt = config.get("system_prompt", "")

    active_skill_names = config.get("active_skills", [])
    root_skills = Path(__file__).resolve().parent.parent / "skills"
    all_skills = load_skills_from_dir(str(root_skills)) if root_skills.exists() else []

    auto_activated = match_triggers(req.message, all_skills)
    merged_names = list(dict.fromkeys(active_skill_names + auto_activated))
    active_skills = [s for s in all_skills if s.name in merged_names]

    if auto_activated:
        for s in all_skills:
            if s.name in auto_activated:
                matched_kw = [t for t in s.triggers if t.lower() in req.message.lower()]
                print(f"[skill] activated: {s.name} | trigger: {matched_kw} | inject_len: {len(s.instructions)}")
    elif active_skill_names:
        print(f"[skill] manual activation: {active_skill_names}")
    else:
        print("[skill] no activation")

    for s in active_skills:
        if s.model:
            config["model"] = s.model
            print(f"[skill] model override: {s.model} (from {s.name})")
            break

    system_prompt = build_system_prompt(custom_prompt, active_skills)
    config["active_skill_tools"] = {s.name: s.tools for s in active_skills}

    workspace = config.get("workspace", "")
    if workspace:
        set_workspace(workspace)
        tools_to_show = list(WORKSPACE_TOOLS)
        tool_descriptions = "\n".join(f"- `{t.name}`: {t.description}" for t in tools_to_show)
        system_prompt += (
            f"\n\n当前工作空间：{workspace}\n"
            f"你可以使用以下文件工具操作工作空间内的文件：\n{tool_descriptions}\n"
            f"文件路径使用相对于工作空间根的路径。"
        )

    memory_mode = config.get("memory_mode", "off")
    # 前端发空 sessionId 时用 UUID 兜底（而非数字时间戳），避免落盘成 sessions/<时间戳>.json 孤儿会话
    session_id = req.session_id or str(uuid.uuid4())

    history = []
    if memory_mode != "off":
        history = load_messages(session_id)

    llm = get_llm(config)

    # Bind workspace tools if workspace is set
    if workspace:
        tools = list(WORKSPACE_TOOLS)
        if tools:
            try:
                llm = llm.bind_tools(tools)
            except Exception as e:
                print(f"[chat] bind_tools error: {e}", file=sys.stderr)

    async def resolve_context_refs(text: str, workspace: str) -> str:
        pattern = r"@file:([^\s]+)"
        refs = re.findall(pattern, text)
        for ref in refs:
            full_path = Path(workspace).resolve() / ref
            if str(full_path).startswith(str(Path(workspace).resolve())) and full_path.exists() and full_path.is_file():
                try:
                    content = full_path.read_text(encoding="utf-8")
                    text = text.replace(f"@file:{ref}", f"[{ref}]\n{content}")
                except Exception:
                    text = text.replace(f"@file:{ref}", f"[{ref}] (无法读取)")
            else:
                text = text.replace(f"@file:{ref}", f"[{ref}] (文件不存在)")
        return text

    async def event_gen():
        assistant_reply = ""
        try:
            # 回传实际使用的 sessionId（防御纵深：前端发空时后端兜底生成的 UUID）
            yield {"event": "session", "data": json.dumps({"type": "session", "session_id": session_id})}
            resolved_message = await resolve_context_refs(req.message, workspace) if workspace else req.message
            messages = [{"role": "system", "content": system_prompt}] + history + [{"role": "user", "content": resolved_message}]

            for iteration in range(10):
                full: AIMessageChunk | None = None
                async for chunk in llm.astream(messages):
                    if full is None:
                        full = chunk
                    else:
                        full += chunk
                    if hasattr(chunk, 'content') and chunk.content:
                        if isinstance(chunk.content, str) and chunk.content:
                            assistant_reply += chunk.content
                            yield {"event": "token", "data": json.dumps({"type": "token", "content": chunk.content})}
                        elif isinstance(chunk.content, list):
                            for part in chunk.content:
                                if isinstance(part, dict) and part.get("type") == "text":
                                    text = part.get("text", "")
                                    if text:
                                        assistant_reply += text
                                        yield {"event": "token", "data": json.dumps({"type": "token", "content": text})}

                if full is None:
                    break

                tool_calls = getattr(full, 'tool_calls', None) or []
                if not tool_calls:
                    break

                if tool_calls:
                    full_ai = AIMessage(content=full.content, tool_calls=list(full.tool_calls))
                    messages.append(full_ai)
                else:
                    messages.append(full)
                for tc in tool_calls:
                    tc_name = tc.get("name", "")
                    tc_args = tc.get("args", {}) or {}
                    yield {"event": "tool_start", "data": json.dumps({"type": "tool_start", "name": tc_name, "args": tc_args})}
                    result, ok = _execute_tool_call(tc)
                    preview = result if len(result) <= 800 else result[:800] + "\n...(已截断)"
                    yield {"event": "tool_end", "data": json.dumps({"type": "tool_end", "name": tc_name, "result": preview, "ok": ok})}
                    messages.append({
                        "role": "tool",
                        "content": result,
                        "tool_call_id": tc.get("id", ""),
                    })

            if memory_mode != "off" and assistant_reply:
                all_msgs = history + [{"role": "user", "content": req.message}, {"role": "assistant", "content": assistant_reply}]
                save_messages(session_id, all_msgs)

            if assistant_reply:
                record_usage(
                    model=config.get("model", "unknown"),
                    provider=config.get("provider", "unknown"),
                    tokens=len(assistant_reply) // 2,
                    prompt_tokens=len(req.message) // 2,
                    completion_tokens=len(assistant_reply) // 2,
                )

            if assistant_reply:
                choices = extract_choices(assistant_reply)
                if choices:
                    yield {"event": "choices", "data": json.dumps({"type": "choices", "choices": choices})}

            yield {"event": "done", "data": json.dumps({"type": "done"})}
        except Exception as e:
            print(f"[chat] error: {e}", file=sys.stderr)
            yield {"event": "error", "data": json.dumps({"type": "error", "message": str(e)})}

    return EventSourceResponse(event_gen())


# 默认忽略的目录（可通过 show_all=1 显示）
IGNORE_DIRS = {
    "node_modules", ".git", "__pycache__", ".venv", "venv", "env",
    "dist", "build", ".next", ".nuxt", "target", ".cache", ".idea",
}
MAX_READ_BYTES = 1024 * 1024  # 1MB


def _entry_ignored(name: str, show_all: bool) -> bool:
    if name.startswith('.'):
        return not show_all
    return (not show_all) and name in IGNORE_DIRS


def _dir_has_children(dir_path: Path, show_all: bool) -> bool:
    try:
        for child in dir_path.iterdir():
            if not _entry_ignored(child.name, show_all):
                return True
    except (PermissionError, OSError):
        return False
    return False


def _build_shallow(dir_path: Path, show_all: bool = False):
    """构建单层目录列表（目录在前，按名称排序），权限异常容错。"""
    items = []
    try:
        entries = sorted(dir_path.iterdir(), key=lambda x: (not x.is_dir(), x.name.lower()))
    except (PermissionError, OSError):
        return items
    for entry in entries:
        if _entry_ignored(entry.name, show_all):
            continue
        try:
            if entry.is_dir():
                items.append({"name": entry.name, "type": "dir", "hasChildren": _dir_has_children(entry, show_all)})
            elif entry.is_file():
                try:
                    size = entry.stat().st_size
                except OSError:
                    size = 0
                items.append({"name": entry.name, "type": "file", "size": size})
        except (PermissionError, OSError):
            continue
    return items


@app.get("/api/workspace/tree")
async def workspace_tree(ws_path: str = "", show_all: bool = False):
    if not ws_path:
        return {"tree": []}
    base = Path(ws_path)
    if not base.exists() or not base.is_dir():
        return {"tree": []}
    return {"tree": _build_shallow(base, show_all)}


@app.get("/api/workspace/subtree")
async def workspace_subtree(ws_path: str = "", dir_path: str = "", show_all: bool = False):
    if not ws_path:
        return {"tree": []}
    base = Path(ws_path).resolve()
    target = (base / dir_path).resolve()
    if not str(target).startswith(str(base)):
        return {"tree": []}
    if not target.exists() or not target.is_dir():
        return {"tree": []}
    return {"tree": _build_shallow(target, show_all)}


@app.get("/api/workspace/search")
async def workspace_search(ws_path: str = "", q: str = "", limit: int = 100, show_all: bool = False):
    """服务端文件名搜索：遍历工作区（跳过忽略目录），匹配相对路径或文件名。"""
    if not ws_path or not q.strip():
        return {"results": []}
    base = Path(ws_path).resolve()
    if not base.exists() or not base.is_dir():
        return {"results": []}
    query = q.strip().lower()
    results = []
    limit = max(1, min(limit, 500))
    try:
        for root, dirs, files in os.walk(base):
            if not show_all:
                dirs[:] = [d for d in dirs if not _entry_ignored(d, False)]
            else:
                dirs[:] = [d for d in dirs if not d.startswith('.')]
            for d in dirs:
                rel = str((Path(root) / d).relative_to(base))
                if query in rel.lower() or query in d.lower():
                    results.append({"path": rel.replace(os.sep, "/"), "type": "dir", "name": d})
                    if len(results) >= limit:
                        return {"results": results}
            for f in files:
                if _entry_ignored(f, show_all):
                    continue
                rel = str((Path(root) / f).relative_to(base))
                if query in rel.lower() or query in f.lower():
                    results.append({"path": rel.replace(os.sep, "/"), "type": "file", "name": f})
                    if len(results) >= limit:
                        return {"results": results}
    except (PermissionError, OSError):
        pass
    return {"results": results}


@app.get("/api/workspace/search-content")
async def workspace_search_content(ws_path: str = "", q: str = "", limit: int = 50, show_all: bool = False):
    """按文件内容搜索，返回匹配文件、行号和简短预览。"""
    if not ws_path or not q.strip():
        return {"results": []}
    base = Path(ws_path).resolve()
    if not base.exists() or not base.is_dir():
        return {"results": []}

    query = q.strip().lower()
    results = []
    limit = max(1, min(limit, 100))

    try:
        for path in base.rglob("*"):
            if not path.is_file():
                continue
            if _entry_ignored(path.name, show_all):
                continue
            try:
                rel = str(path.relative_to(base)).replace(os.sep, "/")
            except Exception:
                continue
            try:
                size = path.stat().st_size
            except OSError:
                size = 0
            if size > MAX_READ_BYTES:
                continue
            try:
                raw = path.read_bytes()
            except Exception:
                continue
            if b"\x00" in raw[:8192]:
                continue
            try:
                text = raw.decode("utf-8", errors="replace")
            except Exception:
                continue
            if query not in text.lower():
                continue

            for line_no, line in enumerate(text.splitlines(), 1):
                if query in line.lower():
                    preview = line.strip()
                    if len(preview) > 180:
                        preview = preview[:177] + "..."
                    results.append({
                        "path": rel,
                        "type": "file",
                        "name": path.name,
                        "line": line_no,
                        "content": preview,
                    })
                    break
            if len(results) >= limit:
                break
    except Exception:
        pass

    return {"results": results}


@app.get("/api/workspace/read")
async def workspace_read(ws_path: str = "", file_path: str = ""):
    if not ws_path or not file_path:
        return {"content": "", "error": "missing params"}
    base = Path(ws_path).resolve()
    full = (base / file_path).resolve()
    if not str(full).startswith(str(base)):
        return {"content": "", "error": "access denied"}
    if not full.exists() or not full.is_file():
        return {"content": "", "error": "file not found"}
    try:
        size = full.stat().st_size
        if size > MAX_READ_BYTES:
            return {"content": "", "error": f"文件过大 ({size // 1024}KB)，超过 1MB 限制"}
        raw = full.read_bytes()
        if b"\x00" in raw[:8192]:
            return {"content": "", "error": "二进制文件，无法以文本展示"}
        content = raw.decode("utf-8", errors="replace")
        return {"content": content, "error": ""}
    except Exception as e:
        return {"content": "", "error": str(e)}


@app.post("/api/workspace/write")
async def workspace_write(body: dict):
    ws_path = body.get("ws_path", "")
    file_path = body.get("file_path", "")
    content = body.get("content", "")
    if not ws_path or not file_path:
        return {"ok": False, "error": "missing params"}
    full = Path(ws_path).resolve() / file_path
    if not str(full).startswith(str(Path(ws_path).resolve())):
        return {"ok": False, "error": "access denied"}
    try:
        full.parent.mkdir(parents=True, exist_ok=True)
        full.write_text(content, encoding="utf-8")
        return {"ok": True, "error": ""}
    except Exception as e:
        return {"ok": False, "error": str(e)}


def _clean_html_text(fragment: str) -> str:
    """去标签 + 实体解码 + 压缩空白。"""
    import html as _html
    txt = re.sub(r"<[^>]+>", " ", fragment)
    txt = _html.unescape(txt)
    return re.sub(r"\s+", " ", txt).strip()


def _extract_blocks(raw: str, max_blocks: int = 80):
    """提取语义化内容块（标题/段落/列表项/引用/代码），供前端按组件选择。"""
    blocks = []
    seen = set()
    pattern = re.compile(
        r"<(h[1-6]|p|li|blockquote|pre)\b[^>]*>(.*?)</\1>",
        re.IGNORECASE | re.DOTALL,
    )
    for m in pattern.finditer(raw):
        tag = m.group(1).lower()
        text = _clean_html_text(m.group(2))
        if len(text) < 8:
            continue
        if len(text) > 500:
            text = text[:500] + "..."
        key = text[:80]
        if key in seen:
            continue
        seen.add(key)
        blocks.append({"tag": tag, "text": text})
        if len(blocks) >= max_blocks:
            break
    return blocks


@app.get("/api/web/fetch")
async def web_fetch(url: str = ""):
    if not url:
        return {"title": "", "content": "", "blocks": [], "error": "missing url"}
    if not re.match(r"^https?://", url):
        url = "https://" + url
    try:
        import httpx
        async with httpx.AsyncClient(
            timeout=20, follow_redirects=True,
            headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"},
        ) as client:
            resp = await client.get(url)
            resp.raise_for_status()
            raw = resp.text
            if len(raw) > 2_000_000:
                raw = raw[:2_000_000]

            title = ""
            m = re.search(r"<title[^>]*>(.+?)</title>", raw, re.IGNORECASE | re.DOTALL)
            if m:
                title = _clean_html_text(m.group(1))

            # 先剥离 script/style 等噪声，再提取
            cleaned = re.sub(
                r"<(script|style|noscript|svg|iframe|template)\b[^>]*>.*?</\1>",
                " ", raw, flags=re.IGNORECASE | re.DOTALL,
            )
            blocks = _extract_blocks(cleaned)
            content = _clean_html_text(cleaned)[:20000]
            return {"title": title, "content": content, "blocks": blocks, "error": ""}
    except Exception as e:
        return {"title": "", "content": "", "blocks": [], "error": str(e)}


def extract_choices(text: str):
    match = re.search(r"```choices\n(.+?)\n```", text, re.DOTALL)
    if match:
        try:
            return json.loads(match.group(1))
        except json.JSONDecodeError:
            pass
    return None


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=8720)
