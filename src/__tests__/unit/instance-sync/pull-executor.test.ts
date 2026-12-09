import crypto from "crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import { lastValueFrom } from "rxjs";
import { pathExists } from "fs-extra";
import { FolderSyncStore } from "main/services/instance-sync/folder-sync-store";
import { PullBackup, PullPorts, RemoteStillSyncingError, recoverInterruptedPull, runPull } from "main/services/instance-sync/pull-executor";
import { ManifestContent, SyncManifest } from "main/services/instance-sync/sync-manifest.model";

jest.mock("electron-log", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const sha256 = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const entry = (s: string) => ({ sha256: sha256(s), size: Buffer.byteLength(s) });

describe("runPull", () => {
    let instanceRoot: string;
    let syncRoot: string;
    let backupDir: string;
    let tmp: string;
    let store: FolderSyncStore;
    let ports: jest.Mocked<PullPorts>;

    const put = async (root: string, rel: string, content: string) => {
        const abs = path.join(root, rel);
        await mkdir(path.dirname(abs), { recursive: true });
        await writeFile(abs, content);
        return abs;
    };
    const read = (rel: string) => readFile(path.join(instanceRoot, rel), "utf-8");

    const remoteManifest = (content: Partial<ManifestContent>): SyncManifest => ({
        schemaVersion: 1, instanceId: "inst", name: "n", revision: "r2", parentRevision: "r1", createdAt: "", createdBy: "b",
        game: { version: "1.40.8", store: "steam" }, mods: [], maps: [], models: [], files: {}, ...content,
    });

    const upload = async (rel: string, content: string) => store.writeFile("inst", rel, await put(tmp, rel, content));

    const pull = (remote: SyncManifest, local: ManifestContent, platform?: NodeJS.Platform) =>
        lastValueFrom(runPull({ store, root: instanceRoot, remote, local, ports, backupDir, platform }));

    beforeEach(async () => {
        instanceRoot = await mkdtemp(path.join(os.tmpdir(), "bsm-pull-inst-"));
        syncRoot = await mkdtemp(path.join(os.tmpdir(), "bsm-pull-sync-"));
        backupDir = path.join(await mkdtemp(path.join(os.tmpdir(), "bsm-pull-bak-")), "pull-tmp");
        tmp = await mkdtemp(path.join(os.tmpdir(), "bsm-pull-tmp-"));
        store = new FolderSyncStore(syncRoot);
        ports = {
            ensureReachable: jest.fn().mockResolvedValue(undefined),
            installMods: jest.fn().mockResolvedValue([]),
            uninstallMods: jest.fn().mockResolvedValue(undefined),
            runIpa: jest.fn().mockResolvedValue(undefined),
            downloadMap: jest.fn(async map => `Beat Saber_Data/CustomLevels/${map.folder}`),
            downloadModel: jest.fn().mockResolvedValue(true),
        };
    });

    afterEach(async () => {
        for (const d of [instanceRoot, syncRoot, path.dirname(backupDir), tmp]) {
            await rm(d, { recursive: true, force: true });
        }
    });

    it("writes remote files and deletes local-only files", async () => {
        await put(instanceRoot, "UserData/a.json", "old");
        await put(instanceRoot, "UserData/local.json", "x");
        await upload("UserData/a.json", "new");

        const result = await pull(
            remoteManifest({ files: { "UserData/a.json": entry("new") } }),
            { mods: [], maps: [], models: [], files: { "UserData/a.json": entry("old"), "UserData/local.json": entry("x") } },
        );

        expect(await read("UserData/a.json")).toBe("new");
        expect(await pathExists(path.join(instanceRoot, "UserData/local.json"))).toBe(false);
        expect(result.data.missingUpstream).toEqual([]);
        expect(await pathExists(backupDir)).toBe(false);
    });

    it("aborts without changes when the remote is still syncing", async () => {
        await put(instanceRoot, "UserData/a.json", "old");

        await expect(pull(
            remoteManifest({ files: { "UserData/new.json": entry("new") }, mods: [{ modId: 1, versionId: 1, name: "A", version: "1", paths: [] }] }),
            { mods: [], maps: [], models: [], files: { "UserData/a.json": entry("old") } },
        )).rejects.toBeInstanceOf(RemoteStillSyncingError);

        expect(await read("UserData/a.json")).toBe("old");
        expect(ports.installMods).not.toHaveBeenCalled();
        expect(ports.uninstallMods).not.toHaveBeenCalled();
    });

    it("rolls back every in-scope file on mid-apply failure", async () => {
        await put(instanceRoot, "UserData/a.json", "old");
        await put(instanceRoot, "UserData/gone.json", "keep me");
        await put(instanceRoot, "CustomSabers/old.saber", "saber");
        await upload("UserData/a.json", "new");
        await upload("UserData/added.json", "added");
        ports.downloadModel.mockRejectedValue(new Error("network down"));

        await expect(pull(
            remoteManifest({
                files: { "UserData/a.json": entry("new"), "UserData/added.json": entry("added") },
                models: [{ type: "saber" as never, hash: "m", file: "CustomSabers/new.saber" }],
            }),
            {
                mods: [], maps: [],
                models: [{ type: "saber" as never, hash: "o", file: "CustomSabers/old.saber" }],
                files: { "UserData/a.json": entry("old"), "UserData/gone.json": entry("keep me") },
            },
        )).rejects.toThrow("network down");

        expect(await read("UserData/a.json")).toBe("old");
        expect(await read("UserData/gone.json")).toBe("keep me");
        expect(await read("CustomSabers/old.saber")).toBe("saber");
        expect(await pathExists(path.join(instanceRoot, "UserData/added.json"))).toBe(false);
    });

    it("reports missing upstream items and applies the rest", async () => {
        await upload("UserData/a.json", "new");
        ports.downloadMap.mockImplementation(async map => (map.hash === "gone" ? null : `Beat Saber_Data/CustomLevels/${map.folder}`));

        const result = await pull(
            remoteManifest({ files: { "UserData/a.json": entry("new") }, maps: [{ hash: "gone", folder: "G" }, { hash: "ok", folder: "O" }] }),
            { mods: [], maps: [], models: [], files: {} },
        );

        expect(result.data.missingUpstream).toEqual([{ kind: "map", id: "gone", label: "G" }]);
        expect(await read("UserData/a.json")).toBe("new");
    });

    it("writes through a symlinked CustomLevels folder", async () => {
        const shared = await mkdtemp(path.join(os.tmpdir(), "bsm-pull-shared-"));
        await put(shared, "OldMap/info.dat", "old map");
        await mkdir(path.join(instanceRoot, "Beat Saber_Data"), { recursive: true });
        const link = path.join(instanceRoot, "Beat Saber_Data", "CustomLevels");
        await symlink(shared, link, "junction");
        await upload("Beat Saber_Data/CustomLevels/Edited/info.dat", "edited");

        await pull(
            remoteManifest({ files: { "Beat Saber_Data/CustomLevels/Edited/info.dat": entry("edited") } }),
            { mods: [], maps: [{ hash: "old", folder: "OldMap" }], models: [], files: {} },
        );

        expect((await lstat(link)).isSymbolicLink()).toBe(true);
        expect(await readFile(path.join(shared, "Edited", "info.dat"), "utf-8")).toBe("edited");
        expect(await pathExists(path.join(shared, "OldMap"))).toBe(false);
        await rm(shared, { recursive: true, force: true });
    });

    it("runs mod changes then IPA", async () => {
        const order: string[] = [];
        ports.uninstallMods.mockImplementation(async () => { order.push("uninstall"); });
        ports.installMods.mockImplementation(async () => { order.push("install"); return []; });
        ports.runIpa.mockImplementation(async () => { order.push("ipa"); });

        await pull(
            remoteManifest({ mods: [{ modId: 3, versionId: 30, name: "C", version: "1", paths: [] }] }),
            { mods: [{ modId: 2, versionId: 20, name: "B", version: "1", paths: [] }], maps: [], models: [], files: {} },
        );

        expect(order).toEqual(["uninstall", "install", "ipa"]);
        expect(ports.uninstallMods).toHaveBeenCalledWith([2]);
    });

    it("aborts without changes when upstream services are unreachable (C1)", async () => {
        await put(instanceRoot, "UserData/a.json", "old");
        await upload("UserData/a.json", "new");
        ports.ensureReachable.mockRejectedValue(new Error("offline"));

        await expect(pull(
            remoteManifest({ files: { "UserData/a.json": entry("new") }, maps: [{ hash: "h", folder: "M" }] }),
            { mods: [], maps: [], models: [], files: { "UserData/a.json": entry("old") } },
        )).rejects.toThrow("offline");

        expect(await read("UserData/a.json")).toBe("old");
        expect(ports.downloadMap).not.toHaveBeenCalled();
    });

    it("uninstalls mods before writing files so uploaded mod files survive (I1)", async () => {
        await put(instanceRoot, "Plugins/X.dll", "beatmods X");
        await upload("Plugins/X.dll", "edited X");
        ports.uninstallMods.mockImplementation(async () => { await rm(path.join(instanceRoot, "Plugins/X.dll"), { force: true }); });

        await pull(
            remoteManifest({ files: { "Plugins/X.dll": entry("edited X") } }),
            { mods: [{ modId: 9, versionId: 90, name: "X", version: "1", paths: ["Plugins/X.dll"] }], maps: [], models: [], files: {} },
        );

        expect(await read("Plugins/X.dll")).toBe("edited X");
    });

    it("reports mods that could not be installed (I3)", async () => {
        const wanted = { modId: 3, versionId: 30, name: "C", version: "1", paths: [] as string[] };
        ports.installMods.mockResolvedValue([wanted]);

        const result = await pull(remoteManifest({ mods: [wanted] }), { mods: [], maps: [], models: [], files: {} });

        expect(result.data.missingUpstream).toEqual([{ kind: "mod", id: "30", label: "C 1" }]);
    });

    it("rolls back the folder a map download actually created (I12)", async () => {
        ports.downloadMap.mockImplementation(async () => {
            await put(instanceRoot, "Beat Saber_Data/CustomLevels/abc (Real Name)/info.dat", "map");
            return "Beat Saber_Data/CustomLevels/abc (Real Name)";
        });
        ports.downloadModel.mockRejectedValue(new Error("boom"));

        await expect(pull(
            remoteManifest({ maps: [{ hash: "h", folder: "Manifest Name" }], models: [{ type: "saber" as never, hash: "m", file: "CustomSabers/n.saber" }] }),
            { mods: [], maps: [], models: [], files: {} },
        )).rejects.toThrow("boom");

        expect(await pathExists(path.join(instanceRoot, "Beat Saber_Data/CustomLevels/abc (Real Name)"))).toBe(false);
    });

    it.each([
        ["parent traversal", { files: { "../evil.txt": entry("x") } }],
        ["absolute path", { files: { "/etc/evil": entry("x") } }],
        ["out-of-scope file", { files: { "metadata.config": entry("x") } }],
        ["game build file", { files: { "Beat Saber_Data/Managed/Main.dll": entry("x") } }],
        ["map folder traversal", { maps: [{ hash: "h", folder: "../../x" }] }],
        ["model outside model folders", { models: [{ type: "saber" as never, hash: "m", file: "UserData/x.saber" }] }],
    ])("rejects unsafe manifest content: %s (I9)", async (_label, content) => {
        await expect(pull(remoteManifest(content as Partial<ManifestContent>), { mods: [], maps: [], models: [], files: {} }))
            .rejects.toMatchObject({ code: "sync-invalid-manifest" });
        expect(ports.downloadMap).not.toHaveBeenCalled();
    });

    it.each([
        ["case collision", { "UserData/A.json": entry("a"), "UserData/a.json": entry("b") }],
        ["illegal character", { "UserData/bad:name.json": entry("a") }],
        ["trailing dot", { "UserData/name.": entry("a") }],
    ])("rejects names Windows cannot hold: %s (I10)", async (_label, files) => {
        await expect(pull(remoteManifest({ files }), { mods: [], maps: [], models: [], files: {} }, "win32"))
            .rejects.toMatchObject({ code: "sync-incompatible-names" });
    });

    it("recovers an interrupted pull from its journal (I5)", async () => {
        await put(instanceRoot, "UserData/a.json", "before");
        const backup = new PullBackup(instanceRoot, backupDir);
        await backup.track("UserData/a.json");
        await backup.track("UserData/new.json");
        await put(instanceRoot, "UserData/a.json", "half written");
        await put(instanceRoot, "UserData/new.json", "partial");
        // process "crashes" here: no restore, no discard

        await recoverInterruptedPull(backupDir);

        expect(await read("UserData/a.json")).toBe("before");
        expect(await pathExists(path.join(instanceRoot, "UserData/new.json"))).toBe(false);
        expect(await pathExists(backupDir)).toBe(false);
    });

    it("reports bytes downloaded for uploaded files", async () => {
        await upload("UserData/a.json", "12345");
        await upload("UserData/b.json", "123");
        const events: { extra?: { phase: string; done: number; total: number; unit: string } }[] = [];

        await new Promise<void>((resolve, reject) => {
            runPull({ store, root: instanceRoot, remote: remoteManifest({ files: { "UserData/a.json": entry("12345"), "UserData/b.json": entry("123") } }), local: { mods: [], maps: [], models: [], files: {} }, ports, backupDir })
                .subscribe({ next: e => events.push(e as typeof events[number]), error: reject, complete: resolve });
        });

        expect(events.filter(e => e.extra?.phase === "download").at(-1).extra).toEqual({ phase: "download", done: 8, total: 8, unit: "bytes" });
    });

    it("reports maps downloaded one by one", async () => {
        ports.downloadMap.mockImplementation(async map => `Beat Saber_Data/CustomLevels/${map.folder}`);
        const events: { extra?: { phase: string; done: number; total: number } }[] = [];

        await new Promise<void>((resolve, reject) => {
            runPull({ store, root: instanceRoot, remote: remoteManifest({ maps: [{ hash: "a", folder: "A" }, { hash: "b", folder: "B" }, { hash: "c", folder: "C" }] }), local: { mods: [], maps: [], models: [], files: {} }, ports, backupDir })
                .subscribe({ next: e => events.push(e as typeof events[number]), error: reject, complete: resolve });
        });

        const maps = events.filter(e => e.extra?.phase === "map-downloads").map(e => [e.extra.done, e.extra.total]);
        expect(maps).toEqual([[0, 3], [1, 3], [2, 3], [3, 3]]);
    });
});

describe("PullBackup", () => {
    it("restores files inside a tracked folder with their original modification times", async () => {
        const dir = await mkdtemp(path.join(os.tmpdir(), "bsm-backup-"));
        const root = path.join(dir, "root");
        const song = path.join(root, "CustomLevels", "map", "song.ogg");
        await mkdir(path.dirname(song), { recursive: true });
        await writeFile(song, "original");
        const before = (await stat(song)).mtimeMs;

        const backup = new PullBackup(root, path.join(dir, "backup"));
        await backup.track("CustomLevels/map");
        await rm(path.join(root, "CustomLevels", "map"), { recursive: true });
        await new Promise(resolve => { setTimeout(resolve, 20); });
        await backup.restore();

        expect(await readFile(song, "utf-8")).toBe("original");
        expect(Math.trunc((await stat(song)).mtimeMs)).toBe(Math.trunc(before));
        await rm(dir, { recursive: true, force: true });
    });
});
