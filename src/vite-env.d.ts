/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE_URL?: string;
  readonly VITE_SERVER_WAKE_ESTIMATE_SECONDS?: string;
  readonly VITE_SERVER_WARMUP_ESTIMATE_SECONDS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
