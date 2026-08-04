// token 估算：供循环顶部压缩检查使用（见 TURN-BASED-LOOP.md §6.3）
// 基线：字符数/4；若上次 API 返回 usage.input，用 usage + 尾部新增字符估算校准

const CHARS_PER_TOKEN = 4

function charCount(messages: Array<{ content?: string }>): number {
  return messages.reduce((sum, m) => sum + (m.content ? m.content.length : 0), 0)
}

export interface UsageEstimate {
  input: number
  inputLength: number
}

export function estimateTokens(
  messages: Array<{ content?: string }>,
  lastUsage?: UsageEstimate
): number {
  if (lastUsage && lastUsage.input >= 0) {
    const extraChars = Math.max(0, charCount(messages) - lastUsage.inputLength)
    return lastUsage.input + Math.ceil(extraChars / CHARS_PER_TOKEN)
  }
  return Math.ceil(charCount(messages) / CHARS_PER_TOKEN)
}
