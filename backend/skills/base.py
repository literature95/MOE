from pydantic import BaseModel
from typing import Optional

class Skill(BaseModel):
    name: str
    description: str = ""
    instructions: str = ""
    tools: list[str] = []
    triggers: list[str] = []
    model: str = ""
