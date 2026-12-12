import React, { useState, useEffect, useLayoutEffect, useRef } from "react";
import { MangaPage, TextBlock } from "../types";
import {
  resolveDialogueFont,
  isComplexScript,
  isRtlText,
  resolveDialogueWeight,
  baseFontPxForBlock,
} from "../lib/typography";
import { PageTranslationStatusText } from "./ChapterEta";
import {
  Loader2,
  Info,
  AlertTriangle,
  Edit2,
  SlidersHorizontal,
} from "lucide-react";

export interface SelectedBlockRef {
  pageId: string;
  blockId: string;
}

interface ReaderProps {
  pages: MangaPage[];
  activePageId: string | null;
  onActivePageChange: (pageId: string) => void;
  scrollToRequest: { pageId: string; nonce: number } | null;
  selectedBlockRef: SelectedBlockRef | null;
  onSelectBlock: (selection: SelectedBlockRef | null) => void;
  fontSizeScale: number;
  eraserPadding: number;
  fontFamily: string;
  zoom: number;
  onRetryPage: (pageId: string) => void;
  onOpenControlDesk: () => void;
}

interface BubbleTextOverlayProps {
  block: TextBlock;
  isSelected: boolean;
  fontSizeScale: number;
  fontFamily: string;
  onSelect: () => void;
}

