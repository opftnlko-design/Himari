import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { MangaPage } from "../types";
import {
  buildPageEtas,
  estimateChapterEta,
  type ChapterEtaInfo,
  type ChapterRun,
  type PageEtaInfo,
} from "../lib/eta";

interface TranslationEtaContextValue {
  pageEtas: Record<string, PageEtaInfo>;
  chapterEta: ChapterEtaInfo;
}

const TranslationEtaContext = createContext<TranslationEtaContextValue | null>(
  null
);

interface TranslationEtaProviderProps {
  pages: MangaPage[];
  chapterRun: ChapterRun | null;
  children: ReactNode;
}

/**
 * Keeps the once-per-second ETA countdown out of App and Reader. Only the
 * small ETA consumers below subscribe to the ticking context, so a 500-page
 * chapter does not re-render its images and text overlays every second.
 */
export function TranslationEtaProvider({
  pages,
  chapterRun,
  children,
}: TranslationEtaProviderProps) {
  const isTranslatingAny = pages.some((page) => page.isTranslating);
  const [now, setNow] = useState<number>(() => Date.now());

  useEffect(() => {
    setNow(Date.now());
    if (!isTranslatingAny) return;

    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [isTranslatingAny]);

  const value: TranslationEtaContextValue = {
    pageEtas: buildPageEtas(pages, now),
    chapterEta: estimateChapterEta(pages, now, chapterRun),
  };

  return (
    <TranslationEtaContext.Provider value={value}>
      {children}
    </TranslationEtaContext.Provider>
  );
}

export function useTranslationEta(): TranslationEtaContextValue {
  const value = useContext(TranslationEtaContext);
  if (!value) {
    throw new Error(
      "useTranslationEta must be used inside TranslationEtaProvider."
    );
  }
  return value;
}

export function useChapterEta(): ChapterEtaInfo {
  return useTranslationEta().chapterEta;
}

export function usePageEta(pageId: string): PageEtaInfo | undefined {
  return useTranslationEta().pageEtas[pageId];
}
