/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_RELAY_URL?: string;
  readonly VITE_SIM_URL?: string;
  readonly VITE_CONTROL_URL?: string;
  /** Optional URL of the wasm-pack `label_dsl_wasm.js` module (agent/crates/label-dsl-wasm/pkg). */
  readonly VITE_LABEL_DSL_WASM_URL?: string;
  readonly VITE_SPOOLGRID_KEY?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
