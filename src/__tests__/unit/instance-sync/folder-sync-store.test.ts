import crypto from "crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import { pathExists } from "fs-extra";
import { FolderSyncStore } from "main/services/instance-sync/folder-sync-store";
import { SyncManifest } from "main/services/instance-sync/sync-manifest.model";

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

const manifest = (instanceId: string, revision = "r1"): SyncManifest => ({
    schemaVersion: 1,
    instanceId,
    name: "1.40.8 Tournament",
    revision,
    parentRevision: null,
    createdAt: "2026-12-05T00:00:00.000Z",
    createdBy: "machine-a",
    game: { version: "1.40.8", store: "steam", steamManifest: "123" },
    mods: [],
    maps: [],
    models: [],
    files: { "UserData/cfg.json": { sha256: sha256("cfg"), size: 3 } },
});

describe("FolderSyncStore", () => {
    let root: string;
    let src: string;
    let store: FolderSyncStore;

    beforeEach(async () => {
        root = await mkdtemp(path.join(os.tmpdir(), "bsm-sync-store-"));
        src = await mkdtemp(path.join(os.tmpdir(), "bsm-sync-src-"));
        store = new FolderSyncStore(root);
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
        await rm(src, { recursive: true, force: true });
    });

    const srcFile = async (name: string, content: string) => {
        const p = path.join(src, name);
        await writeFile(p, content);
        return p;
    };

    it("round-trips manifest and index", async () => {
        await store.writeManifest(manifest("id-1"));
        await store.writeIndexEntry({ instanceId: "id-1", name: "A", gameVersion: "1.40.8", revision: "r1", updatedAt: "t" });
        await store.writeIndexEntry({ instanceId: "id-2", name: "B", gameVersion: "1.40.8", revision: "r9", updatedAt: "t" });

        expect(await store.readManifest("id-1")).toEqual(manifest("id-1"));
        expect(Object.keys(await store.readIndex()).sort()).toEqual(["id-1", "id-2"]);
    });

    it("returns null / empty when nothing exists", async () => {
        expect(await store.readManifest("nope")).toBeNull();
        expect(await store.readIndex()).toEqual({});
    });

    it("writeManifest leaves no temp file", async () => {
        await store.writeManifest(manifest("id-1"));

        expect((await readdir(path.join(root, "id-1"))).filter(f => f.endsWith(".tmp"))).toEqual([]);
    });

    it("stores uploaded files at their real paths", async () => {
        await store.writeFile("id-1", "Plugins/Old.dll", await srcFile("old", "OLD"));

        expect(await readFile(path.join(root, "id-1", "files", "Plugins", "Old.dll"), "utf-8")).toBe("OLD");
    });

    it("reads uploaded files back", async () => {
        await store.writeFile("id-1", "UserData/cfg.json", await srcFile("cfg", "cfg"));
        const dest = path.join(src, "copy");

        await store.readFileTo("id-1", "UserData/cfg.json", dest);

        expect(await readFile(dest, "utf-8")).toBe("cfg");
    });

    it("hasFile is false on size or hash mismatch", async () => {
        await store.writeFile("id-1", "UserData/cfg.json", await srcFile("cfg", "cfg"));

        expect(await store.hasFile("id-1", "UserData/cfg.json", { sha256: sha256("cfg"), size: 3 })).toBe(true);
        expect(await store.hasFile("id-1", "UserData/cfg.json", { sha256: sha256("cfg!"), size: 4 })).toBe(false);
        expect(await store.hasFile("id-1", "UserData/cfg.json", { sha256: "bad", size: 3 })).toBe(false);
        expect(await store.hasFile("id-1", "UserData/missing.json", { sha256: "x", size: 1 })).toBe(false);
    });

    it("archiveToHistory moves files and writes the manifest", async () => {
        await store.writeFile("id-1", "Plugins/Old.dll", await srcFile("old", "OLD"));

        await store.archiveToHistory("id-1", "r1", ["Plugins/Old.dll"], manifest("id-1"));

        expect(await readFile(path.join(root, "id-1", "history", "r1", "Plugins", "Old.dll"), "utf-8")).toBe("OLD");
        expect(await pathExists(path.join(root, "id-1", "history", "r1", "manifest.json"))).toBe(true);
        expect(await pathExists(path.join(root, "id-1", "files", "Plugins", "Old.dll"))).toBe(false);
    });

    it("ensureReadme creates README.txt once", async () => {
        await store.ensureReadme("id-1");
        const readme = path.join(root, "id-1", "README.txt");
        const first = await stat(readme);
        await new Promise(resolve => { setTimeout(resolve, 20); });

        await store.ensureReadme("id-1");

        expect((await readFile(readme, "utf-8")).length).toBeGreaterThan(0);
        expect((await stat(readme)).mtimeMs).toBe(first.mtimeMs);
    });

    it("detects sync-client conflict copies", async () => {
        await store.writeManifest(manifest("id-1"));
        await writeFile(path.join(root, "id-1", "manifest (conflicted copy).json"), "{}");
        await writeFile(path.join(root, "id-1", "manifest-DESKTOP-ABC.json"), "{}");
        await mkdir(root, { recursive: true });
        await writeFile(path.join(root, "instances (1).json"), "{}");

        const copies = await store.findConflictCopies("id-1");

        expect(copies.map(c => path.basename(c)).sort()).toEqual(["instances (1).json", "manifest (conflicted copy).json", "manifest-DESKTOP-ABC.json"]);
    });

    it("archives conflict copies so they stop reporting a conflict (I7)", async () => {
        await store.writeManifest(manifest("id-1"));
        await writeFile(path.join(root, "id-1", "manifest (conflicted copy).json"), "{}");
        await writeFile(path.join(root, "instances (1).json"), "{}");

        await store.archiveConflictCopies("id-1");

        expect(await store.findConflictCopies("id-1")).toEqual([]);
        const archived = await readdir(path.join(root, "id-1", "history", "conflict-copies"));
        expect(archived).toHaveLength(1);
    });

    it("treats a half-written manifest as not yet synced (I6)", async () => {
        await mkdir(path.join(root, "id-1"), { recursive: true });
        await writeFile(path.join(root, "id-1", "manifest.json"), "{\"schemaVersion\": 1, \"inst");

        await expect(store.readManifest("id-1")).rejects.toMatchObject({ code: "sync-remote-still-syncing" });
    });

    it("reads a history manifest", async () => {
        await store.archiveToHistory("id-1", "r1", [], manifest("id-1"));

        expect(await store.readHistoryManifest("id-1", "r1")).toEqual(manifest("id-1"));
        expect(await store.readHistoryManifest("id-1", "nope")).toBeNull();
    });

    it("hasFile trusts the hash cache while size and mtime are unchanged", async () => {
        const entries = new Map<string, string>();
        const cache = {
            get: (p: string, s: number, m: number) => entries.get(`${p}|${s}|${m}`),
            set: (p: string, s: number, m: number, h: string) => { entries.set(`${p}|${s}|${m}`, h); },
        };
        const cached = new FolderSyncStore(root, { hashCache: cache });
        await cached.writeFile("id-1", "UserData/cfg.json", await srcFile("cfg", "cfg"));
        const remotePath = path.join(root, "id-1", "files", "UserData", "cfg.json");
        const st = await stat(remotePath);
        cache.set(remotePath, st.size, st.mtimeMs, "seeded");

        expect(await cached.hasFile("id-1", "UserData/cfg.json", { sha256: "seeded", size: 3 })).toBe(true);

        await utimes(remotePath, new Date(), new Date(Date.now() + 5000));
        expect(await cached.hasFile("id-1", "UserData/cfg.json", { sha256: "seeded", size: 3 })).toBe(false);
        expect(await cached.hasFile("id-1", "UserData/cfg.json", { sha256: sha256("cfg"), size: 3 })).toBe(true);
    });

    it("prunes history to the newest revisions", async () => {
        for (let i = 1; i <= 12; i++) {
            await store.archiveToHistory("id-1", `r${i}`, [], { ...manifest("id-1", `r${i}`), createdAt: new Date(Date.UTC(2026, 0, i)).toISOString() });
        }
        await mkdir(path.join(root, "id-1", "history", "conflict-copies"), { recursive: true });

        await store.pruneHistory("id-1", 10);

        const left = (await readdir(path.join(root, "id-1", "history"))).sort();
        expect(left).toEqual(["conflict-copies", ...Array.from({ length: 10 }, (_, i) => `r${i + 3}`)].sort());
    });

    it("finds a file of the live revision in history after an interrupted push (C1)", async () => {
        await store.writeFile("id-1", "UserData/cfg.json", await srcFile("v1", "v1"));
        await store.archiveToHistory("id-1", "r1", ["UserData/cfg.json"], manifest("id-1"));
        const expected = { sha256: sha256("v1"), size: 2 };

        expect(await store.hasFile("id-1", "UserData/cfg.json", expected)).toBe(false);
        expect(await store.hasFile("id-1", "UserData/cfg.json", expected, "r1")).toBe(true);
        const dest = path.join(src, "out.json");
        await store.readFileTo("id-1", "UserData/cfg.json", dest, { expected, revision: "r1" });
        expect(await readFile(dest, "utf-8")).toBe("v1");
    });
});
