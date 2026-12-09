import { defineConfig } from "@playwright/test";

/**
 * End-to-end tests: the real app (built by global-setup into e2e/.app) on a throwaway HOME.
 * Run with `pnpm run test:e2e`. On Linux CI they need a display (xvfb-run).
 */
export default defineConfig({
    testDir: ".",
    testMatch: /.*\.e2e\.ts$/,
    globalSetup: "./global-setup.ts",
    timeout: 120_000,
    expect: { timeout: 20_000 },
    // One Electron app at a time: each test launches its own on its own HOME
    workers: 1,
    retries: process.env.CI ? 1 : 0,
    // "github": failures show up as annotations on the workflow run
    reporter: process.env.CI ? [["github"], ["list"], ["html", { open: "never" }]] : "list",
    use: { trace: "retain-on-failure", screenshot: "only-on-failure" },
});
