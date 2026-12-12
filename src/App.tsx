import { useState, useEffect, useRef, useCallback } from "react";
import { MangaPage, TextBlock } from "./types";
import Reader, { SelectedBlockRef } from "./components/Reader";
import PageList from "./components/PageList";
import ControlDeskMenu from "./components/ControlDeskMenu";
import {
  ChapterEtaHeadline,
  LiveChapterEta,
  PageEtaLabel,
} from "./components/ChapterEta";
import { TranslationEtaProvider } from "./components/TranslationEta";
import ServerBootBanner from "./components/ServerBootBanner";
import { useServerReadiness } from "./hooks/useServerReadiness";
import { apiUrl, proxyImageUrl } from "./lib/api";
import { createTranslationPreview, loadImageElement } from "./lib/images";
import { requestPageTranslation } from "./lib/translationClient";
import { PAGE_CONCURRENCY, type ChapterRun } from "./lib/eta";
import {
  resolveDialogueFont,
  resolveDialogueWeight,
  baseFontPxForBlock,
  fitCanvasText,
  isRtlText,
} from "./lib/typography";
import {
  Sun,
  Moon,
  SlidersHorizontal,
  Layers,
  AlertCircle,
  X,
  ChevronLeft,
  ChevronRight,
  Download,
  RefreshCw,
  Plus,
  Loader2,
  Check,
} from "lucide-react";

const LANGUAGE_NAME_MAP: Record<string, string> = {
  en: "English",
  bn: "Bengali (Bangla)",
  hi: "Hindi",
  ur: "Urdu",
  ta: "Tamil",
  te: "Telugu",
  mr: "Marathi",
  ar: "Arabic",
  fa: "Persian",
  es: "Spanish",
  pt: "Portuguese",
  fr: "French",
  de: "German",
  it: "Italian",
  ru: "Russian",
  uk: "Ukrainian",
  tr: "Turkish",
  id: "Indonesian",
  ms: "Malay",
  vi: "Vietnamese",
  th: "Thai",
  tl: "Filipino (Tagalog)",
  ja: "Japanese",
  ko: "Korean",
  zh: "Chinese",
  pl: "Polish",
  nl: "Dutch",
};

const LANGUAGE_NAME_TO_CODE: Record<string, string> = Object.fromEntries(
  Object.entries(LANGUAGE_NAME_MAP).map(([code, name]) => [name, code])
);

