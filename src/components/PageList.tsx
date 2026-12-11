import React, { useState, useRef, useEffect } from "react";
import { MangaPage, SOURCE_LANGUAGES, TARGET_LANGUAGES } from "../types";
import { LiveChapterEta, PageEtaLabel } from "./ChapterEta";
import {
  Link as LinkIcon,
  UploadCloud,
  X,
  ArrowRight,
  Trash2,
  CheckCircle2,
  Loader2,
  AlertCircle,
} from "lucide-react";

interface PageListProps {
  pages: MangaPage[];
  activePageId: string | null;
  onSelectPage: (id: string) => void;
  onAddPages: (newPages: Omit<MangaPage, "isTranslating" | "isTranslated">[]) => void;
  onRemovePage: (id: string) => void;
  onClearChapter: () => void;
  onFetchUrl: (url: string) => Promise<void>;
  isFetchingUrl: boolean;
  sourceLanguage: string;
  onChangeSourceLanguage: (lang: string) => void;
  targetLanguage: string;
  onChangeTargetLanguage: (lang: string) => void;
  /** When false, page loading controls wait for the translation server boot. */
  serverReady?: boolean;
  variant?: "onboarding" | "drawer";
  onCloseDrawer?: () => void;
}

const CYCLING_PHRASES = [
  "your language",
  "বাংলা",
  "español",
  "日本語",
  "हिन्दी",
  "français",
];

const QUICK_TARGETS = [
  { code: "en", label: "English" },
  { code: "bn", label: "বাংলা" },
  { code: "ja", label: "日本語" },
  { code: "es", label: "Español" },
  { code: "hi", label: "हिन्दी" },
];

