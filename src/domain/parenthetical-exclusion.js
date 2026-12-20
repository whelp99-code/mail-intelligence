const MARK = /(?<![\p{L}\p{N}])(?:혼동되지\s*않|관계\s*없|해당\s*없|아니라|아니며|아님|무관|별도|제외)/u;
const PARTICLES = ['건과는', '건과', '건은', '와는', '과는', '은', '는', '이', '가', '을', '를', '의', '와', '과', '및'];

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compiledIdentities(identities) {
  const compiled = [];
  for (const identity of identities || []) {
    const seen = new Set();
    for (const raw of identity.names || []) {
      const parts = String(raw || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
      const packed = parts.join('');
      if (packed.length < 2 || seen.has(packed)) continue;
      seen.add(packed);
      compiled.push({
        id: identity.id,
        packed,
        pattern: new RegExp(`(?<![\\p{L}\\p{N}])${parts.map(escapeRegExp).join('[^\\p{L}\\p{N}]*')}(?![\\p{L}\\p{N}])`, 'giu'),
      });
    }
  }
  compiled.sort((left, right) => right.packed.length - left.packed.length);
  return compiled;
}

function findNameSpans(text, compiled) {
  const spans = [];
  for (const item of compiled) {
    item.pattern.lastIndex = 0;
    for (const match of String(text || '').matchAll(item.pattern)) {
      const span = { start: match.index, end: match.index + match[0].length, id: item.id, packed: item.packed };
      let before = span.start;
      while (before > 0 && /\s/u.test(text[before - 1])) before -= 1;
      if (before > 0 && /[\p{L}\p{N}]/u.test(text[before - 1])) continue;
      if (spans.some((kept) => span.start < kept.end && kept.start < span.end)) continue;
      spans.push(span);
    }
  }
  return spans;
}

function stripParticle(value) {
  const trimmed = String(value || '').replace(/\s+$/u, '');
  const particle = PARTICLES.find((item) => trimmed.endsWith(item));
  return particle ? trimmed.slice(0, -particle.length).replace(/\s+$/u, '') : trimmed;
}

function identityEndingAt(text, compiled) {
  const stripped = stripParticle(text);
  const removed = text.length - stripped.length;
  const spans = findNameSpans(stripped, compiled).filter((span) => span.end === stripped.length);
  if (spans.length !== 1) return null;
  return { ...spans[0], end: spans[0].end + removed };
}

function blankRanges(source, ranges) {
  if (!ranges.length) return source;
  const sorted = [...ranges].sort((left, right) => left.start - right.start);
  let out = '';
  let cursor = 0;
  for (const range of sorted) {
    const start = Math.max(range.start, cursor);
    const end = Math.min(range.end, source.length);
    if (end <= start) continue;
    out += source.slice(cursor, start);
    out += ' '.repeat(end - start);
    cursor = end;
  }
  return out + source.slice(cursor);
}

export function hideExcludedMentions(text, identities) {
  const source = String(text || '');
  const compiled = compiledIdentities(identities);
  if (!compiled.length || !source) return source;
  const ranges = [];
  for (const match of source.matchAll(/\(([^)\r\n]*)\)/gu)) {
    const inner = match[1];
    const mark = inner.match(MARK);
    if (!mark) continue;
    const parenStart = match.index;
    let beforeEnd = parenStart;
    while (beforeEnd > 0 && /\s/u.test(source[beforeEnd - 1])) beforeEnd -= 1;
    const before = identityEndingAt(source.slice(Math.max(0, beforeEnd - 64), beforeEnd), compiled);
    const head = inner.slice(0, mark.index);
    const excluded = identityEndingAt(head, compiled);
    // A list or any other leading words stay with the caller's own matcher, which already fails closed on them.
    if (!before || !excluded || before.id === excluded.id || head.slice(0, excluded.start).trim()) continue;
    const headOffset = parenStart + 1;
    ranges.push({ start: headOffset + excluded.start, end: headOffset + excluded.end - (head.length - stripParticle(head).length) });
    ranges.push({ start: headOffset + mark.index, end: headOffset + mark.index + mark[0].length });
  }
  return blankRanges(source, ranges);
}