const BubbleTextOverlay: React.FC<BubbleTextOverlayProps> = ({
  block,
  isSelected,
  fontSizeScale,
  fontFamily,
  onSelect,
}) => {
  const boxRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const [fittedSize, setFittedSize] = useState<number>(13);

  const ymin = block.boundingBox[0] / 10;
  const xmin = block.boundingBox[1] / 10;
  const heightPercent = Math.max(0.1, (block.boundingBox[2] - block.boundingBox[0]) / 10);
  const widthPercent = Math.max(0.1, (block.boundingBox[3] - block.boundingBox[1]) / 10);

  const resolvedFontFamily = resolveDialogueFont(block.translatedText, fontFamily);
  const complexScript = isComplexScript(block.translatedText);
  const rtl = isRtlText(block.translatedText);
  const resolvedLineHeight =
    typeof block.lineHeight === "number" && block.lineHeight > 0
      ? block.lineHeight
      : complexScript
        ? 1.32
        : 1.18;
  const resolvedWeight = resolveDialogueWeight(block);

  useLayoutEffect(() => {
    const container = boxRef.current;
    const span = textRef.current;
    if (!container || !span) return;

    let disposed = false;
    let rafA = 0;
    let rafB = 0;
    let settleTimers: number[] = [];

    const fitText = () => {
      if (container.clientWidth <= 4 || container.clientHeight <= 4) return;

      // The server measures the original lettering as a fraction of the page
      // height. Reconstruct that exact size at the current rendered scale.
      const imageHeightPx = container.clientHeight / Math.max(0.001, heightPercent / 100);
      const baseSize = baseFontPxForBlock(
        block,
        imageHeightPx,
        container.clientWidth,
        container.clientHeight,
        fontSizeScale
      );

      const maxW = Math.max(8, container.clientWidth * 0.88);
      const maxH = Math.max(8, container.clientHeight * 0.88);

      span.style.fontFamily = resolvedFontFamily;
      span.style.fontWeight = String(resolvedWeight);
      span.style.lineHeight = String(resolvedLineHeight);
      span.style.writingMode =
        block.orientation === "vertical" ? "vertical-rl" : "horizontal-tb";
      span.style.textOrientation = block.orientation === "vertical" ? "upright" : "mixed";

      if (block.orientation === "vertical") {
        span.style.width = `${maxW}px`;
        span.style.height = `${maxH}px`;
        span.style.maxWidth = `${maxW}px`;
        span.style.maxHeight = `${maxH}px`;
      } else {
        span.style.width = `${maxW}px`;
        span.style.height = "auto";
        span.style.maxWidth = `${maxW}px`;
        span.style.maxHeight = "none";
      }

      const fits = (size: number) => {
        span.style.fontSize = `${size}px`;
        return span.scrollWidth <= maxW + 1 && span.scrollHeight <= maxH + 1;
      };

      if (fits(baseSize)) {
        span.style.fontSize = `${baseSize}px`;
        setFittedSize(baseSize);
        return;
      }

      let lo = Math.max(3, baseSize * 0.18);
      let hi = baseSize;
      let best = lo;

      for (let i = 0; i < 14; i++) {
        const mid = (lo + hi) / 2;
        if (fits(mid)) {
          best = mid;
          lo = mid;
        } else {
          hi = mid;
        }
      }

      span.style.fontSize = `${best}px`;
      setFittedSize(best);
    };

    const clearScheduledFits = () => {
      if (rafA) cancelAnimationFrame(rafA);
      if (rafB) cancelAnimationFrame(rafB);
      rafA = 0;
      rafB = 0;
      for (const timer of settleTimers) window.clearTimeout(timer);
      settleTimers = [];
    };

    // A layout effect or ResizeObserver can fire while the page image is still
    // decoding, webfonts are swapping in, or a responsive panel is moving.
    // Fitting once at that moment can leave the translated text overflowing,
    // so retry through the whole settling window and let the last stable
    // layout win.
    const scheduleFit = () => {
      if (disposed) return;
      clearScheduledFits();
      rafA = window.requestAnimationFrame(() => {
        rafB = window.requestAnimationFrame(() => {
          if (!disposed) fitText();
        });
      });
      for (const delay of [120, 350, 800, 1600, 3200]) {
        settleTimers.push(
          window.setTimeout(() => {
            if (!disposed) fitText();
          }, delay)
        );
      }
    };

    fitText();
    scheduleFit();

    const observer = new ResizeObserver(() => scheduleFit());
    observer.observe(container);
    // Font swaps change the span's laid-out height without changing the
    // bubble box, so watch the text itself as well.
    observer.observe(span);

    // Re-fit once webfonts finish loading: measuring with a fallback font can
    // otherwise leave the final text slightly too large or too small.
    const onFontsLoaded = () => {
      if (disposed) return;
      fitText();
      scheduleFit();
    };
    document.fonts?.ready.then(onFontsLoaded).catch(() => {});
    document.fonts?.addEventListener?.("loadingdone", onFontsLoaded);

    return () => {
      disposed = true;
      clearScheduledFits();
      observer.disconnect();
      document.fonts?.removeEventListener?.("loadingdone", onFontsLoaded);
    };
  }, [
    block.translatedText,
    block.boundingBox,
    block.orientation,
    block.fontSize,
    block.lineHeight,
    block.fontWeight,
    fontSizeScale,
    resolvedFontFamily,
    resolvedWeight,
    resolvedLineHeight,
    heightPercent,
    complexScript,
  ]);

  const ringColor =
    block.backgroundColor === "black" ? "ring-[#ffc93c]" : "ring-[#6be3b5]";

  return (
    <div
      ref={boxRef}
      onClick={(e) => {
        e.stopPropagation();
        onSelect();
      }}
      style={{
        position: "absolute",
        top: `${ymin}%`,
        left: `${xmin}%`,
        width: `${widthPercent}%`,
        height: `${heightPercent}%`,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        boxSizing: "border-box",
        color: block.textColor === "white" ? "#ffffff" : "#000000",
        textAlign: "center",
        direction: rtl ? "rtl" : "ltr",
        zIndex: isSelected ? 30 : 20,
      }}
      className={`select-none cursor-pointer rounded-md transition-all duration-150 group ${
        isSelected
          ? `ring-3 ${ringColor} shadow-md bg-[#6be3b5]/15`
          : "hover:ring-2 hover:ring-[#ffc93c] hover:bg-black/5"
      }`}
    >
      <span
        ref={textRef}
        style={{
          fontSize: `${fittedSize}px`,
          display: "block",
          lineHeight: resolvedLineHeight,
          fontFamily: resolvedFontFamily,
          fontWeight: resolvedWeight,
          overflowWrap: "anywhere",
          wordBreak: "normal",
        }}
      >
        {block.translatedText}
      </span>

      {/* Desktop Hover Tooltip */}
      <div className="absolute hidden md:group-hover:flex flex-col gap-1 bottom-full left-1/2 -translate-x-1/2 mb-2 bg-[#3a2430] text-[#fff3df] text-xs px-3 py-2 rounded-xl border-2 border-[#fffaf1] shadow-[3px_3px_0_#3a2430] z-40 max-w-xs text-left pointer-events-none">
        <p className="font-bold text-[11px] text-[#ffc93c] flex items-center gap-1 border-b border-[#fff3df]/20 pb-1">
          <Info className="h-3 w-3" /> Original
        </p>
        <p className="italic">{block.originalText || "(Dialogue)"}</p>
        <p className="text-[11px] text-[#6be3b5] flex items-center gap-1 mt-0.5 font-bold">
          <Edit2 className="h-3 w-3" /> Tap to edit in Control Desk
        </p>
      </div>
    </div>
  );
};

export default function Reader({
  pages,
  activePageId,
  onActivePageChange,
  scrollToRequest,
  selectedBlockRef,
  onSelectBlock,
  fontSizeScale,
  eraserPadding,
  fontFamily,
  zoom,
  onRetryPage,
  onOpenControlDesk,
}: ReaderProps) {
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const pageRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const isProgrammaticScrollRef = useRef(false);

  // Smoothly scroll to a specific page when requested from rail or bottom dock
  useEffect(() => {
    if (!scrollToRequest) return;
    const targetEl = pageRefs.current.get(scrollToRequest.pageId);
    if (!targetEl) return;

    isProgrammaticScrollRef.current = true;
    targetEl.scrollIntoView({ behavior: "smooth", block: "start" });
    const timer = window.setTimeout(() => {
      isProgrammaticScrollRef.current = false;
    }, 650);
    return () => window.clearTimeout(timer);
  }, [scrollToRequest]);

  // Continuously track active page in view on scroll
  useEffect(() => {
    const syncActivePageOnScroll = () => {
      if (isProgrammaticScrollRef.current || pages.length === 0) return;

      const viewportMid = window.innerHeight * 0.42;
      let bestPageId: string | null = null;
      let bestDistance = Infinity;

      for (const page of pages) {
        const el = pageRefs.current.get(page.id);
        if (!el) continue;
        const rect = el.getBoundingClientRect();

        if (rect.top <= viewportMid && rect.bottom >= viewportMid) {
          bestPageId = page.id;
          break;
        }

        const dist =
          rect.top > viewportMid
            ? rect.top - viewportMid
            : viewportMid - rect.bottom;
        if (dist < bestDistance) {
          bestDistance = dist;
          bestPageId = page.id;
        }
      }

      if (bestPageId && bestPageId !== activePageId) {
        onActivePageChange(bestPageId);
      }
    };

    window.addEventListener("scroll", syncActivePageOnScroll, { passive: true });
    return () => window.removeEventListener("scroll", syncActivePageOnScroll);
  }, [pages, activePageId, onActivePageChange]);

  return (
    <div
      ref={scrollContainerRef}
      onClick={() => onSelectBlock(null)}
      className="relative flex-1 w-full pb-28 flex flex-col items-center min-h-0"
    >
      {/* Continuous All-Page Vertical Stream */}
      <div
        style={{ width: `${Math.min(100, zoom)}%`, maxWidth: `${Math.round(780 * (zoom / 100))}px` }}
        className="w-full flex flex-col items-center gap-4 sm:gap-5 transition-all duration-150"
      >
        {pages.map((page, pageIdx) => {
          const renderableBlocks = (page.textBlocks || []).filter(
            (block) =>
              block.translationStatus !== "failed" &&
              block.translationStatus !== "same"
          );
          return (
          <div
            key={page.id}
            data-page-id={page.id}
            ref={(el) => {
              if (el) {
                pageRefs.current.set(page.id, el);
              } else {
                pageRefs.current.delete(page.id);
              }
            }}
            className="relative w-full scroll-mt-20 bg-white hm-sk-lg rounded-[24px] overflow-hidden"
          >
            <img
              src={page.url}
              alt={page.name}
              loading="lazy"
              className="w-full h-auto block select-none pointer-events-none"
              referrerPolicy="no-referrer"
            />

            {/* Translation Interactive Overlay */}
            {page.isTranslated && renderableBlocks.length > 0 && (
              <div className="absolute inset-0 z-10 w-full h-full">
                {/* Step 1: Background Erase Overlays */}
                {renderableBlocks.map((block) => {
                  const eBox = block.eraserBox || block.boundingBox;
                  const ymin = eBox[0] / 10;
                  const xmin = eBox[1] / 10;
                  const height = (eBox[2] - eBox[0]) / 10;
                  const width = (eBox[3] - eBox[1]) / 10;

                  const scale = 1 + eraserPadding / 100;

                  const bubbleFill =
                    block.backgroundColor === "transparent"
                      ? "rgba(255, 255, 255, 0.4)"
                      : block.backgroundColorHex ||
                        (block.backgroundColor === "black" ? "#000000" : "#ffffff");

                  const bgStyle: React.CSSProperties = {
                    position: "absolute",
                    top: `${ymin}%`,
                    left: `${xmin}%`,
                    width: `${width}%`,
                    height: `${height}%`,
                    transform: `scale(${scale})`,
                    transformOrigin: "center",
                    pointerEvents: "none",
                    transition: "background-color 0.2s, transform 0.2s",
                    backgroundColor: bubbleFill,
                  };

                  if (block.backgroundColor === "transparent") {
                    bgStyle.backdropFilter = "blur(3px)";
                  }

                  if (block.textType === "speech") {
                    bgStyle.borderRadius = "22%";
                  } else if (block.textType === "narration") {
                    bgStyle.borderRadius = "4px";
                  } else {
                    bgStyle.borderRadius = "2px";
                  }

                  return <div key={`erase-${block.id}`} style={bgStyle} />;
                })}

                {/* Step 2: Typeset Text Overlay */}
                {renderableBlocks.map((block) => (
                  <BubbleTextOverlay
                    key={`text-${block.id}`}
                    block={block}
                    isSelected={
                      selectedBlockRef?.pageId === page.id &&
                      selectedBlockRef?.blockId === block.id
                    }
                    fontSizeScale={fontSizeScale}
                    fontFamily={fontFamily}
                    onSelect={() =>
                      onSelectBlock({ pageId: page.id, blockId: block.id })
                    }
                  />
                ))}
              </div>
            )}

            {/* Non-blocking Live Translating Status Pill */}
            {page.isTranslating && (
              <div className="absolute top-3 left-1/2 -translate-x-1/2 z-30 inline-flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#ffc93c] border-2 border-[#3a2430] shadow-[3px_3px_0_#3a2430] text-xs font-display font-bold text-[#3a2430] select-none whitespace-nowrap">
                <Loader2 className="h-3.5 w-3.5 animate-spin shrink-0" />
                <span>
                  <PageTranslationStatusText
                    pageId={page.id}
                    pageNumber={pageIdx + 1}
                  />
                </span>
              </div>
            )}

            {/* Per-Page Warning (some bubbles kept in original language) */}
            {page.translationWarnings && !page.isTranslating && (
              <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-30 flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#ffc93c] border-2 border-[#3a2430] shadow-[3px_3px_0_#3a2430] text-[11px] font-bold text-[#3a2430]">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                <span className="max-w-[260px] truncate">
                  {page.translationWarnings}
                </span>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    onRetryPage(page.id);
                  }}
                  className="px-2 py-0.5 rounded-full bg-[#fffaf1] border border-[#3a2430] font-display font-bold cursor-pointer whitespace-nowrap"
                >
                  Retry
                </button>
              </div>
            )}

            {/* Per-Page Error Banner */}
            {page.error && !page.isTranslating && (
              <div className="absolute top-3 left-1/2 -translate-x-1/2 z-30 flex items-center gap-2 px-3.5 py-1.5 rounded-full bg-[#ff9a76] border-2 border-[#3a2430] shadow-[3px_3px_0_#3a2430] text-xs font-bold text-[#3a2430]">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span className="max-w-[190px] truncate">
                  Page {pageIdx + 1}: {page.error}
                </span>
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    onRetryPage(page.id);
                  }}
                  className="px-2.5 py-0.5 rounded-full bg-[#ffc93c] border border-[#3a2430] font-display font-bold cursor-pointer whitespace-nowrap"
                >
                  Retry
                </button>
              </div>
            )}
          </div>
          );
        })}
      </div>

      {/* Selected Bubble Quick Edit Chip on Mobile */}
      {selectedBlockRef && (
        <div
          onClick={(e) => e.stopPropagation()}
          className="lg:hidden fixed bottom-20 left-1/2 -translate-x-1/2 z-30 flex items-center gap-2.5 bg-[#3a2430] text-[#fff3df] border-2 border-[#fffaf1] px-4 py-1.5 rounded-full shadow-[3px_3px_0_#3a2430] text-xs font-bold whitespace-nowrap"
        >
          <span>Bubble selected</span>
          <button
            onClick={onOpenControlDesk}
            className="inline-flex items-center gap-1 px-3 py-1 rounded-full bg-[#c9b8ff] border border-[#3a2430] text-[#3a2430] text-xs font-display font-bold cursor-pointer"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span>Edit</span>
          </button>
        </div>
      )}
    </div>
  );
}
