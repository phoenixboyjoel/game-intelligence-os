import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Tauri 2 + React 19 + Vite 6 + Tailwind v4.
// Config conventions per the Tauri docs: fixed dev port, no clearScreen so Rust
// build output stays visible, and HMR wiring for the WebView.
const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  plugins: [react(), tailwindcss()],

  // Tauri expects a fixed port and surfaces Rust errors in the same terminal.
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    // Only set hmr when a remote dev host is configured. Spread-omit rather than assigning
    // `undefined` (tsconfig uses exactOptionalPropertyTypes, which rejects explicit undefined).
    ...(host ? { hmr: { protocol: "ws" as const, host, port: 1421 } } : {}),
    watch: {
      // src-tauri is a Rust crate; the Rust toolchain watches it, not Vite.
      ignored: ["**/src-tauri/**"],
    },
  },

  // Produce a static bundle Tauri embeds (tauri.conf.json -> frontendDist: ../dist).
  build: {
    // Target the WebView2 (Edge/Chromium) engine Tauri uses on Windows.
    target: "es2022",
    outDir: "dist",
    emptyOutDir: true,
    // beyond-spec: keep a readable bundle in dev builds; minify in release.
    minify: process.env.TAURI_ENV_DEBUG ? false : "esbuild",
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
  },
});
