from pathlib import Path
from typing import List
from .base import Skill
import re
import yaml


TOOL_ALIASES = {
    "read": "read_file",
    "write": "write_file",
    "create": "write_file",
    "edit": "edit_file",
    "grep": "grep",
    "search": "grep",
    "list": "list_files",
    "glob": "list_files",
    "listfiles": "list_files",
    "bash": "bash",
    "webshell": "bash",
    "shell": "bash",
    "websearch": "web_search",
    "webfetch": "web_fetch",
    "web_fetch": "web_fetch",
    "web_search": "web_search",
}


def _normalize_tool(name: str) -> str:
    key = name.lower().replace("-", "").replace("_", "").replace(" ", "")
    return TOOL_ALIASES.get(key, name.lower())


def _parse_frontmatter(content: str) -> tuple[dict, str]:
    match = re.match(r"^---\s*\n(.*?)\n---\s*\n", content, re.DOTALL)
    if not match:
        return {}, content
    try:
        meta = yaml.safe_load(match.group(1))
        if not isinstance(meta, dict):
            meta = {}
    except Exception:
        meta = {}
    body = content[match.end():]
    return meta, body


def load_skills_from_dir(skills_dir: str) -> List[Skill]:
    skills = []
    base = Path(skills_dir)
    if not base.exists():
        return skills
    for entry in base.iterdir():
        if not entry.is_dir():
            continue
        skill_file = entry / "SKILL.md"
        if not skill_file.exists():
            continue
        content = skill_file.read_text(encoding="utf-8")
        meta, body = _parse_frontmatter(content)

        name = meta.get("name", entry.name)
        desc = meta.get("description", "")

        triggers = meta.get("triggers", [])
        if not triggers:
            meta_trigger = meta.get("metadata", {}).get("trigger", "")
            if meta_trigger:
                triggers = [t.strip() for t in meta_trigger.split("、") if t.strip()]
        if not triggers:
            tags = meta.get("tags", [])
            if isinstance(tags, str):
                tags = [t.strip() for t in tags.split(",")]
            if isinstance(tags, list):
                triggers = [str(t).strip() for t in tags if t]
        if isinstance(triggers, str):
            triggers = [t.strip() for t in triggers.split(",")]
        if isinstance(triggers, list):
            triggers = [str(t).strip() for t in triggers if t]
        else:
            triggers = []

        tools = meta.get("allowed-tools", meta.get("tools", []))
        if isinstance(tools, str):
            tools = [t.strip() for t in tools.split(",")]
        if isinstance(tools, list):
            tools = [_normalize_tool(str(t).strip()) for t in tools if t]
        else:
            tools = []

        if not desc:
            desc_match = re.search(r"## description\n(.+?)(?=\n##|$)", body, re.DOTALL)
            desc = desc_match.group(1).strip() if desc_match else ""

        instr_match = re.search(r"## inject\n(.+?)(?=\n##|$)", body, re.DOTALL)
        instr = instr_match.group(1).strip() if instr_match else body.strip()

        if not tools:
            tools_match = re.search(r"## tools\n(.+?)(?=\n##|$)", body, re.DOTALL)
            if tools_match:
                tools = [_normalize_tool(t.strip()) for t in tools_match.group(1).split(",") if t.strip()]

        if not triggers:
            triggers_match = re.search(r"## triggers\n(.+?)(?=\n##|$)", body, re.DOTALL)
            triggers = [t.strip() for t in triggers_match.group(1).split(",") if t.strip()] if triggers_match else []

        model = meta.get("model", "")
        if not model:
            model_match = re.search(r"## model\n(.+?)(?=\n##|$)", body, re.DOTALL)
            model = model_match.group(1).strip() if model_match else ""

        skills.append(Skill(name=name, description=desc, instructions=instr, tools=tools, triggers=triggers, model=model))
    return skills


def match_triggers(message: str, skills: List[Skill]) -> List[str]:
    msg = message.lower()
    matched = []
    for s in skills:
        for t in s.triggers:
            if t.lower() in msg:
                matched.append(s.name)
                break
    return matched


def build_system_prompt(custom_prompt: str, active_skills: List[Skill]) -> str:
    parts = [custom_prompt or "你是一个智能编程助手。"]
    if active_skills:
        parts.append("\n\n## 已激活能力")
        for s in active_skills:
            parts.append(f"\n### {s.name}\n{s.description}\n{s.instructions}")
    parts.append("""
当你认为有多个可行方案时，在回复末尾输出JSON：
```choices
[{"id":"1","icon":"🔐","title":"方案名","desc":"一句话说明","time":"预估时间"}]
```
""")
    return "\n".join(parts)