function SunMascotSVG({ size = 112 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 140 140"
      fill="none"
      aria-hidden="true"
      className="hm-anim-bob shrink-0 select-none"
    >
      {/* Rotating ray ring */}
      <g className="hm-anim-spin">
        {Array.from({ length: 10 }).map((_, idx) => {
          const angle = idx * 36;
          return (
            <line
              key={idx}
              x1="70"
              y1="10"
              x2="70"
              y2="23"
              stroke="#ffc93c"
              strokeWidth="7"
              strokeLinecap="round"
              transform={`rotate(${angle} 70 70)`}
            />
          );
        })}
        {Array.from({ length: 10 }).map((_, idx) => {
          const angle = idx * 36;
          return (
            <line
              key={`ink-${idx}`}
              x1="70"
              y1="10"
              x2="70"
              y2="23"
              stroke="#3a2430"
              strokeWidth="2.8"
              strokeLinecap="round"
              transform={`rotate(${angle} 70 70)`}
            />
          );
        })}
      </g>

      {/* Main Sun Face */}
      <circle
        cx="70"
        cy="70"
        r="37"
        fill="#ffc93c"
        stroke="#3a2430"
        strokeWidth="3.5"
      />

      {/* Rosy Blush */}
      <ellipse cx="49" cy="76" rx="5.5" ry="3.5" fill="#ff9ec7" />
      <ellipse cx="91" cy="76" rx="5.5" ry="3.5" fill="#ff9ec7" />

      {/* Blinking Eyes */}
      <g className="hm-anim-blink">
        <ellipse cx="57" cy="65" rx="3.4" ry="4.5" fill="#3a2430" />
        <ellipse cx="83" cy="65" rx="3.4" ry="4.5" fill="#3a2430" />
        <circle cx="58.2" cy="63.3" r="1.1" fill="#ffffff" />
        <circle cx="84.2" cy="63.3" r="1.1" fill="#ffffff" />
      </g>

      {/* Smile */}
      <path
        d="M62 76C64.5 81 75.5 81 78 76"
        stroke="#3a2430"
        strokeWidth="3.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export default function PageList({
  pages,
  activePageId,
  onSelectPage,
  onAddPages,
  onRemovePage,
  onClearChapter,
  onFetchUrl,
  isFetchingUrl,
  sourceLanguage,
  onChangeSourceLanguage,
  targetLanguage,
  onChangeTargetLanguage,
  serverReady = true,
  variant = "onboarding",
  onCloseDrawer,
}: PageListProps) {
  const [urlInput, setUrlInput] = useState("");
  const [isDragging, setIsDragging] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [phraseIndex, setPhraseIndex] = useState(0);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (variant !== "onboarding") return;
    const timer = window.setInterval(() => {
      setPhraseIndex((prev) => (prev + 1) % CYCLING_PHRASES.length);
    }, 2400);
    return () => window.clearInterval(timer);
  }, [variant]);

  const handleUrlSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg("");
    if (!urlInput.trim()) return;
    if (!serverReady) {
      setErrorMsg("The translation server is still starting. Please wait for it to be ready.");
      return;
    }

    try {
      await onFetchUrl(urlInput.trim());
      setUrlInput("");
      onCloseDrawer?.();
    } catch (err: any) {
      setErrorMsg(err.message || "Failed to load URL");
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    if (!serverReady) return;
    setIsDragging(true);
  };

  const handleDragLeave = () => {
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    setErrorMsg("");
    if (!serverReady) {
      setErrorMsg("The translation server is still starting. Please wait for it to be ready.");
      return;
    }

    const files = Array.from(e.dataTransfer.files) as File[];
    processFiles(files);
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    setErrorMsg("");
    const files = e.target.files ? (Array.from(e.target.files) as File[]) : [];
    // Reset the input so selecting the same file again still fires onChange.
    e.target.value = "";
    if (!serverReady) return;
    if (files.length > 0) void processFiles(files);
  };

  const processFiles = async (files: File[]) => {
    setErrorMsg("");
    if (!serverReady) {
      setErrorMsg("The translation server is still starting. Please wait for it to be ready.");
      return;
    }
    const imageFiles = files.filter((f) => f.type.startsWith("image/"));
    if (imageFiles.length === 0) {
      setErrorMsg("Please drop or select image files only.");
      return;
    }
    if (imageFiles.length > 500) {
      setErrorMsg("Please upload at most 500 pages at once.");
      return;
    }

    const sortedFiles = [...imageFiles].sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { numeric: true })
    );
    const batchId = Date.now();

    try {
      // Read every file concurrently, then add them in sorted order. The old
      // implementation appended pages as FileReader finished, which shuffled
      // page order on larger uploads.
      const loadedPages = await Promise.all(
        sortedFiles.map(
          (file, idx) =>
            new Promise<Omit<MangaPage, "isTranslating" | "isTranslated">>(
              (resolve, reject) => {
                const reader = new FileReader();
                reader.onload = (event) => {
                  const result = event.target?.result;
                  if (typeof result !== "string" || !result) {
                    reject(new Error(`Could not read ${file.name}`));
                    return;
                  }
                  resolve({
                    id: `local_${batchId}_${idx}_${Math.random()
                      .toString(36)
                      .slice(2, 7)}`,
                    name: file.name,
                    url: result,
                  });
                };
                reader.onerror = () =>
                  reject(new Error(`Could not read ${file.name}`));
                reader.readAsDataURL(file);
              }
            )
        )
      );

      onAddPages(loadedPages);
      if (loadedPages.length > 0) {
        onSelectPage(loadedPages[0].id);
        onCloseDrawer?.();
      }
    } catch (error: any) {
      setErrorMsg(error?.message || "Failed to read the selected images.");
    }
  };

  // Shared Action Card Body (Steps 1, 2, 3) used in both Onboarding & Drawer
  const renderActionCardBody = (compact = false) => (
    <div className={compact ? "space-y-4" : "space-y-5"}>
      {/* Step 1: Paste a chapter link */}
      <form onSubmit={handleUrlSubmit} className="space-y-2.5">
        <div className="flex items-center gap-2.5">
          <span className="h-7 w-7 rounded-full bg-[#ffc93c] text-[#3a2430] border-2 border-[#3a2430] font-display font-bold text-sm flex items-center justify-center shrink-0">
            1
          </span>
          <label
            htmlFor={`chapter-url-${variant}`}
            className="text-sm sm:text-[15px] font-bold font-display text-[#3a2430] dark:text-[#fff3df]"
          >
            Paste a chapter link
          </label>
        </div>

        <div className="flex gap-2">
          <div className="relative flex-1 min-w-0">
            <LinkIcon className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-[#6b5560] dark:text-[#c9b4bf]" />
            <input
              id={`chapter-url-${variant}`}
              type="url"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              placeholder="https://..."
              className="w-full min-h-[44px] text-xs sm:text-sm font-bold border-[2.5px] border-[#3a2430] dark:border-[#f4dfca] bg-white dark:bg-[#1e141a] text-[#3a2430] dark:text-[#fff3df] placeholder:text-[#9c8691] rounded-2xl pl-10 pr-3 py-2 focus:outline-none focus:ring-2 focus:ring-[#ffc93c]"
            />
          </div>
          <button
            type="submit"
            disabled={isFetchingUrl || !serverReady}
            title={!serverReady ? "Waiting for the translation server to start" : undefined}
            className="hm-btn min-h-[44px] px-4 sm:px-5 py-2 bg-[#ffc93c] text-[#3a2430] rounded-2xl text-xs sm:text-sm font-display font-bold flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {isFetchingUrl ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <>
                <span>Load</span>
                <ArrowRight className="h-4 w-4" />
              </>
            )}
          </button>
        </div>

        {errorMsg && (
          <p className="text-xs text-[#d63f1f] dark:text-[#ff9a76] font-bold flex items-start gap-1.5 pt-0.5">
            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
            <span>{errorMsg}</span>
          </p>
        )}
      </form>

      {/* Step 2: Pick your languages */}
      <div className="space-y-2.5">
        <div className="flex items-center gap-2.5">
          <span className="h-7 w-7 rounded-full bg-[#7cc8ff] text-[#3a2430] border-2 border-[#3a2430] font-display font-bold text-sm flex items-center justify-center shrink-0">
            2
          </span>
          <span className="text-sm sm:text-[15px] font-bold font-display text-[#3a2430] dark:text-[#fff3df]">
            Pick your languages
          </span>
        </div>

        <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
          <select
            aria-label="Source Language"
            value={sourceLanguage}
            onChange={(e) => onChangeSourceLanguage(e.target.value)}
            className="w-full min-h-[42px] text-xs sm:text-[13px] font-bold border-[2.5px] border-[#3a2430] dark:border-[#f4dfca] bg-[#dff1ff] dark:bg-[#233748] text-[#3a2430] dark:text-[#fff3df] rounded-2xl px-3 py-1.5 focus:outline-none cursor-pointer truncate"
          >
            {SOURCE_LANGUAGES.map((lang) => (
              <option key={lang.code} value={lang.code}>
                {lang.code === "auto" ? "Auto-Detect (Any)" : lang.name}
              </option>
            ))}
          </select>

          <ArrowRight className="h-4 w-4 text-[#3a2430] dark:text-[#fff3df] shrink-0" />

          <select
            aria-label="Target Language"
            value={targetLanguage}
            onChange={(e) => onChangeTargetLanguage(e.target.value)}
            className="w-full min-h-[42px] text-xs sm:text-[13px] font-bold border-[2.5px] border-[#3a2430] dark:border-[#f4dfca] bg-[#ffe1ec] dark:bg-[#462535] text-[#3a2430] dark:text-[#fff3df] rounded-2xl px-3 py-1.5 focus:outline-none cursor-pointer truncate"
          >
            {TARGET_LANGUAGES.map((lang) => (
              <option key={lang.code} value={lang.code}>
                {lang.name}
              </option>
            ))}
          </select>
        </div>

        {/* Quick Language Buttons */}
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {QUICK_TARGETS.map((qt) => {
            const active = targetLanguage === qt.code;
            return (
              <button
                key={qt.code}
                type="button"
                onClick={() => onChangeTargetLanguage(qt.code)}
                className={`px-3 py-1 rounded-full text-xs font-bold border-2 border-[#3a2430] dark:border-[#f4dfca] transition-transform cursor-pointer whitespace-nowrap active:translate-y-0.5 ${
                  active
                    ? "bg-[#6be3b5] text-[#3a2430] shadow-[2px_2px_0_#3a2430]"
                    : "bg-white dark:bg-[#1e141a] text-[#3a2430] dark:text-[#fff3df] hover:bg-[#fff3df] dark:hover:bg-[#35252e]"
                }`}
              >
                {qt.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Step 3: Or drop pages from your device */}
      <div className="space-y-2.5">
        <div className="flex items-center gap-2.5">
          <span className="h-7 w-7 rounded-full bg-[#ff9ec7] text-[#3a2430] border-2 border-[#3a2430] font-display font-bold text-sm flex items-center justify-center shrink-0">
            3
          </span>
          <span className="text-sm sm:text-[15px] font-bold font-display text-[#3a2430] dark:text-[#fff3df]">
            Or drop pages from your device
          </span>
        </div>

        <div
          role="button"
          tabIndex={0}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          aria-disabled={!serverReady}
          onClick={() => {
            if (serverReady) fileInputRef.current?.click();
          }}
          onKeyDown={(e) => {
            if ((e.key === "Enter" || e.key === " ") && serverReady) {
              e.preventDefault();
              fileInputRef.current?.click();
            }
          }}
          title={!serverReady ? "Waiting for the translation server to start" : undefined}
          className={`border-[3px] border-dashed border-[#3a2430] dark:border-[#f4dfca] rounded-[22px] px-4 ${
            compact ? "py-4 min-h-[104px]" : "py-5 sm:py-6 min-h-[132px]"
          } text-center transition-all flex flex-col items-center justify-center select-none ${
            !serverReady
              ? "cursor-not-allowed opacity-55 bg-[#f2e5d1] dark:bg-[#2a2026]"
              : isDragging
                ? "bg-[#9fe8cd]/55 dark:bg-[#234337] scale-[0.99] cursor-pointer"
                : "cursor-pointer bg-[#ffeccb] hover:bg-[#ffe4b8] dark:bg-[#35252e] dark:hover:bg-[#412e39]"
          }`}
        >
          <div className="h-10 w-10 rounded-xl bg-[#ffc93c] text-[#3a2430] border-[2.5px] border-[#3a2430] shadow-[3px_3px_0_#3a2430] flex items-center justify-center mb-2.5">
            <UploadCloud className="h-5 w-5" />
          </div>
          <p className="text-xs sm:text-sm font-extrabold text-[#3a2430] dark:text-[#fff3df]">
            Drop manga pages or{" "}
            <span className="underline decoration-2 underline-offset-2 text-[#d63f1f] dark:text-[#ffc93c]">
              browse files
            </span>
          </p>
          <p className="text-[11px] font-bold text-[#6b5560] dark:text-[#c9b4bf] mt-1">
            PNG, JPG, WebP · auto-sorted in reading order
          </p>
          <input
            type="file"
            ref={fileInputRef}
            onChange={handleFileSelect}
            multiple
            accept="image/*"
            disabled={!serverReady}
            className="hidden"
          />
        </div>
      </div>
    </div>
  );

  if (variant === "drawer") {
    return (
      <div className="w-full flex flex-col overflow-hidden bg-[#fffaf1] dark:bg-[#2a1d24] text-[#3a2430] dark:text-[#fff3df]">
        {/* Drawer Header */}
        <div className="px-5 py-3.5 border-b-[2.5px] border-[#3a2430] dark:border-[#f4dfca] bg-[#ffeccb] dark:bg-[#35252e] flex items-center justify-between shrink-0">
          <div>
            <h2 className="text-base font-bold font-display">
              Pages ({pages.length})
            </h2>
            <p className="text-[11px] font-bold text-[#6b5560] dark:text-[#c9b4bf]">
              Add chapters, upload images, or jump to a page
            </p>
          </div>
          <div className="flex items-center gap-2">
            {pages.length > 0 && (
              <button
                onClick={onClearChapter}
                className="hm-btn min-h-[36px] px-3 rounded-xl bg-[#ff9a76] text-[#3a2430] text-xs font-bold flex items-center gap-1 cursor-pointer whitespace-nowrap"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Clear</span>
              </button>
            )}
            {onCloseDrawer && (
              <button
                onClick={onCloseDrawer}
                aria-label="Close Pages Drawer"
                className="hm-btn h-9 w-9 rounded-full bg-white dark:bg-[#1e141a] text-[#3a2430] dark:text-[#fff3df] flex items-center justify-center cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>

        {/* Drawer Body */}
        <div className="p-4 sm:p-5 space-y-5 overflow-y-auto flex-1">
          {pages.length > 0 && <LiveChapterEta />}

          {pages.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs font-bold">
                <span>Loaded Pages</span>
                <span className="text-[#6b5560] dark:text-[#c9b4bf]">Tap to jump</span>
              </div>

              <div className="grid grid-cols-3 sm:grid-cols-4 gap-2.5 max-h-[210px] overflow-y-auto pr-1">
                {pages.map((page, idx) => {
                  const isActive = activePageId === page.id;
                  return (
                    <div
                      key={page.id}
                      onClick={() => {
                        onSelectPage(page.id);
                        onCloseDrawer?.();
                      }}
                      className={`group relative aspect-[3/4] rounded-xl overflow-hidden cursor-pointer border-[2.5px] border-[#3a2430] transition-all ${
                        isActive
                          ? "bg-[#ffc93c] ring-2 ring-[#ffc93c] shadow-[3px_3px_0_#3a2430]"
                          : "bg-white dark:bg-[#1e141a] hover:border-[#d63f1f]"
                      }`}
                    >
                      <img
                        src={page.url}
                        alt={page.name}
                        className="w-full h-full object-cover pointer-events-none"
                        referrerPolicy="no-referrer"
                      />

                      <div className="absolute top-1.5 right-1.5 z-10">
                        {page.isTranslating && (
                          <span className="p-1 rounded-lg bg-[#ffc93c] border border-[#3a2430] text-[#3a2430] block">
                            <Loader2 className="h-3 w-3 animate-spin" />
                          </span>
                        )}
                        {page.isTranslated && !page.isTranslating && (
                          <span className="p-1 rounded-lg bg-[#6be3b5] border border-[#3a2430] text-[#3a2430] block">
                            <CheckCircle2 className="h-3 w-3" />
                          </span>
                        )}
                        {page.error && (
                          <span className="p-1 rounded-lg bg-[#ff9a76] border border-[#3a2430] text-[#3a2430] block">
                            <AlertCircle className="h-3 w-3" />
                          </span>
                        )}
                      </div>

                      <span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded-md bg-[#3a2430] text-[#fff3df] text-[10px] font-mono tabular-nums font-bold">
                        {idx + 1}
                      </span>

                      <span
                        className={`pointer-events-none absolute bottom-1.5 right-1.5 max-w-[72%] truncate rounded-md border border-[#3a2430] px-1 py-0.5 text-[9px] font-mono font-bold tabular-nums text-[#3a2430] ${
                          page.isTranslating
                            ? "bg-[#ffc93c]"
                            : page.isTranslated
                              ? "bg-[#9fe8cd]"
                              : page.error
                                ? "bg-[#ff9a76]"
                                : "bg-[#fffaf1]"
                        }`}
                      >
                        <PageEtaLabel
                          pageId={page.id}
                          fallback={
                            page.isTranslating
                              ? "Translating..."
                              : page.isTranslated
                                ? "Done"
                                : page.error
                                  ? "Retry"
                                  : "Ready"
                          }
                        />
                      </span>

                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          onRemovePage(page.id);
                        }}
                        aria-label={`Remove page ${idx + 1}`}
                        className="absolute top-1.5 left-1.5 opacity-95 sm:opacity-0 group-hover:opacity-100 p-1 rounded-lg bg-[#ff9a76] border border-[#3a2430] text-[#3a2430] transition-opacity cursor-pointer"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <div className="pt-2 border-t-2 border-dashed border-[#3a2430]/25 dark:border-[#f4dfca]/25">
            {renderActionCardBody(true)}
          </div>
        </div>
      </div>
    );
  }

  // ONBOARDING HERO (Matches Desktop · Home & Home · Mobile)
  return (
    <div className="w-full max-w-6xl mx-auto grid grid-cols-1 lg:grid-cols-[1.08fr_1fr] items-center gap-7 lg:gap-12">
      {/* Left Hero Column (Mascot + Bubbles + Rotating Headline) */}
      <div className="flex flex-col items-center lg:items-start text-center lg:text-left space-y-4 sm:space-y-5">
        {/* Sun Mascot + Comic Speech Bubbles */}
        <div className="relative flex items-center justify-center lg:justify-start min-h-[126px] sm:min-h-[146px] w-full max-w-[340px] sm:max-w-[430px]">
          {/* Sun sits left on desktop, center on mobile */}
          <div className="lg:mr-2">
            <SunMascotSVG size={114} />
          </div>

          {/* Mobile compact speech bubbles flanking sun */}
          <div className="lg:hidden absolute top-1 left-2 px-3 py-1 rounded-full bg-[#ffc93c] text-[#3a2430] border-[2.5px] border-[#3a2430] shadow-[3px_3px_0_#3a2430] font-display font-bold text-xs hm-anim-wig">
            Hello!
          </div>
          <div
            className="lg:hidden absolute top-0 right-1 px-2.5 py-2 rounded-2xl bg-[#ffc2da] text-[#3a2430] border-[2.5px] border-[#3a2430] shadow-[3px_3px_0_#3a2430] font-display font-bold text-[11px] leading-tight text-center hm-anim-bob"
            style={{ writingMode: "vertical-rl" }}
          >
            こんにちは
          </div>

          {/* Desktop Speech Bubble Cluster */}
          <div className="hidden lg:block relative flex-1 h-[138px]">
            <span className="absolute top-3 left-2 px-3.5 py-1.5 rounded-full bg-[#ffc93c] text-[#3a2430] border-[2.5px] border-[#3a2430] shadow-[3px_3px_0_#3a2430] font-display font-bold text-sm hm-anim-wig">
              Hello!
            </span>
            <span className="absolute top-0 right-10 px-3.5 py-1.5 rounded-full bg-[#d5c8ff] text-[#3a2430] border-[2.5px] border-[#3a2430] shadow-[3px_3px_0_#3a2430] font-display font-bold text-sm hm-anim-bob">
              ¡Hola!
            </span>
            <span className="absolute top-14 left-16 px-3.5 py-1.5 rounded-full bg-[#9fe8cd] text-[#3a2430] border-[2.5px] border-[#3a2430] shadow-[3px_3px_0_#3a2430] font-display font-bold text-sm hm-anim-bob">
              হ্যালো!
            </span>
            <span className="absolute bottom-1 left-6 px-4 py-1.5 rounded-full bg-[#ffc2da] text-[#3a2430] border-[2.5px] border-[#3a2430] shadow-[3px_3px_0_#3a2430] font-display font-bold text-sm hm-anim-wig">
              こんにちは
            </span>
          </div>
        </div>

        {/* Display Headline with Rotating Highlighted Language */}
        <h1 className="font-display font-bold text-[34px] sm:text-[46px] lg:text-[52px] leading-[1.06] tracking-tight text-[#3a2430] dark:text-[#fff3df] text-balance max-w-xl">
          Read any manga in{" "}
          <span className="inline-block text-[#d63f1f] dark:text-[#ffc93c] transition-opacity duration-200">
            {CYCLING_PHRASES[phraseIndex]}
          </span>
        </h1>

        <p className="text-sm sm:text-base font-bold text-[#6b5560] dark:text-[#d7c2cd] max-w-md leading-relaxed">
          <span className="sm:hidden">
            Paste a chapter link or drop your pages. We translate them all together.
          </span>
          <span className="hidden sm:inline">
            Paste a chapter link or drop your pages. Every page loads on one screen and gets translated together.
          </span>
        </p>

        {/* Three Neo-Brutalist Feature Badges (Desktop) */}
        <div className="hidden sm:flex flex-wrap items-center justify-center lg:justify-start gap-2.5 pt-1">
          <span className="px-3.5 py-1.5 rounded-full bg-[#9fe8cd] text-[#3a2430] border-[2.5px] border-[#3a2430] shadow-[3px_3px_0_#3a2430] font-display font-bold text-xs">
            Auto-detect
          </span>
          <span className="px-3.5 py-1.5 rounded-full bg-[#ffc2da] text-[#3a2430] border-[2.5px] border-[#3a2430] shadow-[3px_3px_0_#3a2430] font-display font-bold text-xs">
            One-screen reader
          </span>
          <span className="px-3.5 py-1.5 rounded-full bg-[#d5c8ff] text-[#3a2430] border-[2.5px] border-[#3a2430] shadow-[3px_3px_0_#3a2430] font-display font-bold text-xs">
            Bubble editor
          </span>
        </div>
      </div>

      {/* Right Card Column */}
      <div className="w-full max-w-md lg:max-w-none mx-auto bg-[#fffaf1] dark:bg-[#2a1d24] hm-sk-lg rounded-[28px] p-5 sm:p-6">
        {renderActionCardBody(false)}
      </div>
    </div>
  );
}
