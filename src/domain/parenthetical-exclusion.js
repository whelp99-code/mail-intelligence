const MARK = /(?<![\p{L}\p{N}])(?:혼동되지\s*않|관계\s*없|해당\s*없|아니라|아니며|아님|무관|별도|제외)/gu;
const BACK_REF = /^(?:건과는|건과|건은|건|와는|과는|와|과|은|는|이|가|을|를|의|및|\s)*$/u;
const POINTS_BACK = /건|와는|과는|와|과/u;
const TOPIC_NOUN = /^(?:첨부|참고|문서|파일|메일|자료|계약서)/u;
const POLITE = /^(?:합니다|입니다|함|임|요)?[.。]*$/u;

function pack(value) {
  return String(value || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compiledNames(knownNames) {
  const seen = new Set();
  const compiled = [];
  for (const raw of knownNames || []) {
    const parts = String(raw || '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
    const packed = parts.join('');
    if (packed.length < 2 || seen.has(packed)) continue;
    seen.add(packed);
    compiled.push({
      packed,
      pattern: new RegExp(`(?<![\\p{L}\\p{N}])${parts.map(escapeRegExp).join('[^\\p{L}\\p{N}]*')}(?![\\p{L}\\p{N}])`, 'giu'),
    });
  }
  compiled.sort((left, right) => right.packed.length - left.packed.length);
  return compiled;
}

function findNameSpans(text, compiled) {
  const spans = [];
  for (const item of compiled) {
    item.pattern.lastIndex = 0;
    for (const match of String(text || '').matchAll(item.pattern)) {
      const span = { start: match.index, end: match.index + match[0].length, packed: item.packed };
      let before = span.start;
      while (before > 0 && /\s/u.test(text[before - 1])) before -= 1;
      if (before > 0 && /[\p{L}\p{N}]/u.test(text[before - 1])) continue;
      if (spans.some((kept) => span.start < kept.end && kept.start < span.end)) continue;
      spans.push(span);
    }
  }
  return spans;
}

function firstMark(inner) {
  MARK.lastIndex = 0;
  const match = MARK.exec(inner);
  if (!match) return null;
  return { index: match.index, end: match.index + match[0].length };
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

function precedingSpan(source, parenStart, compiled) {
  let end = parenStart;
  while (end > 0 && /\s/u.test(source[end - 1])) end -= 1;
  const windowStart = Math.max(0, end - 48);
  const window = source.slice(windowStart, end);
  const spans = findNameSpans(window, compiled).filter((span) => {
    const after = window.slice(span.end);
    return /^(?:\s*(?:건과는|건과|건은|와는|과는|은|는|이|가|을|를|의|및))*$/u.test(after);
  });
  if (spans.length !== 1) return null;
  return { start: windowStart + spans[0].start, end: windowStart + spans[0].end, packed: spans[0].packed };
}

function anaphoric(inner, mark) {
  const before = inner.slice(0, mark.index).trim();
  const after = inner.slice(mark.end).trim();
  if (!BACK_REF.test(before)) return false;
  if (POINTS_BACK.test(before)) return true;
  return !before && !TOPIC_NOUN.test(after) && POLITE.test(after);
}

export function hideExcludedMentions(text, knownNames) {
  const source = String(text || '');
  const compiled = compiledNames(knownNames);
  if (!compiled.length || !source) return source;
  const ranges = [];
  for (const match of source.matchAll(/\(([^)\r\n]*)\)/gu)) {
    const inner = match[1];
    const mark = firstMark(inner);
    if (!mark) continue;
    const parenStart = match.index;
    const head = inner.slice(0, mark.index);
    const excluded = findNameSpans(head, compiled).filter((span) => BACK_REF.test(head.slice(span.end)));
    for (const span of excluded) {
      ranges.push({ start: parenStart + 1 + span.start, end: parenStart + 1 + span.end });
    }
    const before = precedingSpan(source, parenStart, compiled);
    const sameName = before && excluded.some((span) => span.packed === before.packed);
    if (before && (sameName || (excluded.length === 0 && anaphoric(inner, mark)))) {
      ranges.push(before);
    }
    ranges.push({ start: parenStart + 1 + mark.index, end: parenStart + 1 + mark.end });
  }
  return blankRanges(source, ranges);
}
