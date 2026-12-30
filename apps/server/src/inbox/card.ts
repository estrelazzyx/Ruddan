/**
 * 提问卡（FR-INB-11）：智能体向人提问时，问题一行、不超过 140 个字符，带选项与推荐项。
 * 选项原样透传，不改写；推荐项只认提供方明确标出的那一个，它没标就不显示，不替它编。
 */

/** 问题一行的长度上限（按字符数算，不是字节）。 */
export const QUESTION_MAX_LENGTH = 140;

const LIMITS = { text: 64 * 1024, options: 12, optionId: 256, label: 1024 } as const;

export interface QuestionOption {
  id: string;
  label: string;
}

export interface QuestionCard {
  /** 一行、不超过 140 个字符的问法。 */
  headline: string;
  /** 提供方的原话，线程里显示。 */
  fullText: string;
  /** 提供方给出的选项，原样。给不出可用的选项时为 null，只能用文字回答。 */
  options: QuestionOption[] | null;
  /** 提供方明确标出的推荐项；它没标就是 null。 */
  recommendedOptionId: string | null;
  /** 总是可以用文字回答。 */
  canReplyWithText: true;
  /** 原话太长，一行里放不下，headline 被截短过。 */
  truncated: boolean;
}

const graphemes = (text: string): string[] => Array.from(new Intl.Segmenter('zh', { granularity: 'grapheme' }).segment(text), (part) => part.segment);

const clean = (value: unknown, max: number): string | null =>
  typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0') ? value : null;

/** 把一段话压成一行；太长时截短并加省略号，总长不超过 140 个字符。 */
export function headlineOf(text: string): { headline: string; truncated: boolean } {
  const line = text.replace(/\s+/g, ' ').trim();
  const parts = graphemes(line);
  if (parts.length <= QUESTION_MAX_LENGTH) return { headline: line, truncated: false };
  return { headline: `${parts.slice(0, QUESTION_MAX_LENGTH - 1).join('')}…`, truncated: true };
}

/** 选项逐个校验后原样返回。任何一个不合法、或 ID 重复，就整组不要：宁可只用文字回答，也不给出有歧义的选项。 */
function questionOptions(value: unknown): QuestionOption[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > LIMITS.options) return null;
  const options: QuestionOption[] = [];
  for (const item of value) {
    const id = clean((item as QuestionOption | null | undefined)?.id, LIMITS.optionId);
    const label = clean((item as QuestionOption | null | undefined)?.label, LIMITS.label);
    if (id === null || label === null) return null;
    options.push({ id, label });
  }
  return new Set(options.map((option) => option.id)).size === options.length ? options : null;
}

/**
 * 由提供方的原话构造提问卡。输入一律当作不可信：文本太长、选项不合法都如实降级，不抛错。
 * 原话不是字符串或没有内容时返回 null，调用方不要生成待办。
 */
export function buildQuestionCard(input: {
  text: unknown;
  options?: unknown;
  /** 提供方明确标出的推荐项的 ID。 */
  recommendedOptionId?: unknown;
}): QuestionCard | null {
  const text = clean(input.text, LIMITS.text);
  if (text === null || text.trim() === '') return null;
  const options = questionOptions(input.options);
  const recommended = clean(input.recommendedOptionId, LIMITS.optionId);
  const { headline, truncated } = headlineOf(text);
  return {
    headline,
    fullText: text,
    options,
    recommendedOptionId: recommended !== null && options?.some((option) => option.id === recommended) === true ? recommended : null,
    canReplyWithText: true,
    truncated,
  };
}
