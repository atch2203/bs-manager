import crypto from "crypto";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import { GoogleDriveSyncStore } from "main/services/instance-sync/google-drive-sync-store";
import { RemoteStillSyncingError } from "main/services/instance-sync/sync-errors";
import { SyncManifest } from "main/services/instance-sync/sync-manifest.model";
import { FakeDriveApi } from "test-support/fake-drive-api";
import { DriveFile } from "main/services/instance-sync/drive-api";

/** A fake that also lists everything at once, and makes folder creation slow enough to race. */
class BulkFakeDriveApi extends FakeDriveApi {
    public async listAll(): Promise<DriveFile[]> {
        this.calls.push("listAll");
        return [...this.nodes.values()].map(n => ({ ...this.toFile(n), parents: [n.parent] }));
    }

    public async createFolder(parentId: string, name: string): Promise<DriveFile> {
        await new Promise(resolve => { setTimeout(resolve, 5); });
        return super.createFolder(parentId, name);
    }
}

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

const manifest = (instanceId: string, revision = "r1", createdAt = "2026-12-05T00:00:00.000Z"): SyncManifest => ({
    schemaVersion: 1, instanceId, name: "T", revision, parentRevision: null, createdAt, createdBy: "pc",
    game: { version: "1.40.8", store: "steam" }, mods: [], maps: [], models: [],
    files: { "UserData/cfg.json": { sha256: sha256("cfg"), size: 3 } },
});

