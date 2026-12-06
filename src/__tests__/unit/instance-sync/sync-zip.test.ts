import { createWriteStream } from "fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import archiver from "archiver";
import { pathExists } from "fs-extra";
import { createSyncZip, extractSyncZip } from "main/services/instance-sync/sync-zip";

jest.mock("electron-log", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

describe("sync zip helpers", () => {
    let base: string;

    beforeEach(async () => { base = await mkdtemp(path.join(os.tmpdir(), "bsm-sync-zip-")); });
    afterEach(async () => { await rm(base, { recursive: true, force: true }); });

    it("round-trips a sync folder layout", async () => {
        const src = path.join(base, "src");
        await mkdir(path.join(src, "inst", "files", "UserData"), { recursive: true });
        await writeFile(path.join(src, "instances.json"), "{}");
        await writeFile(path.join(src, "inst", "files", "UserData", "cfg.json"), "cfg");
        const zip = path.join(base, "out.zip");

        await createSyncZip(src, zip);
        const dest = path.join(base, "dest");
        await extractSyncZip(zip, dest);

        expect((await readdir(dest)).sort()).toEqual(["inst", "instances.json"]);
        expect(await readFile(path.join(dest, "inst", "files", "UserData", "cfg.json"), "utf-8")).toBe("cfg");
    });

    it("skips entries that would land outside the destination", async () => {
        const zip = path.join(base, "evil.zip");
        await new Promise<void>((resolve, reject) => {
            const out = createWriteStream(zip);
            const archive = archiver("zip");
            out.on("close", () => resolve());
            archive.on("error", reject);
            archive.pipe(out);
            archive.append("ok", { name: "instances.json" });
            archive.append("evil", { name: "../evil.txt" });
            archive.finalize();
        });
        const dest = path.join(base, "dest");

        await extractSyncZip(zip, dest).catch((): void => undefined);

        expect(await pathExists(path.join(base, "evil.txt"))).toBe(false);
    });
});
