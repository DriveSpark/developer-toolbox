const maxText = 100_000;
const maxMatches = 300;
const maxPreview = 300_000;

function replacementSize(text, replacement, matches) {
  const tokens = matches[0]?.groups ? /\$[$&`']|\$\d{1,2}|\$<[^>]*>/g : /\$[$&`']|\$\d{1,2}/g;
  const references = replacement.match(tokens) ?? [];
  let size = text.length;
  for (const match of matches) {
    let substitutionSize = replacement.length;
    for (const reference of references) {
      let length;
      if (reference === '$$') length = 1;
      else if (reference === '$`') length = match.index;
      else if (reference === "$'") length = text.length - match.index - match[0].length;
      else if (reference === '$&') length = match[0].length;
      else if (reference.startsWith('$<')) length = match.groups[reference.slice(2, -1)]?.length ?? 0;
      else {
        const group = Number(reference.slice(1));
        const fallback = Number(reference[1]);
        if (group > 0 && group < match.length) length = match[group]?.length ?? 0;
        else if (fallback > 0 && fallback < match.length) length = (match[fallback]?.length ?? 0) + reference.length - 2;
        else length = reference.length;
      }
      substitutionSize += length - reference.length;
    }
    size += substitutionSize - match[0].length;
    if (size > maxPreview) return size;
  }
  return size;
}

function capturePreview(value) {
  if (value === undefined) return null;
  return value.length > 300 ? `${value.slice(0, 300)}…（预览已截断）` : value;
}

export function testRegex({ pattern, flags, text, replacement }) {
  if (text.length > maxText) throw new Error('测试文本最多支持 10 万字符。');
  if (pattern.length > 2000 || replacement?.length > 2000) throw new Error('表达式和替换内容各最多支持 2000 字符。');
  let regex;
  try {
    regex = new RegExp(pattern, flags);
  } catch (error) {
    throw new Error(`表达式无效 · ${error.message}`);
  }

  const found = [];
  let truncated = false;
  if (regex.global) {
    for (const match of text.matchAll(regex)) {
      if (found.length === maxMatches) {
        truncated = true;
        break;
      }
      found.push(match);
    }
  } else {
    const match = regex.exec(text);
    if (match) found.push(match);
  }

  let preview;
  let previewError;
  if (replacement !== null) {
    if (truncated) previewError = '匹配超过 300 处，请缩小测试范围后预览完整替换结果。';
    else if (replacementSize(text, replacement, found) > maxPreview) previewError = '替换预览过大，请缩小测试范围。';
    else preview = text.replace(regex, replacement);
  }

  return { truncated, preview, previewError, matches: found.map((match) => ({
    from: match.index,
    to: match.index + match[0].length,
    groups: match.slice(1, 21).map(capturePreview),
    groupCount: match.length - 1,
    named: Object.entries(match.groups ?? {}).slice(0, 20).map(([name, value]) => [name, capturePreview(value)]),
  })) };
}
