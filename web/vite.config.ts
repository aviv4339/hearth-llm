import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      // Host is kept as the browser sent it: the server rejects requests whose Origin differs.
      "/api": {
        target: "http://127.0.0.1:3080",
      },
      "/ws": {
        target: "ws://127.0.0.1:3080",
        ws: true,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
  },
});
