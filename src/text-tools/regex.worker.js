import { testRegex } from './regex-operations.js';

self.onmessage = ({ data }) => {
  try {
    self.postMessage(testRegex(data));
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
