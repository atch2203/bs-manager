import { expect, Page, test } from "@playwright/test";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import yauzl from "yauzl";
import { launch, makeHome, makeVersion, RunningApp, stubDialogs, TestHome } from "./app";

/** Content of an instance with no mods/maps/models, so no test needs BeatMods, BeatSaver or ModelSaber. */
const FILES = {
    "UserData/cfg.json": "{\"a\":1}",
    "UserData/BeatLeader/Replays/play.bsor": "replay",
    "Beat Saber_Data/CustomLevels/Jaroslav Beck - Magic (Built in)/song.egg": "built-in",
    "Playlists/fav.bplist": "{}",
};

async function zipEntries(zip: string): Promise<string[]> {
    return new Promise((resolve, reject) => {
        yauzl.open(zip, { lazyEntries: true }, (err, file) => {
            if (err) { reject(err); return; }
            const names: string[] = [];
            file.on("entry", entry => { names.push(entry.fileName); file.readEntry(); });
            file.on("end", () => resolve(names));
            file.on("error", reject);
            file.readEntry();
        });
    });
}

async function dismissNotifications(page: Page): Promise<void> {
    const later = page.getByText("Don't remind me");
    if (await later.isVisible().catch(() => false)) {
        await later.click();
    }
}

async function openVersion(page: Page, label: string): Promise<void> {
    await page.getByText(label, { exact: true }).first().click();
    await expect(page.getByText("Launch", { exact: true }).first()).toBeVisible();
    await dismissNotifications(page);
}

/** The version page's top-right menu (its items are real buttons; BsmButtons elsewhere are divs). */
async function versionMenu(page: Page, item: string): Promise<void> {
    await page.locator(".top-3.right-4").first().click();
    await page.getByRole("button", { name: item }).click();
}

let t: TestHome;
let running: RunningApp | undefined;

test.beforeEach(() => {
    t = makeHome();
    makeVersion(t, "1.40.8", FILES);
});

// eslint-disable-next-line no-empty-pattern -- Playwright requires an object pattern here
test.afterEach(async ({}, info) => {
    if (running) {
        if (info.status !== info.expectedStatus) {
            await info.attach("main-process.log", { body: running.logs.join("") });
        }
        await running.app.close();
        running = undefined;
    }
    fs.rmSync(t.base, { recursive: true, force: true });
});

test("exports a sync zip from the version menu, leaving out unticked replays and built-in levels", async () => {
    running = await launch(t);
    const { app, page } = running;
    await openVersion(page, "1.40.8");
    const out = path.join(t.work, "my export"); // no ".zip": some dialogs drop it
    await stubDialogs(app, { save: out });

    await versionMenu(page, "Export sync zip…");
    await expect(page.getByText("UserData/BeatLeader/Replays/")).toBeVisible();
    await page.getByText("Choose where to save", { exact: true }).click();

    // Before the fix, the progress bar cancelled every operation as soon as it appeared
    await expect(page.getByText("Sync zip exported")).toBeVisible();
    const entries = await zipEntries(`${out}.zip`);
    expect(entries.some(e => e.endsWith("files/UserData/cfg.json"))).toBe(true);
    expect(entries.some(e => e.endsWith("files/Playlists/fav.bplist"))).toBe(true);
    expect(entries.some(e => e.includes("Replays"))).toBe(false);
    expect(entries.some(e => e.includes("(Built in)"))).toBe(false);
});

test("includes the replay folders ticked for the export", async () => {
    running = await launch(t);
    const { app, page } = running;
    await openVersion(page, "1.40.8");
    const out = path.join(t.work, "with-replays.zip");
    await stubDialogs(app, { save: out });

    await versionMenu(page, "Export sync zip…");
    await page.getByText("UserData/BeatLeader/Replays/").click();
    await page.getByText("Choose where to save", { exact: true }).click();

    await expect(page.getByText("Sync zip exported")).toBeVisible();
    expect((await zipEntries(out)).some(e => e.endsWith("files/UserData/BeatLeader/Replays/play.bsor"))).toBe(true);
});

test("the cancel button stops a running export and removes the partial zip", async () => {
    // Incompressible data: writing the zip takes a few seconds, long enough to press cancel
    const big = path.join(t.versions, "1.40.8", "UserData", "Big", "data.bin");
    fs.mkdirSync(path.dirname(big), { recursive: true });
    const fd = fs.openSync(big, "w");
    for (let i = 0; i < 40; i++) { fs.writeSync(fd, crypto.randomBytes(8 * 1024 * 1024)); }
    fs.closeSync(fd);

    running = await launch(t);
    const { app, page } = running;
    await openVersion(page, "1.40.8");
    const out = path.join(t.work, "cancelled.zip");
    await stubDialogs(app, { save: out });

    await versionMenu(page, "Export sync zip…");
    await page.getByText("Choose where to save", { exact: true }).click();
    await expect(page.getByText(/Writing zip…/)).toBeVisible();
    await page.getByTitle("Cancel").click();

    await expect(page.getByText(/Writing zip…/)).toBeHidden();
    await expect(page.getByText("Sync failed")).toBeHidden();
    await expect(page.getByText("Sync zip exported")).toBeHidden();
    await expect.poll(() => fs.existsSync(out)).toBe(false);
});

test("imports an exported zip as a new version", async () => {
    running = await launch(t);
    const { app, page } = running;
    await openVersion(page, "1.40.8");
    const zip = path.join(t.work, "roundtrip.zip");
    await stubDialogs(app, { save: zip });
    await versionMenu(page, "Export sync zip…");
    await page.getByText("Choose where to save", { exact: true }).click();
    await expect(page.getByText("Sync zip exported")).toBeVisible();

    // Add-version page → top-right menu → Import sync zip…
    await stubDialogs(app, { open: zip });
    await page.evaluate(() => { window.location.hash = "#/available-versions"; });
    await page.locator(".top-5.right-5").first().click();
    await page.getByRole("button", { name: "Import sync zip…" }).click();
    await page.getByText("Download as new version", { exact: true }).click();

    await expect(page.getByText("Sync zip imported")).toBeVisible();
    const imported = path.join(t.versions, "1.40.8 (2)");
    expect(fs.readFileSync(path.join(imported, "UserData", "cfg.json"), "utf8")).toBe("{\"a\":1}");
});

test("syncs a version to a sync folder and reports it in sync", async () => {
    running = await launch(t);
    const { app, page } = running;
    await openVersion(page, "1.40.8");
    const syncFolder = path.join(t.work, "sync");
    fs.mkdirSync(syncFolder);
    await stubDialogs(app, { open: syncFolder });

    await versionMenu(page, "Sync instance…");
    await page.getByText("Choose folder", { exact: true }).click();
    await page.getByText("Create", { exact: true }).click();

    await expect(page.getByText("Instance pushed")).toBeVisible();
    const index = JSON.parse(fs.readFileSync(path.join(syncFolder, "instances.json"), "utf8"));
    const [entry] = Object.values(index) as { instanceId: string }[];
    expect(fs.existsSync(path.join(syncFolder, entry.instanceId, "files", "UserData", "cfg.json"))).toBe(true);

    // Settings open from saved state, then fill in the status and replay folders
    await versionMenu(page, "Sync settings…");
    await expect(page.locator("p", { hasText: "Status:" }).getByText("In sync")).toBeVisible();
    await expect(page.getByText("UserData/BeatLeader/Replays/")).toBeVisible();
});