describe("GoogleDriveSyncStore", () => {
    let drive: FakeDriveApi;
    let store: GoogleDriveSyncStore;
    let tmp: string;

    const src = async (name: string, content: string) => {
        const p = path.join(tmp, name);
        await writeFile(p, content);
        return p;
    };

    beforeEach(async () => {
        drive = new FakeDriveApi();
        store = new GoogleDriveSyncStore(drive, drive.rootId);
        tmp = await mkdtemp(path.join(os.tmpdir(), "bsm-gdrive-"));
    });
    afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

    it("round-trips manifest and index", async () => {
        await store.writeManifest(manifest("id-1"));
        await store.writeIndexEntry({ instanceId: "id-1", name: "A", gameVersion: "1.40.8", revision: "r1", updatedAt: "t" });
        await store.writeIndexEntry({ instanceId: "id-2", name: "B", gameVersion: "1.40.8", revision: "r1", updatedAt: "t" });
        await store.writeManifest({ ...manifest("id-1"), revision: "r2" });

        expect((await store.readManifest("id-1")).revision).toBe("r2");
        expect(Object.keys(await store.readIndex()).sort()).toEqual(["id-1", "id-2"]);
        expect(drive.childrenOf(drive.at("id-1").id).filter(n => n.name === "manifest.json")).toHaveLength(1);
    });

    describe("with a bulk listing", () => {
        it("lists the whole tree once instead of folder by folder", async () => {
            const bulk = new BulkFakeDriveApi();
            const writer = new GoogleDriveSyncStore(bulk, bulk.rootId);
            for (const p of ["UserData/a/1.json", "UserData/b/2.json", "Playlists/x.bplist"]) {
                await writer.writeFile("id-1", p, await src("f", "content"));
            }
            bulk.calls.length = 0;

            const reader = new GoogleDriveSyncStore(bulk, bulk.rootId);
            for (const p of ["UserData/a/1.json", "UserData/b/2.json", "Playlists/x.bplist"]) {
                expect(await reader.hasFile("id-1", p, { sha256: sha256("content"), size: 7 })).toBe(true);
            }
            expect(await reader.hasFile("id-1", "UserData/c/missing.json", { sha256: "x", size: 1 })).toBe(false);
            expect(bulk.calls.filter(c => c === "listAll")).toHaveLength(1);
            expect(bulk.calls).not.toContain("listChildren");
        });

        it("parallel uploads into a new folder create it once and keep every file", async () => {
            const bulk = new BulkFakeDriveApi();
            const writer = new GoogleDriveSyncStore(bulk, bulk.rootId);
            const files = Array.from({ length: 8 }, (_, i) => `UserData/New/f${i}.json`);

            await Promise.all(files.map(async p => writer.writeFile("id-1", p, await src(path.basename(p), p))));

            expect(bulk.childrenOf(bulk.at("id-1/files/UserData").id).filter(n => n.name === "New")).toHaveLength(1);
            expect(bulk.childrenOf(bulk.at("id-1/files/UserData/New").id)).toHaveLength(8);
            for (const p of files) {
                expect(await writer.hasFile("id-1", p, { sha256: sha256(p), size: p.length })).toBe(true);
            }
        });
    });

    it("returns null / empty when nothing exists", async () => {
        expect(await store.readManifest("nope")).toBeNull();
        expect(await store.readIndex()).toEqual({});
    });

    it("treats a half-written manifest as still syncing", async () => {
        const inst = (await drive.createFolder(drive.rootId, "id-1")).id;
        drive.putFile(inst, "manifest.json", "{\"schema");

        await expect(store.readManifest("id-1")).rejects.toBeInstanceOf(RemoteStillSyncingError);
    });

    it("stores uploaded files at their real paths and reads them back", async () => {
        await store.writeFile("id-1", "UserData/Mod's \\Cfg/cfg.json", await src("cfg", "cfg"));
        await store.writeFile("id-1", "UserData/Mod's \\Cfg/cfg.json", await src("cfg2", "cfg2"));

        expect(drive.at("id-1/files/UserData/Mod's \\Cfg/cfg.json")).toBeDefined();
        expect(drive.childrenOf(drive.at("id-1/files/UserData/Mod's \\Cfg").id)).toHaveLength(1);
        const dest = path.join(tmp, "out", "cfg.json");
        await store.readFileTo("id-1", "UserData/Mod's \\Cfg/cfg.json", dest);
        expect(await readFile(dest, "utf-8")).toBe("cfg2");
    });

    it("checks files by size and Drive's sha256 without downloading", async () => {
        await store.writeFile("id-1", "UserData/cfg.json", await src("cfg", "cfg"));
        drive.calls.length = 0;

        expect(await store.hasFile("id-1", "UserData/cfg.json", { sha256: sha256("cfg"), size: 3 })).toBe(true);
        expect(await store.hasFile("id-1", "UserData/cfg.json", { sha256: "bad", size: 3 })).toBe(false);
        expect(await store.hasFile("id-1", "UserData/missing.json", { sha256: "x", size: 1 })).toBe(false);
        expect(drive.calls).not.toContain("downloadTo");
        expect(drive.calls).not.toContain("downloadText");
    });

    it("archives files to history with that revision's manifest", async () => {
        await store.writeFile("id-1", "Plugins/Old.dll", await src("old", "OLD"));

        await store.archiveToHistory("id-1", "r1", ["Plugins/Old.dll"], manifest("id-1"));

        expect(drive.at("id-1/history/r1/Plugins/Old.dll")).toBeDefined();
        expect(drive.at("id-1/files/Plugins/Old.dll")).toBeUndefined();
        expect((await store.readHistoryManifest("id-1", "r1")).revision).toBe("r1");
        expect(await store.readHistoryManifest("id-1", "nope")).toBeNull();
    });

    it("prunes history to the newest revisions", async () => {
        for (let i = 1; i <= 12; i++) {
            await store.archiveToHistory("id-1", `r${i}`, [], manifest("id-1", `r${i}`, new Date(Date.UTC(2026, 0, i)).toISOString()));
        }
        const history = drive.at("id-1/history").id;
        await drive.createFolder(history, "conflict-copies");

        await store.pruneHistory("id-1", 10);

        expect(drive.childrenOf(history).map(n => n.name).sort()).toEqual(["conflict-copies", ...Array.from({ length: 10 }, (_, i) => `r${i + 3}`)].sort());
    });

    it("creates README.txt once", async () => {
        await store.ensureReadme("id-1");
        await store.ensureReadme("id-1");

        expect(drive.childrenOf(drive.at("id-1").id).filter(n => n.name === "README.txt")).toHaveLength(1);
    });

    it("reports and archives duplicate manifests and indexes as conflict copies", async () => {
        await store.writeManifest(manifest("id-1"));
        const inst = drive.at("id-1").id;
        drive.putFile(inst, "manifest.json", JSON.stringify({ ...manifest("id-1"), revision: "other-pc" }));
        drive.putFile(drive.rootId, "instances.json", "{}");
        drive.putFile(drive.rootId, "instances.json", "{}");

        expect(await store.findConflictCopies("id-1")).toHaveLength(2);

        await store.archiveConflictCopies("id-1");

        expect(await store.findConflictCopies("id-1")).toEqual([]);
        expect(drive.childrenOf(inst).filter(n => n.name === "manifest.json")).toHaveLength(1);
    });

    it("finds a file of the live revision in history after an interrupted push (C1)", async () => {
        await store.writeFile("id-1", "UserData/cfg.json", await src("v1", "v1"));
        await store.archiveToHistory("id-1", "r1", ["UserData/cfg.json"], manifest("id-1"));
        await store.writeFile("id-1", "UserData/cfg.json", await src("v2", "v2-partial"));
        const expected = { sha256: sha256("v1"), size: 2 };

        expect(await store.hasFile("id-1", "UserData/cfg.json", expected)).toBe(false);
        expect(await store.hasFile("id-1", "UserData/cfg.json", expected, "r1")).toBe(true);
        const dest = path.join(tmp, "out.json");
        await store.readFileTo("id-1", "UserData/cfg.json", dest, { expected, revision: "r1" });
        expect(await readFile(dest, "utf-8")).toBe("v1");
    });

    it("looks up files with one listing per folder, not one query per file (I1)", async () => {
        for (let i = 0; i < 20; i++) {
            await store.writeFile("id-1", `UserData/f${i}.json`, await src(`f${i}`, `c${i}`));
        }
        const fresh = new GoogleDriveSyncStore(drive, drive.rootId);
        drive.calls.length = 0;

        for (let i = 0; i < 20; i++) {
            await fresh.hasFile("id-1", `UserData/f${i}.json`, { sha256: sha256(`c${i}`), size: 2 });
        }

        expect(drive.calls.filter(c => c === "findChildren")).toHaveLength(0);
        expect(drive.calls.filter(c => c === "listChildren").length).toBeLessThanOrEqual(4);
    });

    it("uses the oldest of duplicate folders on every PC", async () => {
        const older = (await drive.createFolder(drive.rootId, "id-1")).id;
        const newer = (await drive.createFolder(drive.rootId, "id-1")).id;
        drive.putFile(older, "manifest.json", JSON.stringify(manifest("id-1", "in-older")));
        drive.putFile(newer, "manifest.json", JSON.stringify(manifest("id-1", "in-newer")));

        expect((await new GoogleDriveSyncStore(drive, drive.rootId).readManifest("id-1")).revision).toBe("in-older");
    });
});
