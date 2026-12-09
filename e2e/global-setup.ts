import { ChildProcess, execSync, spawn } from "child_process";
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

function onPath(binary: string): boolean {
    return (process.env.PATH ?? "").split(path.delimiter).some(dir => fs.existsSync(path.join(dir, binary)));
}

/**
 * Linux: run the app on a private, invisible X display (Xvfb), so test windows never appear on
 * or take focus from the desktop. CI already wraps the run in xvfb-run; BSM_E2E_HEADED=1 shows them.
 */
async function startHiddenDisplay(): Promise<ChildProcess | null> {
    if (process.platform !== "linux" || process.env.CI || process.env.BSM_E2E_HEADED === "1") {
        return null;
    }
    if (!onPath("Xvfb")) {
        // eslint-disable-next-line no-console -- tell the person running the tests why windows appear
        console.warn("Xvfb not found: the app's windows will open on your desktop (add xorg.xorgserver to PATH to hide them)");
        return null;
    }
    // -displayfd: Xvfb picks a free display number and writes it to fd 3 once ready
    const xvfb = spawn("Xvfb", ["-displayfd", "3", "-screen", "0", "1920x1080x24", "-nolisten", "tcp"], { stdio: ["ignore", "ignore", "pipe", "pipe"] });
    const display = await new Promise<string>((resolve, reject) => {
        let out = "";
        xvfb.stdio[3]?.on("data", chunk => {
            out += String(chunk);
            if (out.includes("\n")) { resolve(out.trim()); }
        });
        xvfb.on("error", reject);
        xvfb.on("exit", code => reject(new Error(`Xvfb exited (${code})`)));
    });
    process.env.DISPLAY = `:${display}`;
    // Electron would otherwise prefer the Wayland session
    delete process.env.WAYLAND_DISPLAY;
    process.env.BSM_E2E_X11 = "1";
    return xvfb;
}

export default async function globalSetup(): Promise<() => void> {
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

    const xvfb = await startHiddenDisplay();
    return () => { xvfb?.kill(); };
}
