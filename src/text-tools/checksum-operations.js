import { createMD5, createSHA1, createSHA256, createSHA512 } from 'hash-wasm';

const algorithms = { md5: createMD5, sha1: createSHA1, sha256: createSHA256, sha512: createSHA512 };
const chunkSize = 4 * 1024 * 1024;

export async function calculateChecksum(algorithm, blob, onProgress = () => {}) {
  if (!Object.hasOwn(algorithms, algorithm) || !(blob instanceof Blob)) throw new Error('无效的校验参数。');
  const hasher = await algorithms[algorithm]();
  hasher.init();
  let lastProgress = 0;
  onProgress(0, blob.size);
  for (let offset = 0; offset < blob.size;) {
    const end = Math.min(blob.size, offset + chunkSize);
    const bytes = new Uint8Array(await blob.slice(offset, end).arrayBuffer());
    if (bytes.length !== end - offset) throw new Error('文件读取不完整，请重新选择文件。');
    hasher.update(bytes);
    offset = end;
    const now = Date.now();
    if (offset === blob.size || now - lastProgress >= 100) {
      onProgress(offset, blob.size);
      lastProgress = now;
    }
  }
  return hasher.digest('hex');
}
