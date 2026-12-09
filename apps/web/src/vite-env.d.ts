/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_RELAY_URL?: string;
  readonly VITE_SIM_URL?: string;
  readonly VITE_SPOOLGRID_KEY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
