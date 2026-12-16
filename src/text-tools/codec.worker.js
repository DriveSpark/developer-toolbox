import { convertText } from './codec-operations.js';

self.addEventListener('message', ({ data }) => {
  try {
    self.postMessage({ ok: true, result: convertText(data) });
  } catch (error) {
    self.postMessage({ ok: false, error: error.message });
  }
});
