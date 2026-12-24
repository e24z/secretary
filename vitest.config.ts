import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    testTimeout: 30000,
    env: { REPO: "owner/copy" },
    projects: [
      { extends: true, test: { name: "node", include: ["test/**/*.test.ts"], exclude: ["test/convex.test.ts", "test/mcp.test.ts"], environment: "node" } },
      { extends: true, test: { name: "convex", include: ["test/convex.test.ts", "test/mcp.test.ts"], environment: "edge-runtime", server: { deps: { inline: ["convex-test", /@convex-dev/] } } } },
    ],
  },
});
