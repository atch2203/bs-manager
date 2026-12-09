import { execSync } from "child_process";
import fs from "fs";
import path from "path";

/** e2e/.app: a production build plus links, laid out like the repo root so app.getAppPath() finds assets/. */
export const APP_DIR = path.join(__dirname, ".app");
const ROOT = path.resolve(__dirname, "..");

function link(name: string, target: string): void {
    const at = path.join(APP_DIR, name);
    fs.rmSync(at, { recursive: true, force: true });
    fs.symlinkSync(target, at, "junction");
}

export default function globalSetup(): void {
    if (process.env.BSM_E2E_SKIP_BUILD !== "1") {
        // Own output folder: never touches release/app/dist, which `pnpm start` uses
        execSync("pnpm exec electron-vite build", {
            cwd: ROOT,
            stdio: "inherit",
            env: { ...process.env, NODE_ENV: "production", BSM_DIST_DIR: path.join(APP_DIR, "dist") },
        });
    }
    fs.mkdirSync(APP_DIR, { recursive: true });
    const rootPackage = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    fs.writeFileSync(path.join(APP_DIR, "package.json"), JSON.stringify({ name: "bs-manager", version: rootPackage.version, main: "dist/main/main.js" }, null, 2));
    link("assets", path.join(ROOT, "assets"));
    link("build", path.join(ROOT, "build"));
    // Runtime dependencies stay external in the bundle and live in release/app
    link("node_modules", path.join(ROOT, "release", "app", "node_modules"));
}
