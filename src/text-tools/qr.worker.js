import jsQR from 'jsqr';

self.onmessage = ({ data: { pixels, width, height } }) => {
  try {
    const code = jsQR(new Uint8ClampedArray(pixels), width, height, { inversionAttempts: 'attemptBoth' });
    self.postMessage({ ok: true, found: Boolean(code), value: code?.data ?? '' });
  } catch {
    self.postMessage({ ok: false });
  }
};
