from langchain_openai import ChatOpenAI
from langchain_anthropic import ChatAnthropic
from .providers import get_provider_info

def get_llm(config: dict):
    provider = config.get("provider", "openai")
    info = get_provider_info(provider) or {}
    base_url = config.get("base_url") or info.get("base_url", "")
    api_key = config.get("api_key", "")
    model = config.get("model") or info.get("default_model", "gpt-4o")
    temperature = config.get("temperature", 0.7)
    api_format = info.get("api_format", "openai_chat")

    if api_format == "anthropic":
        return ChatAnthropic(
            model=model,
            api_key=api_key,
            temperature=temperature,
            streaming=True,
            timeout=60,
        )

    kwargs = {
        "model": model,
        "api_key": api_key,
        "temperature": temperature,
        "streaming": True,
        "timeout": 60,
    }
    if base_url:
        kwargs["base_url"] = base_url
    return ChatOpenAI(**kwargs)
