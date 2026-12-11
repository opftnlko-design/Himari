export interface TextBlock {
  id: string; // Unique ID for key mapping and editing
  boundingBox: [number, number, number, number]; // Safe inscribed box inside bubble [ymin, xmin, ymax, xmax] (0-1000)
  eraserBox?: [number, number, number, number]; // Tight box over original text inside bubble [ymin, xmin, ymax, xmax] (0-1000)
  originalText: string;
  translatedText: string;
  textType: "speech" | "narration" | "sfx" | "other";
  backgroundColor: string; // "white", "black", "transparent", "colored"
  backgroundColorHex?: string; // e.g., "#ffffff"
  textColor: string; // "black", "white"
  orientation: "vertical" | "horizontal";
  /** Original lettering em-size in per-mille of the page height (0-1000). */
  fontSize?: number;
  /** Original line-height multiplier. */
  lineHeight?: number;
  /** Estimated original lettering weight (500-800). */
  fontWeight?: number;
  /** Failed translations keep the original artwork visible instead of erasing it. */
  translationStatus?: "ok" | "same" | "failed";
}

export interface MangaPage {
  id: string;
  name: string;
  url: string; // Proxied or local dataURL
  /** Optional compressed copy used only as OCR input (keeps request bodies small). */
  translateUrl?: string;
  originalUrl?: string; // Original web URL (if loaded from site)
  sourcePageUrl?: string; // Chapter URL used as hotlink referer
  detectedLanguage?: string;
  translatedTo?: string;
  textBlocks?: TextBlock[];
  isTranslating: boolean;
  isTranslated: boolean;
  /** Client-side timing used for live page/chapter ETAs. */
  translationStartedAt?: number;
  translationFinishedAt?: number;
  translationDurationMs?: number;
  error?: string;
  translationWarnings?: string;
}

export interface Chapter {
  id: string;
  title: string;
  sourceUrl?: string;
  pages: MangaPage[];
}

export type ReadingMode = "single" | "strip";

export const SOURCE_LANGUAGES = [
  { code: "auto", name: "Auto-Detect" },
  { code: "ja", name: "Japanese (Manga)" },
  { code: "ko", name: "Korean (Webtoon)" },
  { code: "zh", name: "Chinese (Manhua)" },
  { code: "en", name: "English" },
  { code: "es", name: "Spanish" },
  { code: "fr", name: "French" },
  { code: "de", name: "German" },
  { code: "ru", name: "Russian" },
  { code: "id", name: "Indonesian" },
  { code: "ar", name: "Arabic" },
];

export const TARGET_LANGUAGES = [
  { code: "en", name: "English" },
  { code: "bn", name: "Bengali (Bangla)" },
  { code: "hi", name: "Hindi" },
  { code: "ur", name: "Urdu" },
  { code: "ta", name: "Tamil" },
  { code: "te", name: "Telugu" },
  { code: "mr", name: "Marathi" },
  { code: "ar", name: "Arabic" },
  { code: "fa", name: "Persian" },
  { code: "es", name: "Spanish" },
  { code: "pt", name: "Portuguese" },
  { code: "fr", name: "French" },
  { code: "de", name: "German" },
  { code: "it", name: "Italian" },
  { code: "ru", name: "Russian" },
  { code: "uk", name: "Ukrainian" },
  { code: "tr", name: "Turkish" },
  { code: "id", name: "Indonesian" },
  { code: "ms", name: "Malay" },
  { code: "vi", name: "Vietnamese" },
  { code: "th", name: "Thai" },
  { code: "tl", name: "Filipino (Tagalog)" },
  { code: "ja", name: "Japanese" },
  { code: "ko", name: "Korean" },
  { code: "zh", name: "Chinese" },
  { code: "pl", name: "Polish" },
  { code: "nl", name: "Dutch" },
];
