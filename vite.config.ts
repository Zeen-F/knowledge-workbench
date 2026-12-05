import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const sourcemap = process.env.KWB_SOURCEMAP === "1";

function katexWoff2Only(): Plugin {
  return {
    name: "katex-woff2-only",
    enforce: "pre",
    transform(code, id) {
      if (!id.replaceAll("\\", "/").endsWith("/katex/dist/katex.min.css"))
        return null;
      return {
        code: code.replace(
          /,url\(fonts\/[^)]+\.(?:woff|ttf)\) format\("[^"]+"\)/g,
          "",
        ),
        map: null,
      };
    },
  };
}

export default defineConfig({
  plugins: [katexWoff2Only(), react()],
  base: "./",
  server: {
    host: "127.0.0.1",
    port: 5186,
    strictPort: true,
    proxy: { "/api": "http://127.0.0.1:4386" },
  },
  build: {
    sourcemap,
    chunkSizeWarningLimit: 600,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "codemirror", test: /node_modules\/(@codemirror|@lezer)\// },
            { name: "katex", test: /node_modules\/katex\// },
            {
              name: "markdown",
              test: /node_modules\/(markdown-it|yaml|diff|entities|linkify-it|mdurl|uc\.micro)\//,
            },
            {
              name: "react-vendor",
              test: /node_modules\/(react|react-dom|scheduler|lucide-react)\//,
            },
          ],
        },
      },
    },
  },
});