export default function App() {
  const [pages, setPages] = useState<MangaPage[]>([]);
  const [activePageId, setActivePageId] = useState<string | null>(null);
  const [scrollToRequest, setScrollToRequest] = useState<{
    pageId: string;
    nonce: number;
  } | null>(null);
  const [selectedBlockRef, setSelectedBlockRef] = useState<SelectedBlockRef | null>(
    null
  );
  const [sourceLanguage, setSourceLanguage] = useState<string>("auto");
  const [targetLanguage, setTargetLanguage] = useState<string>("en");

  // Typesetting Fine-tuning Options
  const [fontSizeScale, setFontSizeScale] = useState<number>(1.0);
  const [eraserPadding, setEraserPadding] = useState<number>(4);
  const [fontFamily, setFontFamily] = useState<string>("sans");
  const [zoom, setZoom] = useState<number>(100);

  // UI states
  const [isDarkMode, setIsDarkMode] = useState<boolean>(false);
  const [isFetchingUrl, setIsFetchingUrl] = useState<boolean>(false);
  const [isDownloading, setIsDownloading] = useState<boolean>(false);
  const [isControlDeskOpen, setIsControlDeskOpen] = useState<boolean>(false);
  const [isDesktop, setIsDesktop] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth >= 1024 : true
  );
  const [isPagesDrawerOpen, setIsPagesDrawerOpen] = useState<boolean>(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [chapterRun, setChapterRun] = useState<ChapterRun | null>(null);
  const serverReadiness = useServerReadiness();

  const batchTokenRef = useRef<number>(0);
  const serverReadyRef = useRef(false);
  serverReadyRef.current = serverReadiness.ready;
  const batchAbortRef = useRef<AbortController | null>(null);
  const chapterRunTokenRef = useRef<number | null>(null);
  const preparedSourcesRef = useRef<Map<string, string>>(new Map());
  const pagesRef = useRef<MangaPage[]>([]);
  // Once the first page of a chapter auto-detects its language, reuse that
  // language for the rest of the chapter. This avoids running multilingual OCR
  // probes on every single page (much faster on small free-tier servers).
  const lockedSourceRef = useRef<string | null>(null);
  pagesRef.current = pages;

  // Track responsive breakpoint for sidebar vs modal Control Desk
  useEffect(() => {
    const onResize = () => setIsDesktop(window.innerWidth >= 1024);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Initialize theme (defaults to warm pastel cream sketchbook mode unless user saved dark)
  useEffect(() => {
    const savedTheme = localStorage.getItem("himari-theme");
    const isDark = savedTheme === "dark";
    setIsDarkMode(isDark);
    if (isDark) {
      document.documentElement.classList.add("dark");
    } else {
      document.documentElement.classList.remove("dark");
    }
  }, []);

  const handleToggleTheme = () => {
    const nextDark = !isDarkMode;
    setIsDarkMode(nextDark);
    localStorage.setItem("himari-theme", nextDark ? "dark" : "light");
    if (nextDark) {
      document.documentElement.classList.add("dark");
    } else {
      document.documentElement.classList.remove("dark");
    }
  };

  /**
   * Translates pages in reading order with a small amount of page-level
   * parallelism. Page 1 is sent first, and the server's per-client priority
   * queue keeps earlier pages ahead of later ones while pages 2..N are also
   * prepared immediately instead of waiting for page 1 to finish.
   */
  const runBatchTranslation = useCallback(
    async (
      targetPages: Array<{ id: string; url: string; translateUrl?: string }>,
      srcLang: string,
      tgtLang: string,
      token: number
    ) => {
      if (targetPages.length === 0) return;

      // Cancel the previous batch immediately instead of letting stale
      // requests keep burning CPU/network quotas.
      batchAbortRef.current?.abort();
      const controller = new AbortController();
      batchAbortRef.current = controller;

      // A normal chapter translation has more than one page. A one-page
      // chapter still counts as a chapter; a single-page retry does not.
      const tracksWholeChapter =
        targetPages.length > 1 ||
        (targetPages.length === 1 && pagesRef.current.length <= 1);
      if (tracksWholeChapter) {
        chapterRunTokenRef.current = token;
        setChapterRun({
          token,
          startedAt: Date.now(),
          pageCount: targetPages.length,
        });
      } else {
        // A single-page retry no longer represents a clean full-chapter run;
        // hide the previous run time instead of presenting a stale number.
        chapterRunTokenRef.current = null;
        setChapterRun(null);
      }

      const langName = LANGUAGE_NAME_MAP[tgtLang] || "English";
      const targetIds = new Set(targetPages.map((p) => p.id));

      setPages((prev) =>
        prev.map((p) => {
          if (!targetIds.has(p.id)) {
            // A new batch cancels the previous one. Make sure pages that were
            // left in the old queue never stay stuck on "Translating...".
            if (!p.isTranslating) return p;
            return {
              ...p,
              isTranslating: false,
              translationStartedAt: undefined,
              error: p.isTranslated
                ? p.error
                : "Translation paused. Tap Retry to continue.",
            };
          }
          const languageChanged = Boolean(p.translatedTo && p.translatedTo !== langName);
          return {
            ...p,
            isTranslating: true,
            isTranslated: languageChanged ? false : p.isTranslated,
            textBlocks: languageChanged ? undefined : p.textBlocks,
            translationStartedAt: undefined,
            translationFinishedAt: undefined,
            translationDurationMs: undefined,
            error: undefined,
            translationWarnings: undefined,
          };
        })
      );

      let cursor = 0;
      // Start several pages at once so a long chapter is not serialized behind
      // page 1. Page 1 is dispatched first, then the remaining workers start as
      // soon as its request is in flight, so page 1 keeps a head start while
      // later pages still overlap OCR and translation.
      // Give page 1 a short head start once its request is in flight. This
      // keeps the first page responsive without serializing the whole chapter.
      const FIRST_PAGE_HEAD_START_MS = 400;

      let releaseFirstPage: (() => void) | null = null;
      let firstPageReleased = false;
      const firstPageReady = new Promise<void>((resolve) => {
        releaseFirstPage = resolve;
      });
      const releaseFirstPageNow = () => {
        if (firstPageReleased) return;
        firstPageReleased = true;
        releaseFirstPage?.();
      };
      const firstPageFallback = window.setTimeout(releaseFirstPageNow, 2000);
      controller.signal.addEventListener("abort", releaseFirstPageNow, { once: true });

      const worker = async (limit = Number.POSITIVE_INFINITY) => {
        let taken = 0;
        while (cursor < targetPages.length && taken < limit) {
          if (batchTokenRef.current !== token || controller.signal.aborted) return;
          const item = targetPages[cursor++];
          const pagePriority = cursor - 1;
          taken++;
          if (!item) return;

          const startedAt = Date.now();
          setPages((prev) =>
            prev.map((p) =>
              p.id === item.id && p.isTranslating
                ? { ...p, translationStartedAt: startedAt }
                : p
            )
          );

          try {
            let imageSource = item.translateUrl || item.url;

            // Large local uploads are compressed once before OCR. This keeps
            // the JSON body small and prevents HTTP 413 "limit exceeded".
            if (!item.translateUrl && imageSource.startsWith("data:image/")) {
              const cached = preparedSourcesRef.current.get(item.id);
              if (cached) {
                imageSource = cached;
              } else {
                imageSource = await createTranslationPreview(item.url);
                preparedSourcesRef.current.set(item.id, imageSource);
              }
            }

            if (batchTokenRef.current !== token || controller.signal.aborted) return;

            // Auto mode: reuse the language detected on the first completed
            // page of this chapter instead of re-detecting on every page.
            const requestSourceLanguage =
              srcLang === "auto" ? lockedSourceRef.current || "auto" : srcLang;

            const requestPromise = requestPageTranslation(
              {
                imageBase64: imageSource,
                targetLanguage: langName,
                sourceLanguage: requestSourceLanguage,
              },
              { signal: controller.signal, priority: pagePriority }
            );
            if (pagePriority === 0) {
              window.setTimeout(releaseFirstPageNow, FIRST_PAGE_HEAD_START_MS);
            }
            const response = await requestPromise;

            if (batchTokenRef.current !== token) return;

            if (!response.ok) {
              let message = "Translation failed";
              try {
                const errData = await response.json();
                if (errData?.error) message = errData.error;
              } catch {
                if (response.status === 413) {
                  message =
                    "This page image is too large for the server. Try a smaller image or split the long webtoon strip.";
                } else if (response.status === 504) {
                  message = "The translation server timed out. Please retry.";
                }
              }
              throw new Error(message);
            }

            const result = await response.json();
            if (batchTokenRef.current !== token) return;

            if (srcLang === "auto") {
              const detectedCode = LANGUAGE_NAME_TO_CODE[result.detectedLanguage];
              if (detectedCode && detectedCode !== "auto") {
                lockedSourceRef.current = detectedCode;
              }
            }

            const textBlocks: TextBlock[] = (result.textBlocks || []).map(
              (block: any, idx: number) => ({
                ...block,
                id: `block_${item.id}_${Date.now()}_${idx}`,
              })
            );
            const failedCount = Number(result.failedCount) || 0;
            const warning =
              failedCount > 0
                ? `${failedCount} bubble${failedCount === 1 ? "" : "s"} kept in the original language — retry to translate again.`
                : undefined;
            const finishedAt = Date.now();

            setPages((prev) =>
              prev.map((p) =>
                p.id === item.id
                  ? {
                      ...p,
                      isTranslating: false,
                      isTranslated: true,
                      translatedTo: langName,
                      error: undefined,
                      translationWarnings: warning,
                      detectedLanguage: result.detectedLanguage || "Detected",
                      textBlocks,
                      translationFinishedAt: finishedAt,
                      translationDurationMs: Math.max(0, finishedAt - startedAt),
                    }
                  : p
              )
            );
            // The compressed OCR copy is only needed once; releasing it keeps
            // memory bounded when a chapter has many high-resolution pages.
            preparedSourcesRef.current.delete(item.id);
          } catch (error: any) {
            if (pagePriority === 0) releaseFirstPageNow();
            if (controller.signal.aborted || batchTokenRef.current !== token) return;
            console.error(`Translation failed for page ${item.id}:`, error);
            const friendlyMessage =
              error?.name === "AbortError"
                ? "Translation cancelled"
                : error?.message || "Failed to translate page";
            const finishedAt = Date.now();
            setPages((prev) =>
              prev.map((p) =>
                p.id === item.id
                  ? {
                      ...p,
                      isTranslating: false,
                      isTranslated: false,
                      error: friendlyMessage,
                      translationWarnings: undefined,
                      translationFinishedAt: finishedAt,
                      translationDurationMs: Math.max(0, finishedAt - startedAt),
                    }
                  : p
              )
            );
          }
        }
      };

      try {
        const workerCount = Math.max(
          1,
          Math.min(PAGE_CONCURRENCY, targetPages.length)
        );
        // With two or more workers page 1 runs alone for a moment so it keeps
        // its head start. With a single worker it must continue through the
        // whole chapter; otherwise pages 2..N would never be dispatched.
        const firstPageWorker = worker(
          workerCount > 1 ? 1 : Number.POSITIVE_INFINITY
        );
        const remainingWorkers = firstPageReady.then(() =>
          Promise.all(
            Array.from({ length: Math.max(0, workerCount - 1) }, () => worker())
          )
        );
        await Promise.all([firstPageWorker, remainingWorkers]);
      } finally {
        window.clearTimeout(firstPageFallback);
        controller.signal.removeEventListener("abort", releaseFirstPageNow);
        if (batchTokenRef.current === token) {
          batchAbortRef.current = null;
          if (chapterRunTokenRef.current === token) {
            setChapterRun((previous) =>
              previous && previous.token === token
                ? { ...previous, finishedAt: Date.now() }
                : previous
            );
          }
        }
      }
    },
    []
  );

  const handleAddPages = useCallback(
    (
      newPages: Omit<MangaPage, "isTranslating" | "isTranslated">[],
      sourceHint?: string | null
    ) => {
      if (newPages.length === 0) return;

      const hadPages = pagesRef.current.length > 0;
      const langName = LANGUAGE_NAME_MAP[targetLanguage] || "English";
      const effectiveSource =
        sourceLanguage === "auto" ? sourceHint : sourceLanguage;
      const sameLanguage = Boolean(
        effectiveSource &&
          effectiveSource.split("-")[0].toLowerCase() ===
            targetLanguage.split("-")[0].toLowerCase()
      );
      const formatted: MangaPage[] = newPages.map((page) => ({
        ...page,
        isTranslating: !sameLanguage,
        isTranslated: sameLanguage,
        ...(sameLanguage ? { translatedTo: langName } : {}),
      }));

      setPages((prev) => [...prev, ...formatted]);
      setActivePageId((curr) => curr || formatted[0].id);

      // Open right Control Desk sidebar automatically on desktop reader load
      if (!hadPages && window.innerWidth >= 1024) {
        setIsControlDeskOpen(true);
      }

      const token = ++batchTokenRef.current;
      lockedSourceRef.current = sourceHint || null;

      // The chapter is already in the reader's target language. Skip OCR and
      // provider calls entirely and present the original pages; the free-tier
      // backend should not spend a minute per unchanged page.
      if (sameLanguage) {
        if (!hadPages) {
          setChapterRun({
            token,
            startedAt: Date.now(),
            finishedAt: Date.now(),
            pageCount: formatted.length,
          });
        }
        return;
      }

      // Include every page that is not already translated, including pages that
      // were mid-flight when the previous batch got cancelled, so nothing is
      // left permanently stuck in the queue.
      const existingUntranslated = pagesRef.current.filter((p) => !p.isTranslated);
      const batch = [...existingUntranslated, ...formatted].map((p) => ({
        id: p.id,
        url: p.url,
        translateUrl: p.translateUrl,
      }));

      void runBatchTranslation(batch, sourceLanguage, targetLanguage, token);
    },
    [runBatchTranslation, sourceLanguage, targetLanguage]
  );

  const handleTriggerTranslationAll = useCallback(
    (overrideSource?: string, overrideTarget?: string) => {
      const currentPages = pagesRef.current;
      if (currentPages.length === 0 || !serverReadyRef.current) return;

      const token = ++batchTokenRef.current;
      setSelectedBlockRef(null);
      void runBatchTranslation(
        currentPages.map((p) => ({
          id: p.id,
          url: p.url,
          translateUrl: p.translateUrl,
        })),
        overrideSource ?? sourceLanguage,
        overrideTarget ?? targetLanguage,
        token
      );
    },
    [runBatchTranslation, sourceLanguage, targetLanguage]
  );

  const handleRetrySinglePage = useCallback(
    (pageId: string) => {
      const target = pagesRef.current.find((p) => p.id === pageId);
      if (!target || !serverReadyRef.current) return;
      // Retrying one page must invalidate any older batch so a stale response
      // cannot overwrite the fresh result.
      const token = ++batchTokenRef.current;
      void runBatchTranslation(
        [{ id: target.id, url: target.url, translateUrl: target.translateUrl }],
        sourceLanguage,
        targetLanguage,
        token
      );
    },
    [runBatchTranslation, sourceLanguage, targetLanguage]
  );

  const handleChangeSourceLanguage = (nextSrc: string) => {
    setSourceLanguage(nextSrc);
    lockedSourceRef.current = null;
    if (pagesRef.current.length > 0) {
      handleTriggerTranslationAll(nextSrc, targetLanguage);
    }
  };

  const handleChangeTargetLanguage = (nextTgt: string) => {
    setTargetLanguage(nextTgt);
    if (pagesRef.current.length > 0) {
      handleTriggerTranslationAll(sourceLanguage, nextTgt);
    }
  };

  const handleRemovePage = (id: string) => {
    const remaining = pagesRef.current.filter((p) => p.id !== id);
    preparedSourcesRef.current.delete(id);
    setPages(remaining);
    if (activePageId === id) {
      setActivePageId(remaining.length > 0 ? remaining[0].id : null);
    }
    if (selectedBlockRef?.pageId === id) {
      setSelectedBlockRef(null);
    }
  };

  const handleClearChapter = () => {
    batchTokenRef.current++;
    batchAbortRef.current?.abort();
    batchAbortRef.current = null;
    preparedSourcesRef.current.clear();
    chapterRunTokenRef.current = null;
    setChapterRun(null);
    setPages([]);
    setActivePageId(null);
    setSelectedBlockRef(null);
    setExportError(null);
    setIsPagesDrawerOpen(false);
    setIsControlDeskOpen(false);
  };

  const handleJumpToPage = (id: string) => {
    setActivePageId(id);
    setScrollToRequest({ pageId: id, nonce: Date.now() });
  };

  const handleFetchUrl = async (url: string) => {
    if (!serverReadyRef.current) {
      throw new Error(
        "The translation server is still waking up. Please wait for it to finish starting."
      );
    }
    setIsFetchingUrl(true);
    try {
      const response = await fetch(apiUrl("/api/extract-images"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });

      if (!response.ok) {
        const errData = await response.json();
        throw new Error(errData.error || "Failed to extract pages from URL");
      }

      const data = await response.json();
      if (!data.images || data.images.length === 0) {
        throw new Error(
          "No readable image tags found on this link. Try uploading the image files directly."
        );
      }

      const formattedPages = data.images.map((imgUrl: string, idx: number) => {
        const referer = data.pageUrl || url;
        const proxiedUrl = proxyImageUrl(imgUrl, referer);
        return {
          id: `fetched_${Date.now()}_${idx}`,
          name: `${data.title || "Page"} #${idx + 1}`,
          url: proxiedUrl,
          originalUrl: imgUrl,
          sourcePageUrl: referer,
        };
      });

      const languageHint =
        typeof data.language === "string" && /^(ja|ko|zh|en)$/i.test(data.language)
          ? data.language.toLowerCase()
          : null;
      handleAddPages(formattedPages, languageHint);
    } catch (error: any) {
      console.error(error);
      throw new Error(
        error.message || "Network issue connecting to manga reader page"
      );
    } finally {
      setIsFetchingUrl(false);
    }
  };

  const foundActiveIndex = pages.findIndex((p) => p.id === activePageId);
  const activePageIndex =
    foundActiveIndex >= 0 ? foundActiveIndex : pages.length > 0 ? 0 : -1;
  const activePage = activePageIndex >= 0 ? pages[activePageIndex] : null;
  const editingPageId = selectedBlockRef?.pageId || activePage?.id || null;
  const editingPage = pages.find((p) => p.id === editingPageId) || activePage;
  const selectedBlock =
    (selectedBlockRef &&
      editingPage?.textBlocks?.find((b) => b.id === selectedBlockRef.blockId)) ||
    null;

  const handleUpdateBlock = (
    blockId: string,
    updatedFields: Partial<TextBlock>
  ) => {
    const targetPid = selectedBlockRef?.pageId || activePage?.id;
    if (!targetPid) return;
    setPages((prev) =>
      prev.map((p) => {
        if (p.id === targetPid && p.textBlocks) {
          const updatedBlocks = p.textBlocks.map((b) =>
            b.id === blockId ? { ...b, ...updatedFields } : b
          );
          return { ...p, textBlocks: updatedBlocks };
        }
        return p;
      })
    );
  };

  const handleDeleteBlock = (blockId: string) => {
    const targetPid = selectedBlockRef?.pageId || activePage?.id;
    if (!targetPid) return;
    setPages((prev) =>
      prev.map((p) => {
        if (p.id === targetPid && p.textBlocks) {
          return {
            ...p,
            textBlocks: p.textBlocks.filter((b) => b.id !== blockId),
          };
        }
        return p;
      })
    );
    if (selectedBlockRef?.blockId === blockId) {
      setSelectedBlockRef(null);
    }
  };

  const handleAddBlock = () => {
    if (!editingPage || !editingPage.isTranslated) return;

    const newBlock: TextBlock = {
      id: `block_manual_${Date.now()}`,
      boundingBox: [450, 400, 550, 600],
      eraserBox: [450, 400, 550, 600],
      originalText: "Manual text box",
      translatedText: "New dialogue here",
      textType: "speech",
      backgroundColor: "white",
      backgroundColorHex: "#ffffff",
      textColor: "black",
      orientation: "horizontal",
      fontSize: 44,
      lineHeight: 1.18,
      fontWeight: 600,
      translationStatus: "ok",
    };

    setPages((prev) =>
      prev.map((p) => {
        if (p.id === editingPage.id) {
          return { ...p, textBlocks: [...(p.textBlocks || []), newBlock] };
        }
        return p;
      })
    );
    setSelectedBlockRef({ pageId: editingPage.id, blockId: newBlock.id });
  };

  const handleDownloadPage = async () => {
    const targetPage = editingPage || activePage;
    if (!targetPage || !targetPage.isTranslated || !targetPage.textBlocks) return;

    setExportError(null);
    setIsDownloading(true);
    try {
      // Make sure every webfont used by the bubbles is actually available to
      // canvas before measuring/wrapping. Otherwise text silently falls back
      // to a different font and no longer matches the reader.
      try {
        await document.fonts.ready;
      } catch {
        // Older browsers may not expose the Font Loading API.
      }

      const img = await loadImageElement(targetPage.url);
      const naturalWidth = img.naturalWidth || img.width;
      const naturalHeight = img.naturalHeight || img.height;
      if (!naturalWidth || !naturalHeight) {
        throw new Error("The page image could not be loaded for export.");
      }

      // Browsers have per-canvas pixel limits. Very long webtoon strips are
      // downscaled slightly so the export always succeeds instead of throwing
      // an opaque "canvas too large" error.
      const MAX_EXPORT_SIDE = 65_000;
      const MAX_EXPORT_AREA = 32_000_000;
      const exportScale = Math.min(
        1,
        MAX_EXPORT_SIDE / Math.max(naturalWidth, naturalHeight),
        Math.sqrt(MAX_EXPORT_AREA / (naturalWidth * naturalHeight))
      );

      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(naturalWidth * exportScale));
      canvas.height = Math.max(1, Math.round(naturalHeight * exportScale));
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Canvas rendering is not available in this browser.");

      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

      const blocks = targetPage.textBlocks.filter(
        (block) =>
          block.translationStatus !== "failed" &&
          block.translationStatus !== "same"
      );

      // Explicitly load the exact fonts/weights used by translated bubbles.
      await Promise.allSettled(
        blocks.map((block) => {
          const family = resolveDialogueFont(block.translatedText, fontFamily);
          const weight = resolveDialogueWeight(block);
          return document.fonts.load(`${weight} 32px ${family}`);
        })
      );

      const toBox = (box: [number, number, number, number]) => {
        const ymin = (box[0] / 1000) * canvas.height;
        const xmin = (box[1] / 1000) * canvas.width;
        const ymax = (box[2] / 1000) * canvas.height;
        const xmax = (box[3] / 1000) * canvas.width;
        return {
          xmin,
          ymin,
          width: Math.max(1, xmax - xmin),
          height: Math.max(1, ymax - ymin),
        };
      };

      // 1. Cover the original lettering. The fill/rounding mirrors the live
      // Reader overlay so the exported PNG looks identical to the preview.
      for (const block of blocks) {
        const box = toBox(block.eraserBox || block.boundingBox);
        const scale = 1 + eraserPadding / 100;
        const rw = box.width * scale;
        const rh = box.height * scale;
        const rx = box.xmin + box.width / 2 - rw / 2;
        const ry = box.ymin + box.height / 2 - rh / 2;

        ctx.save();
        if (block.backgroundColor === "transparent") {
          ctx.fillStyle = "rgba(255, 255, 255, 0.4)";
          ctx.fillRect(rx, ry, rw, rh);
        } else {
          ctx.fillStyle =
            block.backgroundColorHex ||
            (block.backgroundColor === "black" ? "#000000" : "#ffffff");
          const radius = block.textType === "speech" ? Math.min(rw, rh) * 0.28 : 4;
          ctx.beginPath();
          ctx.roundRect(rx, ry, rw, rh, radius);
          ctx.fill();
        }
        ctx.restore();
      }

      // 2. Draw translated dialogue at the exact original lettering size
      // (fontSize is stored per-mille of page height); shrink only when the
      // translation genuinely needs more room.
      for (const block of blocks) {
        const box = toBox(block.boundingBox);
        const cx = box.xmin + box.width / 2;
        const cy = box.ymin + box.height / 2;
        const family = resolveDialogueFont(block.translatedText, fontFamily);
        const weight = resolveDialogueWeight(block);
        const baseSize = baseFontPxForBlock(
          block,
          canvas.height,
          box.width,
          box.height,
          fontSizeScale
        );
        const lineHeightMultiplier =
          typeof block.lineHeight === "number" && block.lineHeight > 0
            ? block.lineHeight
            : 1.2;
        const maxWidth = Math.max(8, box.width * 0.88);
        const maxHeight = Math.max(8, box.height * 0.88);

        ctx.save();
        ctx.fillStyle = block.textColor === "white" ? "#ffffff" : "#000000";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.direction = isRtlText(block.translatedText) ? "rtl" : "ltr";

        if (block.orientation === "vertical") {
          // Vertical CJK: fit the text as rows, then print each row as a
          // right-to-left column of upright glyphs.
          const fitted = fitCanvasText(
            ctx,
            block.translatedText,
            maxHeight,
            maxWidth,
            baseSize,
            weight,
            family,
            lineHeightMultiplier
          );
          ctx.font = `${weight} ${fitted.fontSize}px ${family}`;
          const columnStep = fitted.lineHeightPx;
          const totalWidth = fitted.lines.length * columnStep;
          const firstColumnX = cx + totalWidth / 2 - columnStep / 2;
          const glyphStep = fitted.fontSize;

          fitted.lines.forEach((line, columnIndex) => {
            const chars = Array.from(line);
            const totalHeight = chars.length * glyphStep;
            const x = firstColumnX - columnIndex * columnStep;
            const startY = cy - totalHeight / 2 + glyphStep / 2;
            chars.forEach((char, charIndex) => {
              ctx.fillText(char, x, startY + charIndex * glyphStep);
            });
          });
        } else {
          const fitted = fitCanvasText(
            ctx,
            block.translatedText,
            maxWidth,
            maxHeight,
            baseSize,
            weight,
            family,
            lineHeightMultiplier
          );
          ctx.font = `${weight} ${fitted.fontSize}px ${family}`;
          const totalHeight = fitted.lines.length * fitted.lineHeightPx;
          const startY = cy - totalHeight / 2 + fitted.lineHeightPx / 2;
          fitted.lines.forEach((line, index) => {
            ctx.fillText(line, cx, startY + index * fitted.lineHeightPx);
          });
        }
        ctx.restore();
      }

      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob(resolve, "image/png")
      );
      if (!blob) {
        throw new Error(
          "The browser could not create the PNG. Try a smaller page image."
        );
      }

      const objectUrl = URL.createObjectURL(blob);
      const downloadLink = document.createElement("a");
      downloadLink.download = `himari_translated_${targetPage.name
        .replace(/\.[^.]+$/, "")
        .replace(/[^a-z0-9_-]+/gi, "_")}.png`;
      downloadLink.href = objectUrl;
      downloadLink.style.display = "none";
      document.body.appendChild(downloadLink);
      downloadLink.click();
      downloadLink.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
    } catch (err: any) {
      console.error(err);
      setExportError(err?.message || "Failed to export image");
    } finally {
      setIsDownloading(false);
    }
  };

  const translatedCount = pages.filter((p) => p.isTranslated).length;
  const isTranslatingAny = pages.some((p) => p.isTranslating);
  const allTranslated = pages.length > 0 && translatedCount === pages.length;

  const handleJumpPrev = () => {
    const idx = activePageIndex >= 0 ? activePageIndex : 0;
    if (idx > 0) {
      handleJumpToPage(pages[idx - 1].id);
    }
  };

  const handleJumpNext = () => {
    const idx = activePageIndex >= 0 ? activePageIndex : 0;
    if (idx < pages.length - 1) {
      handleJumpToPage(pages[idx + 1].id);
    }
  };

  const showDesktopSidebarDesk =
    pages.length > 0 && isDesktop && isControlDeskOpen;
  const showModalDesk =
    isControlDeskOpen && (!isDesktop || pages.length === 0);

  return (
    <TranslationEtaProvider pages={pages} chapterRun={chapterRun}>
      <div className="relative min-h-dvh bg-[#fff3df] dark:bg-[#1e141a] text-[#3a2430] dark:text-[#fff3df] font-sans transition-colors duration-200 flex flex-col">
      {/* Ambient Animated Pastel Blobs */}
      <div
        aria-hidden="true"
        className="fixed inset-0 overflow-hidden pointer-events-none z-0"
      >
        <div className="hm-anim-drift absolute -top-20 -left-16 h-64 w-64 sm:h-80 sm:w-80 rounded-full bg-[#9fe8cd]/70 dark:bg-[#235444]/35" />
        <div className="hm-anim-drift absolute top-28 -right-24 h-64 w-64 sm:h-80 sm:w-80 rounded-full bg-[#ffc2da]/70 dark:bg-[#5e2a42]/35" />
        <div className="hm-anim-drift absolute -bottom-24 left-1/4 h-72 w-72 sm:h-88 sm:w-88 rounded-full bg-[#d5c8ff]/70 dark:bg-[#3f3161]/35" />
      </div>

      {/* Header */}
      <header className="relative z-30 w-full max-w-7xl mx-auto px-4 sm:px-6 pt-3.5 pb-2 flex items-center justify-between gap-3">
        {/* Left Brand Mark */}
        <button
          type="button"
          onClick={pages.length > 0 ? handleClearChapter : undefined}
          className={`flex items-center gap-2.5 text-left shrink-0 ${
            pages.length > 0 ? "cursor-pointer" : "cursor-default"
          }`}
          title={pages.length > 0 ? "Return to Home" : undefined}
        >
          <img
            src="/logo-sticker.svg"
            alt=""
            aria-hidden="true"
            width={40}
            height={40}
            draggable={false}
            className="h-10 w-10 shrink-0 select-none drop-shadow-sm"
          />
          <div className="leading-tight">
            <span className="block text-lg sm:text-xl font-display font-bold tracking-tight">
              Himari
            </span>
            <span className="block text-[11px] font-bold text-[#6b5560] dark:text-[#c9b4bf]">
              {pages.length > 0
                ? `${pages.length} pages · ${sourceLanguage === "auto" ? "AUTO" : sourceLanguage.toUpperCase()} → ${targetLanguage.toUpperCase()}`
                : "manga, in your words"}
            </span>
          </div>
        </button>

        {/* Right Controls */}
        <div className="flex items-center gap-2.5 shrink-0">
          {pages.length > 0 && (
            <div className="hidden md:inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#fffaf1] dark:bg-[#2a1d24] hm-sk-sm text-xs font-bold whitespace-nowrap">
              <span
                className={`h-2.5 w-2.5 rounded-full border border-[#3a2430] ${
                  isTranslatingAny ? "bg-[#ffc93c] animate-pulse" : "bg-[#6be3b5]"
                }`}
              />
              <span className="tabular-nums">
                {translatedCount} of {pages.length} pages translated
              </span>
              <span className="hidden items-center gap-1.5 xl:inline-flex">
                <span className="opacity-40">·</span>
                <ChapterEtaHeadline
                  donePrefix
                  className="tabular-nums text-[#6b5560] dark:text-[#c9b4bf]"
                />
              </span>
            </div>
          )}

          <button
            onClick={handleToggleTheme}
            aria-label={isDarkMode ? "Switch to light mode" : "Switch to dark mode"}
            className="hm-btn h-10 w-10 rounded-full bg-[#fffaf1] dark:bg-[#2a1d24] text-[#3a2430] dark:text-[#fff3df] flex items-center justify-center cursor-pointer shrink-0"
          >
            {isDarkMode ? (
              <Sun className="h-4.5 w-4.5 text-[#ffc93c]" />
            ) : (
              <Moon className="h-4.5 w-4.5 text-[#3a2430]" />
            )}
          </button>

          <button
            onClick={() => {
              setIsPagesDrawerOpen(false);
              setIsControlDeskOpen((prev) => !prev);
            }}
            aria-expanded={isControlDeskOpen}
            aria-label="Toggle Control Desk"
            className="hm-btn h-10 px-3 sm:px-4 rounded-2xl bg-[#c9b8ff] text-[#3a2430] text-xs sm:text-sm font-display font-bold inline-flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap shrink-0"
          >
            <SlidersHorizontal className="h-4 w-4 shrink-0" />
            <span className="hidden sm:inline">Control Desk</span>
            {selectedBlock && (
              <span
                className="h-2 w-2 rounded-full bg-[#d63f1f] shrink-0"
                title="Bubble selected"
              />
            )}
          </button>
        </div>
      </header>

      <ServerBootBanner status={serverReadiness} />

      {/* Inline Export Error Banner if any */}
      {exportError && (
        <div className="relative z-20 max-w-3xl w-full mx-auto px-4 pt-2">
          <div className="flex items-center justify-between gap-3 bg-[#ff9a76] text-[#3a2430] hm-sk-sm px-4 py-2 rounded-2xl text-xs font-bold">
            <span className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0" />
              {exportError}
            </span>
            <button
              onClick={() => setExportError(null)}
              className="p-1 rounded-lg hover:bg-black/10 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Main Content */}
      <main className="relative z-10 flex-1 flex flex-col w-full max-w-7xl mx-auto px-4 sm:px-6 pt-3 pb-6 min-h-0">
        {pages.length === 0 ? (
          <div className="flex-1 flex items-center justify-center py-4 sm:py-8">
            <PageList
              pages={pages}
              activePageId={activePageId}
              onSelectPage={handleJumpToPage}
              onAddPages={handleAddPages}
              onRemovePage={handleRemovePage}
              onClearChapter={handleClearChapter}
              onFetchUrl={handleFetchUrl}
              isFetchingUrl={isFetchingUrl}
              sourceLanguage={sourceLanguage}
              onChangeSourceLanguage={handleChangeSourceLanguage}
              targetLanguage={targetLanguage}
              onChangeTargetLanguage={handleChangeTargetLanguage}
              serverReady={serverReadiness.ready}
              variant="onboarding"
            />
          </div>
        ) : (
          <>
            {/* Mobile Compact Zoom Slider + Status Pill (Matches Mobile · Reader) */}
            <div className="lg:hidden flex flex-col items-center gap-2.5 pb-4">
              <div className="w-full max-w-md flex items-center gap-3">
                <input
                  type="range"
                  aria-label="Page Zoom"
                  min="60"
                  max="150"
                  step="5"
                  value={zoom}
                  onChange={(e) => setZoom(parseInt(e.target.value))}
                  className="flex-1 hm-range"
                />
                <span className="text-xs font-mono tabular-nums font-bold px-2 py-0.5 rounded-full bg-[#fffaf1] dark:bg-[#2a1d24] border-2 border-[#3a2430] dark:border-[#f4dfca]">
                  {zoom}%
                </span>
              </div>
              <div className="w-full max-w-md">
                <LiveChapterEta />
              </div>
            </div>

            {/* 3-Column Desktop Reader Grid */}
            <div className="flex items-start gap-6 w-full min-h-0">
              {/* Desktop Left Page Rail ("Pages · N") */}
              <aside className="hidden lg:flex lg:flex-col w-[184px] xl:w-[200px] shrink-0 sticky top-5 max-h-[calc(100vh-44px)] space-y-2.5">
                <div className="flex items-center justify-between px-1">
                  <span className="text-xs font-display font-bold text-[#6b5560] dark:text-[#c9b4bf]">
                    Pages · {pages.length}
                  </span>
                  <button
                    onClick={() => setIsPagesDrawerOpen(true)}
                    className="hm-btn px-2 py-0.5 rounded-full bg-[#ffc93c] text-[#3a2430] text-[11px] font-display font-bold inline-flex items-center gap-0.5 cursor-pointer"
                    title="Add pages or paste link"
                  >
                    <Plus className="h-3 w-3" />
                    <span>Add</span>
                  </button>
                </div>

                <LiveChapterEta compact />

                <div className="flex-1 overflow-y-auto space-y-2 pr-1 pb-6">
                  {pages.map((p, idx) => {
                    const isActive = (activePage?.id || pages[0]?.id) === p.id;
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => handleJumpToPage(p.id)}
                        className={`w-full text-left flex items-center gap-2.5 p-2 rounded-2xl border-[2.5px] border-[#3a2430] dark:border-[#f4dfca] transition-all cursor-pointer ${
                          isActive
                            ? "bg-[#ffc93c] text-[#3a2430] shadow-[3px_3px_0_#3a2430]"
                            : "bg-[#fffaf1] dark:bg-[#2a1d24] text-[#3a2430] dark:text-[#fff3df] hover:bg-[#ffeccb] dark:hover:bg-[#35252e]"
                        }`}
                      >
                        <div className="h-10 w-8 rounded-lg overflow-hidden border-2 border-[#3a2430] bg-white shrink-0">
                          <img
                            src={p.url}
                            alt=""
                            loading="lazy"
                            className="w-full h-full object-cover"
                            referrerPolicy="no-referrer"
                          />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="font-display font-bold text-sm leading-tight tabular-nums flex items-center gap-1">
                            <span>{idx + 1}</span>
                            {p.isTranslating && (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            )}
                            {p.isTranslated && !p.isTranslating && (
                              <Check className="h-3 w-3" />
                            )}
                          </div>
                          <div
                            className={`text-[11px] font-bold truncate ${
                              isActive
                                ? "text-[#3a2430]/80"
                                : "text-[#6b5560] dark:text-[#c9b4bf]"
                            }`}
                          >
                            <PageEtaLabel
                              pageId={p.id}
                              fallback={
                                p.isTranslating
                                  ? "Translating..."
                                  : p.isTranslated
                                    ? "Translated"
                                    : p.error
                                      ? "Error · Retry"
                                      : "Ready"
                              }
                            />
                          </div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </aside>

              {/* Center Continuous Manga Stream */}
              <div className="flex-1 min-w-0">
                <Reader
                  pages={pages}
                  activePageId={activePageId}
                  onActivePageChange={setActivePageId}
                  scrollToRequest={scrollToRequest}
                  selectedBlockRef={selectedBlockRef}
                  onSelectBlock={setSelectedBlockRef}
                  fontSizeScale={fontSizeScale}
                  eraserPadding={eraserPadding}
                  fontFamily={fontFamily}
                  zoom={zoom}
                  onRetryPage={handleRetrySinglePage}
                  onOpenControlDesk={() => setIsControlDeskOpen(true)}
                />
              </div>

              {/* Desktop Right Persistent / Collapsible Control Desk Card */}
              {showDesktopSidebarDesk && (
                <aside className="hidden lg:block w-[330px] xl:w-[360px] shrink-0 sticky top-5">
                  <ControlDeskMenu
                    isOpen={true}
                    mode="sidebar"
                    onClose={() => setIsControlDeskOpen(false)}
                    page={editingPage}
                    totalPages={pages.length}
                    isTranslatingAny={isTranslatingAny}
                    allTranslated={allTranslated}
                    selectedBlock={selectedBlock}
                    onUpdateBlock={handleUpdateBlock}
                    onDeleteBlock={handleDeleteBlock}
                    onAddBlock={handleAddBlock}
                    sourceLanguage={sourceLanguage}
                    onChangeSourceLanguage={handleChangeSourceLanguage}
                    targetLanguage={targetLanguage}
                    onChangeTargetLanguage={handleChangeTargetLanguage}
                    onTriggerTranslationAll={() => handleTriggerTranslationAll()}
                    fontSizeScale={fontSizeScale}
                    onChangeFontSizeScale={setFontSizeScale}
                    eraserPadding={eraserPadding}
                    onChangeEraserPadding={setEraserPadding}
                    fontFamily={fontFamily}
                    onChangeFontFamily={setFontFamily}
                    onDownloadPage={handleDownloadPage}
                    isDownloading={isDownloading}
                  />
                </aside>
              )}
            </div>
          </>
        )}
      </main>

      {/* Mobile / Home Modal Control Desk */}
      {showModalDesk && (
        <ControlDeskMenu
          isOpen={true}
          mode="modal"
          onClose={() => setIsControlDeskOpen(false)}
          page={editingPage}
          totalPages={pages.length}
          isTranslatingAny={isTranslatingAny}
          allTranslated={allTranslated}
          selectedBlock={selectedBlock}
          onUpdateBlock={handleUpdateBlock}
          onDeleteBlock={handleDeleteBlock}
          onAddBlock={handleAddBlock}
          sourceLanguage={sourceLanguage}
          onChangeSourceLanguage={handleChangeSourceLanguage}
          targetLanguage={targetLanguage}
          onChangeTargetLanguage={handleChangeTargetLanguage}
          onTriggerTranslationAll={() => handleTriggerTranslationAll()}
          fontSizeScale={fontSizeScale}
          onChangeFontSizeScale={setFontSizeScale}
          eraserPadding={eraserPadding}
          onChangeEraserPadding={setEraserPadding}
          fontFamily={fontFamily}
          onChangeFontFamily={setFontFamily}
          onDownloadPage={handleDownloadPage}
          isDownloading={isDownloading}
        />
      )}

      {/* Pages & Link Drawer */}
      {pages.length > 0 && isPagesDrawerOpen && (
        <>
          <div
            onClick={() => setIsPagesDrawerOpen(false)}
            aria-hidden="true"
            className="fixed inset-0 z-40 bg-[#3a2430]/35 backdrop-blur-[2px]"
          />
          <div className="fixed inset-x-3 bottom-20 sm:left-1/2 sm:-translate-x-1/2 sm:w-full sm:max-w-lg max-h-[75dvh] z-50 rounded-[26px] overflow-hidden hm-sk-lg flex flex-col bg-[#fffaf1] dark:bg-[#2a1d24]">
            <PageList
              pages={pages}
              activePageId={activePageId}
              onSelectPage={handleJumpToPage}
              onAddPages={handleAddPages}
              onRemovePage={handleRemovePage}
              onClearChapter={handleClearChapter}
              onFetchUrl={handleFetchUrl}
              isFetchingUrl={isFetchingUrl}
              sourceLanguage={sourceLanguage}
              onChangeSourceLanguage={handleChangeSourceLanguage}
              targetLanguage={targetLanguage}
              onChangeTargetLanguage={handleChangeTargetLanguage}
              serverReady={serverReadiness.ready}
              variant="drawer"
              onCloseDrawer={() => setIsPagesDrawerOpen(false)}
            />
          </div>
        </>
      )}

      {/* Floating Bottom Action Dock (matches Desktop · Reader & Mobile · Reader) */}
      {pages.length > 0 && (
        <nav
          aria-label="Reader Actions Dock"
          className="fixed bottom-3 sm:bottom-5 left-1/2 -translate-x-1/2 z-30 bg-[#fffaf1] dark:bg-[#2a1d24] hm-sk rounded-full p-1.5 flex items-center gap-1.5 sm:gap-2 select-none max-w-[calc(100vw-20px)]"
        >
          {/* Yellow Page Counter & Prev/Next Capsule */}
          <div className="flex items-center bg-[#ffc93c] text-[#3a2430] border-2 border-[#3a2430] rounded-full px-1 py-0.5 shrink-0">
            <button
              onClick={handleJumpPrev}
              disabled={activePageIndex <= 0}
              aria-label="Previous Page"
              className="h-9 w-8 flex items-center justify-center rounded-full hover:bg-black/10 disabled:opacity-35 cursor-pointer"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <button
              onClick={() => {
                if (!isDesktop) setIsControlDeskOpen(false);
                setIsPagesDrawerOpen((prev) => !prev);
              }}
              className="px-1.5 font-display font-bold text-xs sm:text-sm tabular-nums whitespace-nowrap cursor-pointer"
              title="Open Pages List"
            >
              {Math.max(1, activePageIndex + 1)} / {pages.length}
            </button>
            <button
              onClick={handleJumpNext}
              disabled={activePageIndex >= pages.length - 1}
              aria-label="Next Page"
              className="h-9 w-8 flex items-center justify-center rounded-full hover:bg-black/10 disabled:opacity-35 cursor-pointer"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>

          {/* Mint Re-Translate All CTA */}
          <button
            onClick={() => handleTriggerTranslationAll()}
            disabled={isTranslatingAny || !serverReadiness.ready}
            className="hm-btn min-h-[42px] px-3.5 sm:px-4 rounded-full bg-[#6be3b5] text-[#3a2430] text-xs sm:text-sm font-display font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap disabled:opacity-70"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${
                isTranslatingAny || !serverReadiness.ready ? "animate-spin" : ""
              }`}
            />
            <span>
              {!serverReadiness.ready ? (
                "Waking up..."
              ) : isTranslatingAny ? (
                <>
                  Translating · <ChapterEtaHeadline stripLeft />
                </>
              ) : allTranslated ? (
                "Re-Translate"
              ) : (
                "Translate All"
              )}
            </span>
          </button>

          {/* Peach Save PNG (Desktop/Tablet) */}
          <button
            onClick={handleDownloadPage}
            disabled={!activePage?.isTranslated || isDownloading}
            aria-label="Save Translated Page PNG"
            className={`hidden sm:inline-flex hm-btn min-h-[42px] px-3.5 rounded-full text-xs sm:text-sm font-display font-bold items-center justify-center gap-1.5 whitespace-nowrap shrink-0 ${
              !activePage?.isTranslated
                ? "bg-[#e9dfd0] dark:bg-[#35252e] text-[#8d7983] cursor-not-allowed"
                : "bg-[#ff9a76] text-[#3a2430] cursor-pointer"
            }`}
          >
            {isDownloading ? (
              <RefreshCw className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Download className="h-3.5 w-3.5" />
            )}
            <span>Save PNG</span>
          </button>

          {/* Lavender Pages Drawer Trigger (Mobile) */}
          <button
            onClick={() => {
              setIsControlDeskOpen(false);
              setIsPagesDrawerOpen((prev) => !prev);
            }}
            aria-label="Open Pages Drawer"
            className="lg:hidden hm-btn h-[42px] w-[42px] rounded-full bg-[#c9b8ff] text-[#3a2430] flex items-center justify-center cursor-pointer shrink-0"
          >
            <Layers className="h-4 w-4" />
          </button>
        </nav>
      )}
      </div>
    </TranslationEtaProvider>
  );
}
