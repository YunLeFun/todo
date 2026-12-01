const LEADING_EMOJI_RE = /^(\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier}|\u200D\p{Extended_Pictographic})*|\p{Regional_Indicator}{2})\s*/u

export interface ParsedListTitle {
  emoji: string | null
  label: string
}

/**
 * Extract a leading Unicode emoji (including variation selectors, skin-tone modifiers,
 * ZWJ sequences, and regional indicator flags) from a list title without swallowing digits.
 * Falls back to the original trimmed title if stripping the emoji leaves no text.
 */
export function parseListTitle(title: string): ParsedListTitle {
  const trimmed = title.trim()
  if (!trimmed)
    return { emoji: null, label: '' }

  const match = LEADING_EMOJI_RE.exec(trimmed)
  if (!match)
    return { emoji: null, label: trimmed }

  const emoji = match[1]
  const label = trimmed.slice(match[0].length).trim()
  if (!label)
    return { emoji: null, label: trimmed }

  return { emoji, label }
}
