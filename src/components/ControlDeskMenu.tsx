import { useState, useEffect } from "react";
import { MangaPage, TextBlock, TARGET_LANGUAGES, SOURCE_LANGUAGES } from "../types";
import { LiveChapterEta } from "./ChapterEta";
import {
  SlidersHorizontal,
  Download,
  RefreshCw,
  Trash2,
  X,
  Plus,
  MessageSquare,
  ArrowRight,
  ArrowLeftRight,
} from "lucide-react";

interface ControlDeskMenuProps {
  isOpen: boolean;
  mode?: "modal" | "sidebar";
  onClose: () => void;
  page: MangaPage | null;
  totalPages: number;
  isTranslatingAny: boolean;
  allTranslated: boolean;
  selectedBlock: TextBlock | null;
  onUpdateBlock: (blockId: string, updatedFields: Partial<TextBlock>) => void;
  onDeleteBlock: (blockId: string) => void;
  onAddBlock: () => void;
  sourceLanguage: string;
  onChangeSourceLanguage: (lang: string) => void;
  targetLanguage: string;
  onChangeTargetLanguage: (lang: string) => void;
  onTriggerTranslationAll: () => void;
  fontSizeScale: number;
  onChangeFontSizeScale: (scale: number) => void;
  eraserPadding: number;
  onChangeEraserPadding: (padding: number) => void;
  fontFamily: string;
  onChangeFontFamily: (font: string) => void;
  onDownloadPage: () => void;
  isDownloading: boolean;
}

const FONT_OPTIONS = [
  { code: "sans", name: "Modern Sans", tag: "Aa" },
  { code: "manga", name: "Impact SFX", tag: "Aa" },
  { code: "comic", name: "Classic Comic", tag: "Aa" },
  { code: "serif", name: "Refined Serif", tag: "Aa" },
];

const TEXT_SWATCHES: Array<{
  label: string;
  textColor: "black" | "white";
  dotHex: string;
}> = [
  { label: "Ink Black", textColor: "black", dotHex: "#3a2430" },
  { label: "Pure White", textColor: "white", dotHex: "#ffffff" },
];

const BG_SWATCHES: Array<{
  code: TextBlock["backgroundColor"];
  label: string;
  hex: string;
  dotHex: string;
}> = [
  { code: "white", label: "White", hex: "#ffffff", dotHex: "#ffffff" },
  { code: "black", label: "Black", hex: "#000000", dotHex: "#1c1317" },
  { code: "colored", label: "Cream", hex: "#ffeccb", dotHex: "#ffeccb" },
  { code: "transparent", label: "Blur", hex: "", dotHex: "#7cc8ff" },
];

