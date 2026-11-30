import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

// The explicit root avoids Windows drive-letter casing differences between the
// shell cwd and Vite's resolved project path.
export default defineConfig({
  root: fileURLToPath(new URL("./", import.meta.url)),
  plugins: [react()],
  test: {
    environment: "jsdom",
    include: ["tests/components/**/*.test.jsx"],
  },
});
