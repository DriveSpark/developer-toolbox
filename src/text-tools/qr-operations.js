export const maxQrImageFileBytes = 32 * 1024 * 1024;
export const maxClipboardPixels = 12_000_000;
const maxSourcePixels = 40_000_000;
const maxScanPixels = 8_000_000;
const maxScanSide = 4096;

export function fitQrImage(width, height) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    throw new Error('图片尺寸无效。');
  }
  if (width * height > maxSourcePixels) throw new Error('图片尺寸过大，请裁剪二维码所在区域后重试。');
  const scale = Math.min(1, maxScanSide / Math.max(width, height), Math.sqrt(maxScanPixels / (width * height)));
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
    scaled: scale < 1,
  };
}