export default function ControlDeskMenu({
  isOpen,
  mode = "modal",
  onClose,
  page,
  totalPages,
  isTranslatingAny,
  allTranslated,
  selectedBlock,
  onUpdateBlock,
  onDeleteBlock,
  onAddBlock,
  sourceLanguage,
  onChangeSourceLanguage,
  targetLanguage,
  onChangeTargetLanguage,
  onTriggerTranslationAll,
  fontSizeScale,
  onChangeFontSizeScale,
  eraserPadding,
  onChangeEraserPadding,
  fontFamily,
  onChangeFontFamily,
  onDownloadPage,
  isDownloading,
}: ControlDeskMenuProps) {
  const [editedText, setEditedText] = useState("");

  useEffect(() => {
    if (selectedBlock) {
      setEditedText(selectedBlock.translatedText);
    } else {
      setEditedText("");
    }
  }, [selectedBlock?.id, selectedBlock?.translatedText]);

  useEffect(() => {
    if (!isOpen || mode !== "modal") return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [isOpen, mode, onClose]);

  if (!isOpen) return null;

  const handleTextChange = (val: string) => {
    setEditedText(val);
    if (selectedBlock) {
      onUpdateBlock(selectedBlock.id, { translatedText: val });
    }
  };

  const panelCard = (
    <div
      role={mode === "modal" ? "dialog" : "complementary"}
      aria-label="Control Desk"
      className={`flex flex-col bg-[#fffaf1] dark:bg-[#2a1d24] text-[#3a2430] dark:text-[#fff3df] hm-sk-lg rounded-[26px] overflow-hidden select-none ${
        mode === "sidebar"
          ? "w-full max-h-[calc(100vh-100px)]"
          : "w-full max-w-[410px] max-h-[calc(100dvh-32px)]"
      }`}
    >
      {/* Header */}
      <div className="flex items-center justify-between px-4 sm:px-5 py-3.5 border-b-[2.5px] border-[#3a2430] dark:border-[#f4dfca] bg-[#fffaf1] dark:bg-[#2a1d24] shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <span className="h-9 w-9 rounded-xl bg-[#c9b8ff] text-[#3a2430] border-[2.5px] border-[#3a2430] shadow-[2px_2px_0_#3a2430] flex items-center justify-center shrink-0">
            <SlidersHorizontal className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <h3 className="text-base font-bold font-display leading-tight truncate">
              Control Desk
            </h3>
            <p className="text-[11px] font-bold text-[#6b5560] dark:text-[#c9b4bf] truncate">
              Typesetting, bubbles &amp; export
            </p>
          </div>
        </div>

        <button
          onClick={onClose}
          aria-label="Close Control Desk"
          className="hm-btn h-9 w-9 rounded-full bg-white dark:bg-[#1e141a] text-[#3a2430] dark:text-[#fff3df] flex items-center justify-center cursor-pointer shrink-0"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 overflow-y-auto px-4 sm:px-5 py-4 space-y-4">
        {/* 1. Languages */}
        <div className="space-y-2.5">
          <div className="flex items-center gap-2">
            <span className="h-6 w-6 rounded-full bg-[#7cc8ff] text-[#3a2430] border-2 border-[#3a2430] font-display font-bold text-xs flex items-center justify-center shrink-0">
              1
            </span>
            <span className="text-sm font-bold font-display">Languages</span>
          </div>

          <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-1.5">
            <select
              aria-label="Source Language"
              value={sourceLanguage}
              onChange={(e) => onChangeSourceLanguage(e.target.value)}
              className="w-full min-h-[40px] text-xs font-bold border-2 border-[#3a2430] dark:border-[#f4dfca] bg-[#dff1ff] dark:bg-[#233748] text-[#3a2430] dark:text-[#fff3df] rounded-xl px-2.5 py-1.5 focus:outline-none cursor-pointer truncate"
            >
              {SOURCE_LANGUAGES.map((lang) => (
                <option key={lang.code} value={lang.code}>
                  {lang.code === "auto" ? "Auto-Detect" : lang.name}
                </option>
              ))}
            </select>

            <ArrowRight className="h-3.5 w-3.5 text-[#3a2430] dark:text-[#fff3df] shrink-0" />

            <select
              aria-label="Target Language"
              value={targetLanguage}
              onChange={(e) => onChangeTargetLanguage(e.target.value)}
              className="w-full min-h-[40px] text-xs font-bold border-2 border-[#3a2430] dark:border-[#f4dfca] bg-[#ffe1ec] dark:bg-[#462535] text-[#3a2430] dark:text-[#fff3df] rounded-xl px-2.5 py-1.5 focus:outline-none cursor-pointer truncate"
            >
              {TARGET_LANGUAGES.map((lang) => (
                <option key={lang.code} value={lang.code}>
                  {lang.name}
                </option>
              ))}
            </select>
          </div>

          <button
            onClick={() => {
              onTriggerTranslationAll();
              if (mode === "modal") onClose();
            }}
            disabled={totalPages === 0 || isTranslatingAny}
            className={`hm-btn w-full min-h-[42px] py-2 px-4 rounded-2xl font-display font-bold text-xs sm:text-sm flex items-center justify-center gap-2 whitespace-nowrap ${
              totalPages === 0
                ? "bg-[#e9dfd0] dark:bg-[#35252e] text-[#8d7983] cursor-not-allowed"
                : "bg-[#6be3b5] text-[#3a2430] cursor-pointer"
            }`}
          >
            <RefreshCw className={`h-4 w-4 ${isTranslatingAny ? "animate-spin" : ""}`} />
            <span>
              {isTranslatingAny
                ? "Translating All Pages..."
                : allTranslated
                  ? "Re-Translate All Pages"
                  : `Translate All Pages (${totalPages})`}
            </span>
          </button>

          <LiveChapterEta />
        </div>

        <hr className="border-t-2 border-dashed border-[#3a2430]/20 dark:border-[#f4dfca]/20" />

        {/* 2. Typesetting */}
        <div className="space-y-3">
          <div className="flex items-center gap-2">
            <span className="h-6 w-6 rounded-full bg-[#ffc93c] text-[#3a2430] border-2 border-[#3a2430] font-display font-bold text-xs flex items-center justify-center shrink-0">
              2
            </span>
            <span className="text-sm font-bold font-display">Typesetting</span>
          </div>

          <div className="space-y-1.5">
            <div className="flex justify-between items-center text-xs">
              <span className="font-bold text-[#6b5560] dark:text-[#c9b4bf]">
                Text scale
              </span>
              <span className="px-2 py-0.5 rounded-full bg-[#ffc93c] text-[#3a2430] border-2 border-[#3a2430] font-mono tabular-nums font-bold text-[11px]">
                {Math.round(fontSizeScale * 100)}%
              </span>
            </div>
            <input
              type="range"
              aria-label="Text Scale"
              min="0.5"
              max="1.5"
              step="0.05"
              value={fontSizeScale}
              onChange={(e) => onChangeFontSizeScale(parseFloat(e.target.value))}
              className="w-full hm-range"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex justify-between items-center text-xs">
              <span className="font-bold text-[#6b5560] dark:text-[#c9b4bf]">
                Bubble eraser margin
              </span>
              <span className="px-2 py-0.5 rounded-full bg-[#ffd6c4] text-[#3a2430] border-2 border-[#3a2430] font-mono tabular-nums font-bold text-[11px]">
                +{eraserPadding}%
              </span>
            </div>
            <input
              type="range"
              aria-label="Bubble Eraser Margin"
              min="0"
              max="40"
              step="2"
              value={eraserPadding}
              onChange={(e) => onChangeEraserPadding(parseInt(e.target.value))}
              className="w-full hm-range"
            />
          </div>
        </div>

        <hr className="border-t-2 border-dashed border-[#3a2430]/20 dark:border-[#f4dfca]/20" />

        {/* 3. Dialogue font */}
        <div className="space-y-2.5">
          <div className="flex items-center gap-2">
            <span className="h-6 w-6 rounded-full bg-[#ff9ec7] text-[#3a2430] border-2 border-[#3a2430] font-display font-bold text-xs flex items-center justify-center shrink-0">
              3
            </span>
            <span className="text-sm font-bold font-display">Dialogue font</span>
          </div>

          <div className="grid grid-cols-2 gap-2">
            {FONT_OPTIONS.map((font) => {
              const active = fontFamily === font.code;
              return (
                <button
                  key={font.code}
                  onClick={() => onChangeFontFamily(font.code)}
                  className={`min-h-[40px] px-2.5 py-1.5 text-xs font-bold rounded-xl border-2 border-[#3a2430] dark:border-[#f4dfca] inline-flex items-center justify-center gap-1.5 transition-all cursor-pointer whitespace-nowrap ${
                    active
                      ? "bg-[#6be3b5] text-[#3a2430] shadow-[2.5px_2.5px_0_#3a2430]"
                      : "bg-white dark:bg-[#1e141a] text-[#3a2430] dark:text-[#fff3df] hover:bg-[#ffeccb] dark:hover:bg-[#35252e]"
                  }`}
                >
                  <span className="font-display font-bold text-xs opacity-80">
                    {font.tag}
                  </span>
                  <span className="truncate">{font.name}</span>
                </button>
              );
            })}
          </div>
        </div>

        <hr className="border-t-2 border-dashed border-[#3a2430]/20 dark:border-[#f4dfca]/20" />

        {/* 4. Bubble editor */}
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="h-6 w-6 rounded-full bg-[#6be3b5] text-[#3a2430] border-2 border-[#3a2430] font-display font-bold text-xs flex items-center justify-center shrink-0">
                4
              </span>
              <span className="text-sm font-bold font-display">Bubble editor</span>
            </div>

            {page?.isTranslated && (
              <button
                onClick={onAddBlock}
                className="hm-btn px-3 py-1 rounded-full bg-[#ffc93c] text-[#3a2430] text-xs font-display font-bold inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>Add box</span>
              </button>
            )}
          </div>

          {selectedBlock ? (
            <div className="space-y-2.5 bg-white dark:bg-[#1e141a] border-2 border-[#3a2430] dark:border-[#f4dfca] rounded-2xl p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-bold text-[#6b5560] dark:text-[#c9b4bf] truncate">
                  {selectedBlock.originalText
                    ? `Orig: "${selectedBlock.originalText}"`
                    : "Manual text box"}
                </span>
                <button
                  onClick={() => onDeleteBlock(selectedBlock.id)}
                  aria-label="Delete bubble"
                  className="h-7 w-7 rounded-lg bg-[#ffe1ec] text-[#3a2430] border border-[#3a2430] flex items-center justify-center hover:bg-[#ff9ec7] cursor-pointer shrink-0"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>

              <textarea
                value={editedText}
                onChange={(e) => handleTextChange(e.target.value)}
                placeholder="Edit translated dialogue..."
                rows={2}
                className="w-full text-xs sm:text-sm font-bold border-2 border-[#3a2430] dark:border-[#f4dfca] bg-[#fffaf1] dark:bg-[#2a1d24] text-[#3a2430] dark:text-[#fff3df] rounded-xl p-2.5 focus:outline-none focus:ring-2 focus:ring-[#ffc93c]"
              />

              {/* Compact Text color + Eraser bg + Flow row */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] font-bold text-[#6b5560] dark:text-[#c9b4bf]">
                    Text
                  </span>
                  {TEXT_SWATCHES.map((sw) => {
                    const active = selectedBlock.textColor === sw.textColor;
                    return (
                      <button
                        key={sw.textColor}
                        title={sw.label}
                        aria-label={sw.label}
                        onClick={() =>
                          onUpdateBlock(selectedBlock.id, { textColor: sw.textColor })
                        }
                        style={{ backgroundColor: sw.dotHex }}
                        className={`h-6 w-6 rounded-full border-2 border-[#3a2430] cursor-pointer transition-transform ${
                          active ? "ring-2 ring-[#6be3b5] scale-110" : "opacity-80 hover:opacity-100"
                        }`}
                      />
                    );
                  })}
                </div>

                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] font-bold text-[#6b5560] dark:text-[#c9b4bf]">
                    Fill
                  </span>
                  {BG_SWATCHES.map((bg) => {
                    const active = selectedBlock.backgroundColor === bg.code;
                    return (
                      <button
                        key={bg.code}
                        title={bg.label}
                        aria-label={`Background ${bg.label}`}
                        onClick={() =>
                          onUpdateBlock(selectedBlock.id, {
                            backgroundColor: bg.code,
                            backgroundColorHex: bg.hex,
                          })
                        }
                        style={{ backgroundColor: bg.dotHex }}
                        className={`h-6 w-6 rounded-full border-2 border-[#3a2430] cursor-pointer transition-transform ${
                          active ? "ring-2 ring-[#ffc93c] scale-110" : "opacity-80 hover:opacity-100"
                        }`}
                      />
                    );
                  })}
                </div>

                <button
                  type="button"
                  onClick={() =>
                    onUpdateBlock(selectedBlock.id, {
                      orientation:
                        selectedBlock.orientation === "vertical"
                          ? "horizontal"
                          : "vertical",
                    })
                  }
                  className="px-2 py-1 rounded-lg border-2 border-[#3a2430] bg-[#dff1ff] text-[#3a2430] text-[10px] font-bold inline-flex items-center gap-1 cursor-pointer"
                  title="Toggle Horizontal / Vertical Flow"
                >
                  <ArrowLeftRight className="h-3 w-3" />
                  <span>{selectedBlock.orientation === "vertical" ? "Vert" : "Horiz"}</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="border-2 border-dashed border-[#3a2430]/35 dark:border-[#f4dfca]/35 rounded-2xl p-3.5 text-center bg-[#ffeccb]/55 dark:bg-[#35252e]/55">
              <MessageSquare className="h-4 w-4 text-[#6b5560] dark:text-[#c9b4bf] mx-auto mb-1" />
              <p className="text-xs font-bold text-[#6b5560] dark:text-[#c9b4bf]">
                Tap any bubble on the page to edit its text or colors.
              </p>
            </div>
          )}
        </div>
      </div>

      {/* Footer Export CTA */}
      <div className="px-4 sm:px-5 py-3.5 border-t-[2.5px] border-[#3a2430]/15 dark:border-[#f4dfca]/15 bg-[#fffaf1] dark:bg-[#2a1d24] shrink-0">
        <button
          onClick={() => {
            onDownloadPage();
            if (mode === "modal") onClose();
          }}
          disabled={!page?.isTranslated || isDownloading}
          className={`hm-btn w-full min-h-[44px] py-2.5 px-4 rounded-2xl font-display font-bold text-xs sm:text-sm flex items-center justify-center gap-2 whitespace-nowrap ${
            !page?.isTranslated
              ? "bg-[#e9dfd0] dark:bg-[#35252e] text-[#8d7983] cursor-not-allowed"
              : "bg-[#ff9a76] text-[#3a2430] cursor-pointer"
          }`}
        >
          {isDownloading ? (
            <>
              <RefreshCw className="h-4 w-4 animate-spin" />
              <span>Exporting Image...</span>
            </>
          ) : (
            <>
              <Download className="h-4 w-4" />
              <span>Save Translated Page (PNG)</span>
            </>
          )}
        </button>
      </div>
    </div>
  );

  if (mode === "sidebar") {
    return panelCard;
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-[#3a2430]/35 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div onClick={(e) => e.stopPropagation()} className="w-full max-w-[410px]">
        {panelCard}
      </div>
    </div>
  );
}
