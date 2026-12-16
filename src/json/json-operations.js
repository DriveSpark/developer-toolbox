import { parser } from '@lezer/json';

export const maxInputLength = 16_000_000;
const outputTooLarge = '输出超过 1600 万字符限制。';

function firstSyntaxError(text) {
  const cursor = parser.parse(text).cursor();
  do {
    if (cursor.type.isError) return cursor.from;
  } while (cursor.next());
}

function validate(text) {
  try {
    return JSON.parse(text);
  } catch (error) {
    const position = error.message.match(/\bat position (\d+)/);
    error.position = position ? Number(position[1]) : firstSyntaxError(text);
    throw error;
  }
}

function isWhitespace(character) {
  return character === ' ' || character === '\n' || character === '\r' || character === '\t';
}

function nextTokenEnd(text, start) {
  if (text[start] === '"') {
    let end = start + 1;
    while (text[end] !== '"') end += text[end] === '\\' ? 2 : 1;
    return end + 1;
  }
  if ('{}[]:,'.includes(text[start])) return start + 1;
  let end = start + 1;
  while (end < text.length && !isWhitespace(text[end]) && !'{}[]:,'.includes(text[end])) end += 1;
  return end;
}

function reformat(text, indentation) {
  validate(text);
  const pieces = [];
  const unit = ' '.repeat(indentation);
  let depth = 0;
  let previous = '';
  let length = 0;

  for (let offset = 0; offset < text.length;) {
    if (isWhitespace(text[offset])) { offset += 1; continue; }
    const end = nextTokenEnd(text, offset);
    const token = text.slice(offset, end);
    const closing = token === '}' || token === ']';
    const followsOpen = previous === '{' || previous === '[';
    if (closing) depth -= 1;

    let prefix = '';
    if (indentation) {
      if (closing ? !followsOpen : followsOpen || previous === ',') prefix = `\n${unit.repeat(depth)}`;
      else if (previous === ':') prefix = ' ';
    }
    length += prefix.length + token.length;
    if (length > maxInputLength) throw new Error(outputTooLarge);
    if (prefix) pieces.push(prefix);
    pieces.push(token);

    if (token === '{' || token === '[') depth += 1;
    previous = token;
    offset = end;
  }
  return pieces.join('');
}

export async function executeJsonOperation(operation, { text, indentation, script }) {
  if (text.length > maxInputLength) throw new Error('输入超过 1600 万字符限制。');

  switch (operation) {
    case 'validate':
      validate(text);
      return null;
    case 'format':
      return reformat(text, indentation === 4 ? 4 : 2);
    case 'minify':
      return reformat(text, 0);
    case 'escape': {
      const encoded = JSON.stringify(text);
      if (encoded.length > maxInputLength) throw new Error(outputTooLarge);
      return encoded;
    }
    case 'unescape': {
      const value = validate(text);
      if (typeof value !== 'string') throw new Error('反转义需要一个带双引号的 JSON 字符串。');
      return value;
    }
    case 'filter': {
      const { filterJson } = await import('./json-filter.js');
      try {
        return await filterJson(text, script, indentation === 4 ? 4 : 2, maxInputLength, outputTooLarge);
      } catch (error) {
        if (error.invalidJsonInput) validate(text);
        throw error;
      }
    }
    default:
      throw new Error('未知的 JSON 操作。');
  }
}
