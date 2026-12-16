function terms(value) {
  return new Set(String(value || '').toLowerCase().match(/[a-z0-9]{2,}/g) || []);
}

export function chunkText(text, { chunkChars = 1800, overlapChars = 200 } = {}) {
  const value = String(text || '').trim();
  if (!value) return [];
  const chunks = [];
  for (let start = 0; start < value.length; start += Math.max(1, chunkChars - overlapChars)) {
    const rawEnd = Math.min(value.length, start + chunkChars);
    let end = rawEnd;
    if (rawEnd < value.length) {
      const boundary = value.lastIndexOf('\n', rawEnd);
      if (boundary > start + Math.floor(chunkChars / 2)) end = boundary;
    }
    chunks.push(value.slice(start, end).trim());
    if (end >= value.length) break;
    start = end - Math.max(1, chunkChars - overlapChars);
  }
  return chunks.filter(Boolean);
}

export function rankChunks(chunks, query, { limit = 4 } = {}) {
  const wanted = terms(query);
  return chunks
    .map((text, index) => {
      const present = terms(text);
      let score = 0;
      for (const term of wanted) if (present.has(term)) score++;
      return { index, text, score };
    })
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, Math.max(1, limit));
}
