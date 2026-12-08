import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import zlib from "zlib";
import { pathExists } from "fs-extra";
import { createSyncZip, extractSyncZip } from "main/services/instance-sync/sync-zip";

jest.mock("electron-log", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

/** Minimal zip (stored, no compression) that keeps entry names exactly as given. */
function rawZip(entries: [string, string][]): Buffer {
    const locals: Buffer[] = [];
    const centrals: Buffer[] = [];
    let offset = 0;
    for (const [name, content] of entries) {
        const nameBuf = Buffer.from(name);
        const data = Buffer.from(content);
        const crc = zlib.crc32(data);
        const local = Buffer.alloc(30);
        local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26);
        const central = Buffer.alloc(46);
        central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
        locals.push(local, nameBuf, data);
        centrals.push(central, nameBuf);
        offset += local.length + nameBuf.length + data.length;
    }
    const cd = Buffer.concat(centrals);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
    end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cd, end]);
}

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

    it("rejects a file that is not a zip", async () => {
        const notZip = path.join(base, "x.zip");
        await writeFile(notZip, "not a zip");

        await expect(extractSyncZip(notZip, path.join(base, "d"))).rejects.toMatchObject({ code: "sync-invalid-zip" });
    });

    it("extracts only the entries asked for", async () => {
        const src = path.join(base, "src");
        await mkdir(path.join(src, "inst", "files"), { recursive: true });
        await writeFile(path.join(src, "instances.json"), "{}");
        await writeFile(path.join(src, "inst", "manifest.json"), "{}");
        await writeFile(path.join(src, "inst", "files", "big.bin"), "big");
        const zip = path.join(base, "out.zip");
        await createSyncZip(src, zip);
        const dest = path.join(base, "dest");

        await extractSyncZip(zip, dest, name => name === "instances.json" || name.endsWith("/manifest.json"));

        expect(await pathExists(path.join(dest, "inst", "manifest.json"))).toBe(true);
        expect(await pathExists(path.join(dest, "inst", "files", "big.bin"))).toBe(false);
    });

    it("rejects entries that would land outside the destination", async () => {
        const zip = path.join(base, "evil.zip");
        // archiver sanitises "../" names, so write a minimal stored zip by hand
        await writeFile(zip, rawZip([["instances.json", "ok"], ["../evil.txt", "evil"]]));
        const dest = path.join(base, "dest");

        await expect(extractSyncZip(zip, dest)).rejects.toMatchObject({ code: "sync-invalid-zip" });

        expect(await pathExists(path.join(base, "evil.txt"))).toBe(false);
    });

    it("reports zip writing progress in bytes", async () => {
        const src = path.join(base, "src");
        await mkdir(path.join(src, "inst"), { recursive: true });
        await writeFile(path.join(src, "inst", "a.bin"), Buffer.alloc(200_000, 1));
        const events: [number, number][] = [];

        await createSyncZip(src, path.join(base, "out.zip"), (done, total) => events.push([done, total]));

        expect(events.length).toBeGreaterThan(0);
        expect(events.at(-1)).toEqual([200_000, 200_000]);
    });

    it("reports against the full size from the first event", async () => {
        const src = path.join(base, "src");
        await mkdir(path.join(src, "inst"), { recursive: true });
        for (let i = 0; i < 5; i++) { await writeFile(path.join(src, "inst", `f${i}.bin`), Buffer.alloc(100_000, i)); }
        const events: [number, number][] = [];

        await createSyncZip(src, path.join(base, "out.zip"), (done, total) => events.push([done, total]));

        expect(events.every(([, total]) => total === 500_000)).toBe(true);
        expect(events.some(([done]) => done > 0 && done < 500_000)).toBe(true);
    });

    it("stores already-compressed files without recompressing them", async () => {
        const src = path.join(base, "src");
        await mkdir(src, { recursive: true });
        await writeFile(path.join(src, "song.ogg"), Buffer.alloc(10_000, 7));
        await writeFile(path.join(src, "cfg.json"), Buffer.alloc(10_000, 7));
        const zip = path.join(base, "out.zip");

        await createSyncZip(src, zip);

        const yauzl = await import("yauzl");
        const methods = await new Promise<Record<string, number>>((resolve, reject) => {
            yauzl.open(zip, { lazyEntries: true }, (err, z) => {
                if (err) { reject(err); return; }
                const found: Record<string, number> = {};
                z.on("entry", e => { found[e.fileName] = e.compressionMethod; z.readEntry(); });
                z.on("end", () => resolve(found));
                z.readEntry();
            });
        });
        expect(methods["song.ogg"]).toBe(0);
        expect(methods["cfg.json"]).toBe(8);
    });

    it("can be cancelled and leaves no file behind", async () => {
        const src = path.join(base, "src");
        await mkdir(src, { recursive: true });
        await writeFile(path.join(src, "a.bin"), Buffer.alloc(100_000, 1));
        const abort = new AbortController();
        abort.abort();

        await expect(createSyncZip(src, path.join(base, "out.zip"), undefined, abort.signal)).rejects.toMatchObject({ code: "sync-cancelled" });
        expect(await pathExists(path.join(base, "out.zip"))).toBe(false);
    });
});
