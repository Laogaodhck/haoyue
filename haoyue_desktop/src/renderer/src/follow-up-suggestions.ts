/**
 * 豆包式「回答后的追问建议」：按回答形态生成 2–3 个可直接点击的追问。
 * 纯函数、确定性规则，不发起额外模型请求；点击后由 App 填入输入框，用户可继续编辑再发送。
 */
export interface FollowUpSuggestion {
  id: string
  /** 追问 chip 上的短标签。 */
  label: string
  /** 点击后填入输入框的完整提示词。 */
  prompt: string
}

/** 长回答阈值：超过 600 字时优先给出「压缩要点」入口。 */
export const FOLLOW_UP_LONG_ANSWER_CHARS = 600

const CODE_BLOCK_PATTERN = /```/
const NUMBERED_STEP_PATTERN = /(^|\n)\s*(?:1[.、)]|第[一1]步|步骤\s*1)/

export function buildFollowUpSuggestions(rawContent: string): FollowUpSuggestion[] {
  const content = (rawContent ?? '').trim()
  if (!content) return []
  const suggestions: FollowUpSuggestion[] = []
  const push = (id: string, label: string, prompt: string): void => {
    if (suggestions.length >= 3 || suggestions.some((item) => item.id === id)) return
    suggestions.push({ id, label, prompt })
  }

  if (CODE_BLOCK_PATTERN.test(content)) {
    push('explain-code', '解释这段代码', '请逐段解释上面回答中的代码，说明每一步的作用、关键 API 和注意点。')
    push(
      'review-code',
      '检查潜在问题',
      '请检查上面回答中的代码是否存在边界条件、错误处理、性能或安全风险，并给出具体修改建议。'
    )
    push('run-example', '给个可运行示例', '请基于上面回答中的代码，给一个最小可运行示例并说明如何运行。')
  } else if (NUMBERED_STEP_PATTERN.test(content)) {
    push('expand-step', '展开第 1 步', '请把上面回答中的第 1 步展开讲清楚，给出具体操作、命令和注意事项。')
    push('example', '给个实际例子', '请结合上面的步骤给一个具体的实际例子，说明每一步会发生什么。')
    push('risks', '有哪些风险', '请补充执行上面方案时容易踩的坑和风险，以及规避方法。')
  } else if (content.length >= FOLLOW_UP_LONG_ANSWER_CHARS) {
    push('condense', '压缩成 3 条要点', '请把上面的回答压缩成 3 条最关键的要点，每条一句话。')
    push('detail', '再详细一点', '请在上面的回答基础上再详细一点，补充原理、边界情况和实践建议。')
    push('example', '给个例子', '请为上面的回答给一个具体例子，帮助我理解。')
  } else {
    push('detail', '再详细一点', '请在上面的回答基础上再详细一点，补充关键细节和实践建议。')
    push('example', '给个例子', '请为上面的回答给一个具体例子。')
    push('next', '下一步怎么做', '基于上面的回答，我接下来应该怎么做？请给出可执行的步骤。')
  }

  return suggestions
}
