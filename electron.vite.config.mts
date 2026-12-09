import react from "@vitejs/plugin-react";
import { defineConfig } from "electron-vite";
import fs from "node:fs";
import path from "node:path";

const rootPath = import.meta.dirname;
const rendererPath = path.join(rootPath, "src", "renderer");
// BSM_DIST_DIR: build somewhere else (end-to-end tests), leaving release/app/dist to `pnpm start`
const distPath = process.env.BSM_DIST_DIR ? path.resolve(process.env.BSM_DIST_DIR) : path.join(rootPath, "release", "app", "dist");
const mainDistPath = path.join(distPath, "main");

const appPackage = JSON.parse(
    fs.readFileSync(path.join(rootPath, "release", "app", "package.json"), "utf8")
) as { dependencies?: Record<string, string> };

// release/app owns runtime dependencies. Keeping them external lets Electron load
// native addons from release/app/node_modules after electron-builder rebuilds them.
const runtimeDependencies = Object.keys(appPackage.dependencies ?? {});

const aliases = {
    main: path.join(rootPath, "src", "main"),
    renderer: rendererPath,
    shared: path.join(rootPath, "src", "shared"),
};

const defineEnvironment = {
    "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "production"),
    "process.env.DEBUG_PROD": JSON.stringify(process.env.DEBUG_PROD ?? "false"),
};

/**
 * Optional built-in Google OAuth client for Drive sync (main process only, never the renderer).
 * From BSM_DRIVE_CLIENT_ID / BSM_DRIVE_CLIENT_SECRET, else a git-ignored `google-drive-tokens` file
 * with `ID=...` and `SECRET=...` lines. Desktop-app client secrets are not confidential.
 */
function builtInDriveClient(): string {
    let clientId = process.env.BSM_DRIVE_CLIENT_ID;
    let clientSecret = process.env.BSM_DRIVE_CLIENT_SECRET;
    const file = path.join(rootPath, "google-drive-tokens");
    if ((!clientId || !clientSecret) && fs.existsSync(file)) {
        const values = Object.fromEntries(fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean)
            .map(line => { const i = line.search(/[=:]/); return [line.slice(0, i).trim(), line.slice(i + 1).trim()]; }));
        clientId ||= values.ID;
        clientSecret ||= values.SECRET;
    }
    return clientId && clientSecret ? JSON.stringify({ clientId, clientSecret }) : "";
}

const mainDefine = {
    ...defineEnvironment,
    "process.env.BSM_DRIVE_CLIENT": JSON.stringify(builtInDriveClient()),
};

const rendererPages = [
    "index.html",
    "launcher.html",
    "oneclick-download-map.html",
    "oneclick-download-playlist.html",
    "oneclick-download-model.html",
    "shortcut-launch.html",
];

export default defineConfig({
    main: {
        resolve: { alias: aliases },
        define: mainDefine,
        build: {
            outDir: mainDistPath,
            emptyOutDir: false,
            externalizeDeps: false,
            rollupOptions: {
                input: {
                    main: path.join(rootPath, "src", "main", "main.ts"),
                },
                external: runtimeDependencies,
                output: {
                    entryFileNames: "[name].js",
                    // Lazy chunks (e.g. node-fetch loaded by Google's HTTP client) would `require("../main.js")`,
                    // which runs the whole main process a second time (every IPC handler registered twice).
                    inlineDynamicImports: true,
                },
            },
        },
    },
    preload: {
        resolve: { alias: aliases },
        define: defineEnvironment,
        build: {
            outDir: mainDistPath,
            emptyOutDir: false,
            externalizeDeps: false,
            rollupOptions: {
                input: {
                    preload: path.join(rootPath, "src", "main", "preload.ts"),
                },
                output: {
                    entryFileNames: "[name].js",
                },
            },
        },
    },
    renderer: {
        root: rendererPath,
        base: "./",
        resolve: { alias: aliases },
        define: defineEnvironment,
        plugins: [react()],
        server: {
            port: Number(process.env.PORT) || 1212,
            strictPort: true,
        },
        build: {
            outDir: path.join(distPath, "renderer"),
            emptyOutDir: false,
            rollupOptions: {
                input: Object.fromEntries(
                    rendererPages.map(page => [path.parse(page).name, path.join(rendererPath, page)])
                ),
            },
        },
    },
});
