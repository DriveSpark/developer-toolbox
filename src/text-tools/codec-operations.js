export const maxCodecLength = 16_000_000;
const maxLengthError = '内容超过 1600 万字符限制。';
const queryLineEscapes = {
  '\\': '\\\\',
  '\t': '\\t',
  '\n': '\\n',
  '\r': '\\r',
  '\v': '\\v',
  '\f': '\\f',
  '\u0085': '\\u0085',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
};

function checkLength(text) {
  if (text.length > maxCodecLength) throw new Error(maxLengthError);
  return text;
}

function escapeQueryLine(text) {
  return text.replace(/[\\\t\n\r\v\f\u0085\u2028\u2029]/g, (character) => queryLineEscapes[character]);
}

function parseQuery(text) {
  const input = text.trim().split('#', 1)[0];
  let query;
  if (/^[a-z][\w+.-]*:\/\//i.test(input)) {
    try {
      query = new URL(input).search;
    } catch {
      throw new Error('URL 格式有误。');
    }
  } else {
    const marker = input.indexOf('?');
    const assignment = input.indexOf('=');
    const isPath = /^(?:\/|\.\.?\/)/.test(input);
    if (marker !== -1 && (isPath || assignment === -1 || marker < assignment)) query = input.slice(marker + 1);
    else if (!isPath && /[=&]/.test(input)) query = input;
    else query = '';
  }
  const parameters = new URLSearchParams(query);
  return Array.from(parameters, ([name, value]) => {
    const key = escapeQueryLine(name).replaceAll('=', '\\=');
    return `${key}=${escapeQueryLine(value)}`;
  }).join('\n');
}

function urlOperation(action, mode, text) {
  if (action === 'query') return parseQuery(text);
  try {
    if (action === 'encode') return mode === 'whole' ? encodeURI(text) : encodeURIComponent(text);
    return mode === 'whole' ? decodeURI(text) : decodeURIComponent(text);
  } catch {
    throw new Error(action === 'encode' ? '输入含有无法编码的字符。' : '百分号转义有误，或内容不是有效的 UTF-8。');
  }
}

function encodeBase64(text, urlSafe) {
  const bytes = new TextEncoder().encode(text);
  if (Math.ceil(bytes.length / 3) * 4 - (urlSafe ? (3 - bytes.length % 3) % 3 : 0) > maxCodecLength) {
    throw new Error(maxLengthError);
  }
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  }
  const encoded = btoa(chunks.join(''));
  return urlSafe ? encoded.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '') : encoded;
}

function decodeBase64(text, urlSafe) {
  let encoded = text.replace(/[\t\n\f\r ]/g, '');
  const alphabet = urlSafe ? /^[A-Za-z0-9_-]*={0,2}$/ : /^[A-Za-z0-9+/]*={0,2}$/;
  if (!encoded || !alphabet.test(encoded)) {
    throw new Error(urlSafe ? '输入不是有效的 URL 安全 Base64。' : '输入不是有效的标准 Base64。');
  }
  if (urlSafe) encoded = encoded.replaceAll('-', '+').replaceAll('_', '/');

  let bytes;
  try {
    bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
  } catch {
    throw new Error('Base64 的长度或末尾填充有误。');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error('解码后的数据不是有效的 UTF-8 文本。');
  }
}

export function convertText({ kind, action, mode, text }) {
  checkLength(text);
  if (kind === 'url') return checkLength(urlOperation(action, mode, text));
  const urlSafe = mode === 'url-safe';
  return action === 'encode' ? encodeBase64(text, urlSafe) : decodeBase64(text, urlSafe);
}
