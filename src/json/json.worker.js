import { executeJsonOperation } from './json-operations.js';

self.addEventListener('message', async ({ data }) => {
  try {
    const text = await executeJsonOperation(data.operation, data);
    self.postMessage({ ok: true, text });
  } catch (error) {
    self.postMessage({ ok: false, error: String(error.message ?? error), position: error.position });
  }
});
