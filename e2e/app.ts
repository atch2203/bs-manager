import { _electron as electron, ElectronApplication, Page } from "@playwright/test";
import fs from "fs";
import os from "os";
import path from "path";
import { APP_DIR } from "./global-setup";

export interface TestHome {
    /** Removed after the test. */
    base: string;
    home: string;
    /** BSInstances folder (BS Manager's default versions folder). */
    versions: string;
    /** Scratch folder for zips and sync folders. */
    work: string;
}

/** A game folder BS Manager recognises: it reads the version from Beat Saber_Data/globalgamemanagers. */
export function makeVersion(t: TestHome, folder: string, files: Record<string, string | Buffer>, gameVersion = "1.40.8"): string {
    const root = path.join(t.versions, folder);
    write(path.join(root, "Beat Saber_Data", "globalgamemanagers"), `unity data\n${gameVersion}_7379\n`);
    for (const [rel, content] of Object.entries(files)) {
        write(path.join(root, ...rel.split("/")), content);
    }
    return root;
}

function write(file: string, content: string | Buffer): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
}

function executable(file: string): void {
    write(file, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(file, 0o755);
}

/** A throwaway HOME with BS Manager's Linux setup already done (fake Proton folder). */
export function makeHome(): TestHome {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "bsm-e2e-"));
    const home = path.join(base, "home");
    const proton = path.join(home, "proton");
    executable(path.join(proton, "proton"));
    executable(path.join(proton, "files", "bin", "wine64"));
    write(path.join(home, ".config", "bs-manager", "config.json"), JSON.stringify({ "proton-folder": proton }));
    const work = path.join(base, "work");
    fs.mkdirSync(work, { recursive: true });
    return { base, home, versions: path.join(home, ".local", "share", "BSManager", "BSInstances"), work };
}

export interface RunningApp {
    app: ElectronApplication;
    page: Page;
    /** Main-process log lines so far. */
    logs: string[];
}

function electronBinary(): string {
    // NixOS: the npm Electron binary cannot run; the dev shell points at nixpkgs' Electron
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    return process.env.ELECTRON_EXEC_PATH || (require("electron") as unknown as string);
}

export async function launch(t: TestHome): Promise<RunningApp> {
    const logs: string[] = [];
    const app = await electron.launch({
        executablePath: electronBinary(),
        // GitHub's Ubuntu runners block Chromium's sandbox (AppArmor user namespaces)
        args: [
            APP_DIR,
            ...(process.env.CI ? ["--no-sandbox"] : []),
            // On the hidden Xvfb display (see global-setup); the session type would otherwise pick Wayland
            ...(process.env.BSM_E2E_X11 === "1" ? ["--ozone-platform=x11"] : []),
        ],
        env: { ...process.env, HOME: t.home, XDG_CONFIG_HOME: path.join(t.home, ".config"), XDG_DATA_HOME: path.join(t.home, ".local", "share"), NODE_ENV: "production" },
    });
    app.process().stdout?.on("data", d => logs.push(String(d)));
    app.process().stderr?.on("data", d => logs.push(String(d)));
    const page = await app.firstWindow();
    await page.waitForLoadState("domcontentloaded");
    return { app, page, logs };
}

/** Make the next native save/open dialogs answer `filePath` without showing anything. */
export async function stubDialogs(app: ElectronApplication, files: { save?: string; open?: string }): Promise<void> {
    await app.evaluate(({ dialog }, f) => {
        if (f.save) {
            dialog.showSaveDialog = (async () => ({ canceled: false, filePath: f.save })) as typeof dialog.showSaveDialog;
        }
        if (f.open) {
            dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [f.open] })) as typeof dialog.showOpenDialog;
        }
    }, files);
}
