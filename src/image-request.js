import { fetch } from '@tauri-apps/plugin-http';

const maxImageBytes = 64 * 1024 * 1024;

export function isImageLink(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export async function requestImage(url, signal) {
  let response;
  try {
    response = await fetch(url, { signal, connectTimeout: 12_000 });
  } catch {
    signal.throwIfAborted();
    throw new Error('连接失败，请检查链接和网络。');
  }

  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403) {
      throw new Error(`访问受限（HTTP ${response.status}），请检查权限或链接是否已过期。`);
    }
    if (response.ok) throw new Error('链接没有返回图片数据。');
    throw new Error(`服务器返回 HTTP ${response.status}。`);
  }

  const reader = response.body.getReader();
  const cancelReader = () => { void reader.cancel().catch(() => {}); };
  const chunks = [];
  let size = 0;

  signal.addEventListener('abort', cancelReader, { once: true });
  try {
    signal.throwIfAborted();
    while (true) {
      let result;
      try {
        result = await reader.read();
      } catch {
        signal.throwIfAborted();
        throw new Error('接收图片时连接中断，请重试。');
      }
      if (result.done) break;
      size += result.value.byteLength;
      if (size > maxImageBytes) {
        cancelReader();
        throw new Error('图片超过 64 MB，无法预览。');
      }
      chunks.push(result.value);
    }
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener('abort', cancelReader);
    reader.releaseLock();
  }

  if (size === 0) throw new Error('链接没有返回图片数据。');
  const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? '';
  return new Blob(chunks, { type: contentType.startsWith('image/') ? contentType : '' });
}
