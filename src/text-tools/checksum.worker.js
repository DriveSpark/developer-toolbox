import { calculateChecksum } from './checksum-operations.js';

self.onmessage = async ({ data: { algorithm, blob } }) => {
  try {
    const value = await calculateChecksum(algorithm, blob, (loaded, total) => {
      self.postMessage({ type: 'progress', loaded, total });
    });
    self.postMessage({ type: 'result', value });
  } catch (error) {
    self.postMessage({ type: 'error', message: error instanceof Error ? error.message : '校验计算失败。' });
  }
};
