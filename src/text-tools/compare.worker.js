import { compare, resolveCompareMode } from './compare-operations.js';

self.onmessage = ({ data }) => {
  try {
    const resolved = resolveCompareMode(data.left, data.right, data.mode);
    self.postMessage({ ...resolved, changes: compare({ ...data, mode: resolved.mode }) });
  } catch (error) {
    self.postMessage({ error: error.message, issue: error.issue });
  }
};
