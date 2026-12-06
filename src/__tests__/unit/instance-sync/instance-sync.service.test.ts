import crypto from "crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import { lastValueFrom } from "rxjs";
import { pathExists } from "fs-extra";
import { InstanceSyncDeps, InstanceSyncService } from "main/services/instance-sync/instance-sync.service";
import { FolderSyncStore } from "main/services/instance-sync/folder-sync-store";
import { SyncStateRepository } from "main/services/instance-sync/sync-state.repository";
import { BSVersion, BSVersionMetadata } from "shared/bs-version.interface";
import { BsStore } from "shared/models/bs-store.enum";

jest.mock("electron-log", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

describe("InstanceSyncService", () => {
    let base: string;
    let versionsDir: string;
    let syncRoot: string;
    let metadata: Map<string, BSVersionMetadata>;
    let installed: BSVersion[];
    let deps: InstanceSyncDeps;
    let service: InstanceSyncService;

    const folderOf = (v: BSVersion) => path.join(versionsDir, v.name ?? v.BSVersion);
    const put = async (v: BSVersion, rel: string, content: string) => {
        const abs = path.join(folderOf(v), rel);
        await mkdir(path.dirname(abs), { recursive: true });
        await writeFile(abs, content);
    };
    const v1408: BSVersion = { BSVersion: "1.40.8", BSManifest: "m1408" };

    const fakeConfig = () => {
        const data = new Map<string, unknown>();
        return { get: <T>(k: string) => data.get(k) as T, set: (k: string, v: unknown) => { data.set(k, v); } };
    };

    beforeEach(async () => {
        base = await mkdtemp(path.join(os.tmpdir(), "bsm-sync-svc-"));
        versionsDir = path.join(base, "versions");
        syncRoot = path.join(base, "sync");
        metadata = new Map();
        installed = [v1408];
        await put(v1408, "UserData/cfg.json", "v1");

        deps = {
            versions: {
                getVersionPath: async v => folderOf(v),
                getAllVersionMetadata: async v => metadata.get(folderOf(v)) ?? ({ id: "x", store: BsStore.STEAM } as BSVersionMetadata),
                setVersionSyncInstanceId: async (v, id) => {
                    const m = { ...(metadata.get(folderOf(v)) ?? ({ id: "x", store: BsStore.STEAM } as BSVersionMetadata)) };
                    if (id) { m.syncInstanceId = id; } else { delete m.syncInstanceId; }
                    metadata.set(folderOf(v), m);
                },
                getInstalledVersions: async () => installed,
                cloneVersion: jest.fn(async (v: BSVersion, name: string) => {
                    const clone = { ...v, name, steam: false, oculus: false };
                    await mkdir(folderOf(clone), { recursive: true });
                    installed.push(clone);
                    return clone;
                }),
            },
            state: new SyncStateRepository(fakeConfig()),
            createStore: target => new FolderSyncStore(target),
            createResolvers: () => ({
                matchMods: async () => ({ mods: [], claimedPaths: new Set() }),
                matchMaps: async () => ({ maps: [], claimedPaths: new Set() }),
                matchModels: async () => ({ models: [], claimedPaths: new Set() }),
            }),
            createPorts: () => ({
                installMods: jest.fn().mockResolvedValue(undefined),
                uninstallMods: jest.fn().mockResolvedValue(undefined),
                runIpa: jest.fn().mockResolvedValue(undefined),
                downloadMap: jest.fn().mockResolvedValue(true),
                downloadModel: jest.fn().mockResolvedValue(true),
            }),
            versionsDirectory: () => versionsDir,
            hashCachePath: id => path.join(base, "cache", `${id}.json`),
        };
        service = new InstanceSyncService(deps);
    });

    afterEach(async () => {
        await rm(base, { recursive: true, force: true });
    });

    const create = (v: BSVersion, name: string) => lastValueFrom(service.createInstance(v, { storeTarget: syncRoot, name }));

    it("rejects store-managed versions", async () => {
        await expect(create({ BSVersion: "1.40.8", steam: true }, "x")).rejects.toMatchObject({ code: "sync-unsupported-version" });
    });

    it("creates an instance, links the version and records state", async () => {
        const { data: manifest } = await create(v1408, "1.40.8 Tournament");

        expect(metadata.get(folderOf(v1408)).syncInstanceId).toBe(manifest.instanceId);
        expect(deps.state.get(manifest.instanceId)).toMatchObject({ lastSyncedRevision: manifest.revision, storeTarget: syncRoot });
        expect(await service.getStatus(v1408)).toBe("in-sync");
    });

    it("keeps two instances of the same game version separate", async () => {
        const tournament = (await create(v1408, "1.40.8 Tournament")).data;
        const challengeVersion: BSVersion = { BSVersion: "1.40.8", name: "Challenge" };
        installed.push(challengeVersion);
        await put(challengeVersion, "UserData/cfg.json", "c");
        const challenge = (await create(challengeVersion, "1.40.8 Challenge")).data;

        const index = await service.listRemoteInstances(syncRoot);

        expect(index.map(e => e.name).sort()).toEqual(["1.40.8 Challenge", "1.40.8 Tournament"]);
        expect(tournament.instanceId).not.toBe(challenge.instanceId);
    });

    it("refuses to push when the remote changed", async () => {
        const { data: manifest } = await create(v1408, "T");
        deps.state.save({ ...deps.state.get(manifest.instanceId), lastSyncedRevision: "older" });

        await expect(lastValueFrom(service.push(v1408))).rejects.toMatchObject({ code: "sync-conflict" });
    });

    it("refuses to pull on conflict", async () => {
        const { data: manifest } = await create(v1408, "T");
        deps.state.save({ ...deps.state.get(manifest.instanceId), lastSyncedRevision: "older" });
        await put(v1408, "UserData/cfg.json", "local edit");

        await expect(lastValueFrom(service.pull(v1408))).rejects.toMatchObject({ code: "sync-conflict" });
    });

    it("pulls remote changes and updates state", async () => {
        const { data: first } = await create(v1408, "T");
        // Simulate the other PC: change remote file + manifest
        const other = await mkdtemp(path.join(base, "other-"));
        await writeFile(path.join(other, "cfg.json"), "from other pc");
        const store = new FolderSyncStore(syncRoot);
        await store.writeFile(first.instanceId, "UserData/cfg.json", path.join(other, "cfg.json"));
        await store.writeManifest({ ...first, revision: "r2", parentRevision: first.revision, files: { "UserData/cfg.json": { sha256: crypto.createHash("sha256").update("from other pc").digest("hex"), size: 13 } } });

        expect(await service.getStatus(v1408)).toBe("remote-changed");
        await lastValueFrom(service.pull(v1408));

        expect(await readFile(path.join(folderOf(v1408), "UserData/cfg.json"), "utf-8")).toBe("from other pc");
        expect(await service.getStatus(v1408)).toBe("in-sync");
    });

    it("resolveConflict keep remote backs up local content first", async () => {
        const { data: manifest } = await create(v1408, "T");
        deps.state.save({ ...deps.state.get(manifest.instanceId), lastSyncedRevision: "older" });
        await put(v1408, "UserData/cfg.json", "local edit");

        await lastValueFrom(service.resolveConflict(v1408, "remote"));

        const backupRoot = path.join(versionsDir, ".sync-backups", manifest.instanceId);
        const stamps = await readdir(backupRoot);
        expect(stamps).toHaveLength(1);
        expect(await readFile(path.join(backupRoot, stamps[0], "UserData", "cfg.json"), "utf-8")).toBe("local edit");
        expect(await readFile(path.join(folderOf(v1408), "UserData/cfg.json"), "utf-8")).toBe("v1");
        expect(await service.getStatus(v1408)).toBe("in-sync");
    });

    it("pullNewInstance clones an installed base version and pulls into it", async () => {
        const { data: manifest } = await create(v1408, "1.40.8 Tournament");
        await deps.versions.setVersionSyncInstanceId(v1408, null);

        const { data: created } = await lastValueFrom(service.pullNewInstance({ storeTarget: syncRoot, instanceId: manifest.instanceId }));

        expect(deps.versions.cloneVersion).toHaveBeenCalledWith(v1408, "1.40.8 Tournament", expect.any(String));
        expect(metadata.get(folderOf(created)).syncInstanceId).toBe(manifest.instanceId);
        expect(await readFile(path.join(folderOf(created), "UserData/cfg.json"), "utf-8")).toBe("v1");
    });

    it("pullNewInstance asks for a download when the game version is not installed", async () => {
        const { data: manifest } = await create(v1408, "T");
        installed = [];

        await expect(lastValueFrom(service.pullNewInstance({ storeTarget: syncRoot, instanceId: manifest.instanceId })))
            .rejects.toMatchObject({ code: "sync-needs-game-version", data: { gameVersion: "1.40.8" } });
    });

    it("pull with a different game version switches to a new folder and leaves the old one", async () => {
        const { data: manifest } = await create(v1408, "T");
        const v1410: BSVersion = { BSVersion: "1.41.0" };
        installed.push(v1410);
        await mkdir(folderOf(v1410), { recursive: true });
        const store = new FolderSyncStore(syncRoot);
        await store.writeManifest({ ...manifest, revision: "r2", parentRevision: manifest.revision, game: { version: "1.41.0", store: "steam" } });

        const result = await lastValueFrom(service.pull(v1408));

        expect(deps.versions.cloneVersion).toHaveBeenCalledWith(v1410, "T", expect.any(String));
        expect(metadata.get(folderOf(v1408)).syncInstanceId).toBeUndefined();
        expect(result.data.version.name).toBe("T");
        expect(await pathExists(path.join(folderOf(v1408), "UserData/cfg.json"))).toBe(true);
    });
});
