// ai_generated_code: Pure chunking helper so unit tests can run without loading Prisma or env
export function chunkText(text: string, targetTokens = 650, overlapTokens = 80): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [text];
  const chunks: string[] = [];
  let start = 0;
  while (start < words.length) {
    const end = Math.min(words.length, start + targetTokens);
    chunks.push(words.slice(start, end).join(' '));
    if (end >= words.length) break;
    start = Math.max(end - overlapTokens, start + 1);
  }
  return chunks;
}
