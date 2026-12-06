import crypto from "crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import { lastValueFrom } from "rxjs";
import { pathExists } from "fs-extra";
import { FolderSyncStore } from "main/services/instance-sync/folder-sync-store";
import { PullPorts, RemoteStillSyncingError, runPull } from "main/services/instance-sync/pull-executor";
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

    const pull = (remote: SyncManifest, local: ManifestContent) =>
        lastValueFrom(runPull({ store, root: instanceRoot, remote, local, ports, backupDir }));

    beforeEach(async () => {
        instanceRoot = await mkdtemp(path.join(os.tmpdir(), "bsm-pull-inst-"));
        syncRoot = await mkdtemp(path.join(os.tmpdir(), "bsm-pull-sync-"));
        backupDir = path.join(await mkdtemp(path.join(os.tmpdir(), "bsm-pull-bak-")), "pull-tmp");
        tmp = await mkdtemp(path.join(os.tmpdir(), "bsm-pull-tmp-"));
        store = new FolderSyncStore(syncRoot);
        ports = {
            installMods: jest.fn().mockResolvedValue(undefined),
            uninstallMods: jest.fn().mockResolvedValue(undefined),
            runIpa: jest.fn().mockResolvedValue(undefined),
            downloadMap: jest.fn().mockResolvedValue(true),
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
            remoteManifest({ files: { "UserData/new.json": entry("new") }, mods: [{ modId: 1, versionId: 1, name: "A", version: "1" }] }),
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
        ports.downloadMap.mockImplementation(async map => map.hash !== "gone");

        const result = await pull(
            remoteManifest({ files: { "UserData/a.json": entry("new") }, maps: [{ hash: "gone", folder: "G" }, { hash: "ok", folder: "O" }] }),
            { mods: [], maps: [], models: [], files: {} },
        );

        expect(result.data.missingUpstream).toEqual([{ kind: "map", id: "gone" }]);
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
        ports.installMods.mockImplementation(async () => { order.push("install"); });
        ports.runIpa.mockImplementation(async () => { order.push("ipa"); });

        await pull(
            remoteManifest({ mods: [{ modId: 3, versionId: 30, name: "C", version: "1" }] }),
            { mods: [{ modId: 2, versionId: 20, name: "B", version: "1" }], maps: [], models: [], files: {} },
        );

        expect(order).toEqual(["uninstall", "install", "ipa"]);
        expect(ports.uninstallMods).toHaveBeenCalledWith([2]);
    });
});
