/**
 * Splits a policy document's text into one passage per numbered rule, so
 * every passage can cite the exact line it came from. A line that isn't
 * "<number>. <text>" is skipped rather than guessed at — a malformed
 * document should fail loudly in review, not silently lose a rule.
 */
export function parsePolicyDocument(text) {
  const passages = [];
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
