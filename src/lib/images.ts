export function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.decoding = "async";
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("Failed to load image"));
    image.src = src;
  });
}

/**
 * Creates a compressed OCR copy of a local upload. Manga pages can be 20-60 MB
 * as base64; sending that to the API is what used to trigger "request entity
 * too large". The server only needs ~960px of working width, so a 16 MP copy
 * preserves lettering quality while keeping request bodies small.
 */
export async function createTranslationPreview(src: string): Promise<string> {
  if (!src.startsWith("data:image/")) return src;

  const image = await loadImageElement(src);
  const width = image.naturalWidth || image.width;
  const height = image.naturalHeight || image.height;
  if (!width || !height) return src;

  const MAX_WIDTH = 1800;
  const MAX_HEIGHT = 16000;
  const MAX_AREA = 16_000_000;

  const scale = Math.min(
    1,
    MAX_WIDTH / width,
    MAX_HEIGHT / height,
    Math.sqrt(MAX_AREA / (width * height))
  );

  const isAlreadySmall = src.length <= 5_000_000;
  if (scale >= 0.995 && isAlreadySmall) return src;

  const targetW = Math.max(1, Math.round(width * scale));
  const targetH = Math.max(1, Math.round(height * scale));

  const canvas = document.createElement("canvas");
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return src;

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.drawImage(image, 0, 0, targetW, targetH);

  let result = canvas.toDataURL("image/webp", 0.95);
  if (!result.startsWith("data:image/webp")) {
    result = canvas.toDataURL("image/jpeg", 0.94);
  }

  // If compression somehow produced a larger payload, keep the original.
  return result.length < src.length ? result : src;
}
