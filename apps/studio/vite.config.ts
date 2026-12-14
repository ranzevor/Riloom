import { defineConfig } from "vite";
export default defineConfig({
  base: "/",
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "model-validators",
              test: /[\\/]contracts[\\/]dist[\\/]compiled\.js$/,
            },
          ],
        },
      },
    },
  },
});
