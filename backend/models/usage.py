_usage = {
    "total_requests": 0,
    "total_tokens": 0,
    "total_prompt_tokens": 0,
    "total_completion_tokens": 0,
    "by_model": {},
    "by_provider": {},
}


def record_usage(model: str, provider: str, tokens: int, prompt_tokens: int = 0, completion_tokens: int = 0):
    _usage["total_requests"] += 1
    _usage["total_tokens"] += tokens
    _usage["total_prompt_tokens"] += prompt_tokens
    _usage["total_completion_tokens"] += completion_tokens
    _usage["by_model"][model] = _usage["by_model"].get(model, 0) + tokens
    _usage["by_provider"][provider] = _usage["by_provider"].get(provider, 0) + 1


def get_usage() -> dict:
    return dict(_usage)


def reset_usage():
    _usage["total_requests"] = 0
    _usage["total_tokens"] = 0
    _usage["total_prompt_tokens"] = 0
    _usage["total_completion_tokens"] = 0
    _usage["by_model"].clear()
    _usage["by_provider"].clear()
