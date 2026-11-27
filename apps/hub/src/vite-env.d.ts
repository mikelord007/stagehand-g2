/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** Server URL used by `npm run dev` (desktop dashboard against a local server). */
  readonly VITE_SERVER_URL?: string;
  /** Server URL baked into the Even Hub plugin package by scripts/pack.mjs. */
  readonly VITE_DEFAULT_SERVER_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
