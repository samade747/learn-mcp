export interface ParsedPassage {
  line: number;
  content: string;
}

/**
 * Splits a policy document's text into one passage per numbered rule, so
 * every passage can cite the exact line it came from. A line that isn't
 * "<number>. <text>" is rejected rather than guessed at — a malformed
 * document should fail loudly in the tool call, not silently lose a rule.
 * Mirrors db/policy-parser.mjs (used by the standalone `npm run embed`
 * script, which runs outside the Worker bundle and so can't import this).
 */
export function parsePolicyDocument(text: string): ParsedPassage[] {
  const passages: ParsedPassage[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\.\s*(.+)$/);
    if (!match) {
      throw new Error(`Line does not match "<number>. <text>": "${line}"`);
    }
    passages.push({ line: Number(match[1]), content: match[2] });
  }
  return passages;
}
