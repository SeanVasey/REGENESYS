// Client-side image preparation for /api/analyze.
//
// OpenAI's "high" detail mode scales every image to fit 2048x2048 and then
// to a 768px shortest side before the model sees it. Doing the same resize in
// the browser loses nothing the model would use, and keeps the request under
// the 4.5 MB body limit of Vercel Functions.

export const MAX_LONG_SIDE = 2048;
export const MAX_SHORT_SIDE = 768;
export const JPEG_QUALITY = 0.9;
// Below this size an in-bounds image is sent unchanged.
const PASS_THROUGH_CHARS = 1_000_000;

/** Target size that matches OpenAI's high-detail downscale. */
export function targetSize(width, height) {
  if (!width || !height) return { width, height, scale: 1 };
  const long = Math.max(width, height);
  const short = Math.min(width, height);
  const scale = Math.min(1, MAX_LONG_SIDE / long, MAX_SHORT_SIDE / short);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    scale,
  };
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("decode failed"));
    img.src = src;
  });
}

/**
 * Downscale a data URL for the API. Falls back to the original data URL when
 * the browser cannot decode or draw it (the server then reports a clear error
 * for unsupported formats).
 */
export async function prepareImageForApi(dataUrl) {
  if (typeof document === "undefined") return dataUrl;
  const canvas = document.createElement("canvas");
  let ctx = null;
  try {
    ctx = canvas.getContext("2d");
  } catch {
    ctx = null;
  }
  if (!ctx) return dataUrl;

  let img;
  try {
    img = await loadImage(dataUrl);
  } catch {
    return dataUrl;
  }

  const { width, height, scale } = targetSize(img.naturalWidth, img.naturalHeight);
  const isSupported = /^data:image\/(?:png|jpeg|jpg|webp|gif);/.test(dataUrl);
  if (scale === 1 && isSupported && dataUrl.length <= PASS_THROUGH_CHARS) {
    return dataUrl;
  }

  canvas.width = width;
  canvas.height = height;
  // JPEG has no alpha; paint transparent areas white instead of black.
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(img, 0, 0, width, height);
  try {
    return canvas.toDataURL("image/jpeg", JPEG_QUALITY);
  } catch {
    return dataUrl;
  }
}
