import { TextBlock } from "../types";

const SCRIPT_FONT_STACKS: Array<{ test: RegExp; stack: string }> = [
  {
    test: /[\u0980-\u09FF]/,
    stack: "'Hind Siliguri', 'Noto Sans Bengali', sans-serif",
  },
  {
    test: /[\u0900-\u097F]/,
    stack: "'Noto Sans Devanagari', sans-serif",
  },
  {
    test: /[\u0600-\u06FF\u0750-\u077F]/,
    stack: "'Noto Sans Arabic', sans-serif",
  },
  {
    test: /[\u0B80-\u0BFF]/,
    stack: "'Noto Sans Tamil', sans-serif",
  },
  {
    test: /[\u0C00-\u0C7F]/,
    stack: "'Noto Sans Telugu', sans-serif",
  },
  {
    test: /[\u0E00-\u0E7F]/,
    stack: "'Noto Sans Thai', sans-serif",
  },
  {
    test: /[\uAC00-\uD7AF\u1100-\u11FF]/,
    stack: "'Noto Sans KR', 'Malgun Gothic', sans-serif",
  },
  {
    test: /[\u3040-\u30FF]/,
    stack: "'Noto Sans JP', 'Hiragino Sans', 'Yu Gothic', sans-serif",
  },
  {
    test: /[\u4E00-\u9FFF]/,
    stack: "'Noto Sans SC', 'Noto Sans JP', 'Microsoft YaHei', sans-serif",
  },
];

export function getSelectedFontStack(fontFamily: string): string {
  switch (fontFamily) {
    case "manga":
      return "'Impact', 'Arial Black', sans-serif";
    case "serif":
      return "'Georgia', 'Times New Roman', serif";
    case "comic":
      return "'Comic Sans MS', 'Chalkboard SE', 'Comic Neue', sans-serif";
    case "sans":
    default:
      return "'Nunito', system-ui, -apple-system, sans-serif";
  }
}

/**
 * Resolves the real font stack for a translated bubble. Complex-script
 * languages always use a matching font because the UI font has no glyphs.
 */
export function resolveDialogueFont(text: string, selectedFamily: string): string {
  for (const entry of SCRIPT_FONT_STACKS) {
    if (entry.test.test(text)) return entry.stack;
  }
  return getSelectedFontStack(selectedFamily);
}

export function isComplexScript(text: string): boolean {
  return /[\u0980-\u09FF\u0900-\u097F\u0600-\u06FF\u0750-\u077F\u0B80-\u0BFF\u0C00-\u0C7F\u0E00-\u0E7F\uAC00-\uD7AF\u3040-\u30FF\u4E00-\u9FFF]/.test(
    text
  );
}

export function isRtlText(text: string): boolean {
  return /[\u0600-\u06FF\u0750-\u077F]/.test(text);
}

export function resolveDialogueWeight(block: TextBlock): number {
  if (block.fontWeight && block.fontWeight >= 400) return block.fontWeight;
  return block.textType === "narration" ? 600 : 600;
}

/**
 * Returns the original lettering size in CSS pixels for a rendered image.
 * `fontSize` from the server is per-mille of image height, so it is independent
 * of zoom / viewport size and stays identical to the source artwork.
 */
export function baseFontPxForBlock(
  block: TextBlock,
  imageHeightPx: number,
  boxWidthPx: number,
  boxHeightPx: number,
  fontSizeScale = 1
): number {
  const hasMeasuredSize = typeof block.fontSize === "number" && block.fontSize > 0;
  const measured = hasMeasuredSize
    ? (block.fontSize! / 1000) * imageHeightPx
    : Math.min(42, Math.max(10, Math.sqrt(Math.max(1, boxWidthPx * boxHeightPx)) * 0.24));
  return Math.max(6, measured * fontSizeScale);
}

export function wrapCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const paragraphs = String(text || "").split(/\n/);
  const lines: string[] = [];

  const breakLongToken = (token: string, baseLine: string): string[] => {
    const pieces: string[] = [];
    let current = baseLine;
    for (const char of Array.from(token)) {
      const candidate = current + char;
      if (current && ctx.measureText(candidate).width > maxWidth) {
        pieces.push(current);
        current = char;
      } else {
        current = candidate;
      }
    }
    if (current) pieces.push(current);
    return pieces;
  };

  for (const paragraph of paragraphs) {
    const words = paragraph.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      lines.push("");
      continue;
    }

    let currentLine = "";
    for (const word of words) {
      const candidate = currentLine ? `${currentLine} ${word}` : word;
      if (ctx.measureText(candidate).width <= maxWidth) {
        currentLine = candidate;
        continue;
      }

      if (currentLine) {
        lines.push(currentLine);
        currentLine = "";
      }

      if (ctx.measureText(word).width <= maxWidth) {
        currentLine = word;
      } else {
        const broken = breakLongToken(word, "");
        if (broken.length > 0) {
          lines.push(...broken.slice(0, -1));
          currentLine = broken[broken.length - 1];
        }
      }
    }
    if (currentLine) lines.push(currentLine);
  }

  return lines.length > 0 ? lines : [""];
}

export interface FittedCanvasText {
  fontSize: number;
  lines: string[];
  lineHeightPx: number;
}

/**
 * Typesets translated text at the original lettering size whenever it fits,
 * shrinking only as much as necessary for longer translations.
 */
export function fitCanvasText(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxHeight: number,
  baseFontSize: number,
  weight: number,
  fontFamily: string,
  lineHeightMultiplier: number
): FittedCanvasText {
  const safeWidth = Math.max(8, maxWidth);
  const safeHeight = Math.max(8, maxHeight);
  const base = Math.max(4, baseFontSize);
  const floor = Math.max(3, Math.min(base, base * 0.18));

  const setFont = (size: number) => {
    ctx.font = `${weight} ${size}px ${fontFamily}`;
  };

  const trySize = (size: number): FittedCanvasText => {
    setFont(size);
    const lines = wrapCanvasText(ctx, text, safeWidth);
    const lineHeightPx = size * lineHeightMultiplier;
    const widest = lines.reduce(
      (max, line) => Math.max(max, ctx.measureText(line).width),
      0
    );
    return { fontSize: size, lines, lineHeightPx };
  };

  let exact = trySize(base);
  if (
    exact.lines.length * exact.lineHeightPx <= safeHeight &&
    exact.lines.every((line) => ctx.measureText(line).width <= safeWidth + 1)
  ) {
    return exact;
  }

  let lo = floor;
  let hi = base;
  let best = trySize(lo);

  for (let i = 0; i < 12; i++) {
    const mid = (lo + hi) / 2;
    const attempt = trySize(mid);
    const fits =
      attempt.lines.length * attempt.lineHeightPx <= safeHeight &&
      attempt.lines.every((line) => ctx.measureText(line).width <= safeWidth + 1);
    if (fits) {
      best = attempt;
      lo = mid;
    } else {
      hi = mid;
    }
  }

  setFont(best.fontSize);
  return best;
}
