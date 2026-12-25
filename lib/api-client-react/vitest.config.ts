import { defineConfig } from "vitest/config";

// Library tests run on their own so a consumer app's Vitest include
// cannot silently drop them.
export default defineConfig({
  test: {
    environment: "node",
    clearMocks: true,
    include: ["src/**/*.test.ts"],
  },
});
