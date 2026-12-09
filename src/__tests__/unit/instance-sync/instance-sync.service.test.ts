import crypto from "crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import { lastValueFrom } from "rxjs";
import { copy, pathExists } from "fs-extra";
import { InstanceSyncDeps, InstanceSyncService } from "main/services/instance-sync/instance-sync.service";
import { FolderSyncStore } from "main/services/instance-sync/folder-sync-store";
import { SyncStateRepository } from "main/services/instance-sync/sync-state.repository";
import { BSVersion, BSVersionMetadata } from "shared/bs-version.interface";
import { BsStore } from "shared/models/bs-store.enum";
import { CustomError } from "shared/models/exceptions/custom-error.class";
import { PullBackup, PullPorts } from "main/services/instance-sync/pull-executor";
import { SyncManifest } from "main/services/instance-sync/sync-manifest.model";
import { hashFiles, scanInstance } from "main/services/instance-sync/instance-scanner";
import { fingerprint, legacyFingerprint } from "main/services/instance-sync/sync-status";

jest.mock("electron-log", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

describe("InstanceSyncService", () => {
    let base: string;
    let versionsDir: string;
    let syncRoot: string;
    let metadata: Map<string, BSVersionMetadata>;
    let installed: BSVersion[];
    let deps: InstanceSyncDeps;
    let service: InstanceSyncService;
    let ports: jest.Mocked<PullPorts>;
    let extractCalls: { zipPath: string; only: boolean }[];
    let driveClientId: string | undefined;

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
        extractCalls = [];
        driveClientId = undefined;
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
                deleteVersion: jest.fn(async (v: BSVersion) => {
                    await rm(folderOf(v), { recursive: true, force: true });
                    installed = installed.filter(i => i !== v);
                }),
                cloneVersion: jest.fn(async (v: BSVersion, name: string) => {
                    const clone = { ...v, name, steam: false, oculus: false };
                    if (await pathExists(folderOf(clone))) { throw new CustomError("exists", "VersionAlreadExist"); }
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
            createPorts: () => ports,
            zip: {
                create: async (srcDir: string, outPath: string) => { await copy(srcDir, outPath); },
                extract: async (zipPath: string, destDir: string, only?: (entryName: string) => boolean) => {
                    extractCalls.push({ zipPath, only: !!only });
                    await copy(zipPath, destDir, { filter: src => {
                        const rel = path.relative(zipPath, src).split(path.sep).join("/");
                        return !only || rel === "" || !rel.includes(".") || only(rel);
                    } });
                },
            },
            tempDir: () => mkdtemp(path.join(base, "tmp-")),
            currentDriveClientId: () => driveClientId,
            versionsDirectory: () => versionsDir,
            hashCachePath: id => path.join(base, "cache", `${id}.json`),
        };
        ports = {
            ensureReachable: jest.fn().mockResolvedValue(undefined),
            installMods: jest.fn().mockResolvedValue([]),
            uninstallMods: jest.fn().mockResolvedValue(undefined),
            runIpa: jest.fn().mockResolvedValue(undefined),
            downloadMap: jest.fn(async map => `Beat Saber_Data/CustomLevels/${map.folder}`),
            downloadModel: jest.fn().mockResolvedValue(true),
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

    it("does not check every file for status when the store guarantees files before the manifest (Drive)", async () => {
        await create(v1408, "T");
        const hasFile = jest.fn();
        const realCreate = deps.createStore;
        deps.createStore = target => {
            const store = realCreate(target);
            return Object.assign(store, { manifestImpliesFiles: true, hasFile: (...args: Parameters<typeof store.hasFile>) => { hasFile(...args); return FolderSyncStore.prototype.hasFile.apply(store, args); } });
        };

        expect(await service.getStatus(v1408)).toBe("in-sync");
        expect(hasFile).not.toHaveBeenCalled();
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

    it("resolveConflict keep remote backs up only what the pull changes, plus a list of this PC's content", async () => {
        await put(v1408, "UserData/same.json", "unchanged");
        const { data: manifest } = await create(v1408, "T");
        deps.state.save({ ...deps.state.get(manifest.instanceId), lastSyncedRevision: "older" });
        await put(v1408, "UserData/cfg.json", "local edit");

        await lastValueFrom(service.resolveConflict(v1408, "remote"));

        const backupRoot = path.join(versionsDir, ".sync-backups", manifest.instanceId);
        const [stamp] = await readdir(backupRoot);
        expect(await pathExists(path.join(backupRoot, stamp, "UserData", "same.json"))).toBe(false);
        const listed = JSON.parse(await readFile(path.join(backupRoot, stamp, "local-content.json"), "utf-8"));
        expect(Object.keys(listed.files)).toEqual(expect.arrayContaining(["UserData/cfg.json", "UserData/same.json"]));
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

    describe("review fixes", () => {
        const sha = (c: string) => crypto.createHash("sha256").update(c).digest("hex");
        const store = () => new FolderSyncStore(syncRoot);

        it("treats a pull with missing upstream items as synced but keeps them on the next push (C1, launch I4)", async () => {
            const { data: first } = await create(v1408, "T");
            await store().writeManifest({ ...first, revision: "r2", parentRevision: first.revision, maps: [{ hash: "gone", folder: "G" }] });
            ports.downloadMap.mockResolvedValue(null);

            const { data } = await lastValueFrom(service.pull(v1408));
            expect(data.missingUpstream).toEqual([{ kind: "map", id: "gone", label: "G" }]);
            expect(await service.getStatus(v1408)).toBe("in-sync");

            await put(v1408, "UserData/cfg.json", "played");
            const { data: pushed } = await lastValueFrom(service.push(v1408));
            expect(pushed.maps).toEqual([{ hash: "gone", folder: "G" }]);
        });

        it("refuses to pull into a version whose content folders are links (C2)", async () => {
            const { data: first } = await create(v1408, "T");
            const shared = await mkdtemp(path.join(base, "shared-"));
            await writeFile(path.join(shared, "keep.txt"), "shared");
            await mkdir(path.join(folderOf(v1408), "Beat Saber_Data"), { recursive: true });
            await symlink(shared, path.join(folderOf(v1408), "Beat Saber_Data", "CustomLevels"), "junction");
            await store().writeManifest({ ...first, revision: "r2", parentRevision: first.revision });

            await expect(lastValueFrom(service.pull(v1408, { force: true }))).rejects.toMatchObject({ code: "sync-linked-content" });
            expect(await readFile(path.join(shared, "keep.txt"), "utf-8")).toBe("shared");
        });

        it("replaces links a clone inherited before pulling into it (C2)", async () => {
            const { data: manifest } = await create(v1408, "T");
            await deps.versions.setVersionSyncInstanceId(v1408, null);
            const shared = await mkdtemp(path.join(base, "shared-"));
            await mkdir(path.join(shared, "keep"), { recursive: true });
            await writeFile(path.join(shared, "keep", "info.dat"), "shared map");
            (deps.versions.cloneVersion as jest.Mock).mockImplementationOnce(async (v: BSVersion, name: string) => {
                const clone = { ...v, name };
                await mkdir(path.join(folderOf(clone), "Beat Saber_Data"), { recursive: true });
                await symlink(shared, path.join(folderOf(clone), "Beat Saber_Data", "CustomLevels"), "junction");
                installed.push(clone);
                return clone;
            });

            const { data: created } = await lastValueFrom(service.pullNewInstance({ storeTarget: syncRoot, instanceId: manifest.instanceId }));

            expect((await lstat(path.join(folderOf(created), "Beat Saber_Data", "CustomLevels"))).isSymbolicLink()).toBe(false);
            expect(await readFile(path.join(shared, "keep", "info.dat"), "utf-8")).toBe("shared map");
        });

        it("keeps the old link and clones nothing when a version switch cannot start (I4)", async () => {
            const { data: first } = await create(v1408, "T");
            installed.push({ BSVersion: "1.41.0" });
            await store().writeManifest({ ...first, revision: "r2", parentRevision: first.revision, game: { version: "1.41.0", store: "steam" }, files: { "UserData/new.json": { sha256: sha("x"), size: 1 } } });

            await expect(lastValueFrom(service.pull(v1408))).rejects.toMatchObject({ code: "sync-remote-still-syncing" });
            expect(metadata.get(folderOf(v1408)).syncInstanceId).toBe(first.instanceId);
            expect(deps.versions.cloneVersion).not.toHaveBeenCalled();
        });

        it("picks a unique folder name when switching versions (I4)", async () => {
            const { data: first } = await create(v1408, "T");
            const v1410: BSVersion = { BSVersion: "1.41.0" };
            installed.push(v1410);
            await mkdir(folderOf(v1410), { recursive: true });
            await mkdir(folderOf({ BSVersion: "1.41.0", name: "T" }), { recursive: true });
            await store().writeManifest({ ...first, revision: "r2", parentRevision: first.revision, game: { version: "1.41.0", store: "steam" } });

            const { data } = await lastValueFrom(service.pull(v1408));

            expect(data.version.name).toBe("T (2)");
            expect(metadata.get(folderOf(data.version)).syncInstanceId).toBe(first.instanceId);
        });

        it("upgrades a fingerprint saved in the old content-hash format", async () => {
            const { data: first } = await create(v1408, "T");
            const files = await scanInstance(folderOf(v1408), {});
            await hashFiles(files, {});
            deps.state.save({ ...deps.state.get(first.instanceId), lastSyncedFingerprint: legacyFingerprint(files) });

            expect(await service.getStatus(v1408)).toBe("in-sync");
            expect(deps.state.get(first.instanceId).lastSyncedFingerprint).toBe(fingerprint(files));

            deps.state.save({ ...deps.state.get(first.instanceId), lastSyncedFingerprint: "0".repeat(64) });
            expect(await service.getStatus(v1408)).toBe("local-changed");
        });

        it("undoes an interrupted pull before the next operation (I5)", async () => {
            const { data: first } = await create(v1408, "T");
            const backup = new PullBackup(folderOf(v1408), path.join(versionsDir, ".sync-backups", first.instanceId, "pull-crashed"));
            await backup.track("UserData/cfg.json");
            await put(v1408, "UserData/cfg.json", "half written");

            expect(await service.getStatus(v1408)).toBe("in-sync");
            expect(await readFile(path.join(folderOf(v1408), "UserData/cfg.json"), "utf-8")).toBe("v1");
        });

        it("reports remote-syncing and refuses to push while remote files are incomplete (I6)", async () => {
            const { data: first } = await create(v1408, "T");
            await rm(path.join(syncRoot, first.instanceId, "files", "UserData", "cfg.json"));
            await put(v1408, "UserData/cfg.json", "local edit");

            expect(await service.getStatus(v1408)).toBe("remote-syncing");
            await expect(lastValueFrom(service.push(v1408))).rejects.toMatchObject({ code: "sync-remote-still-syncing" });
        });

        it("clears sync-client conflict copies once the conflict is resolved (I7)", async () => {
            const { data: first } = await create(v1408, "T");
            await writeFile(path.join(syncRoot, first.instanceId, "manifest (conflicted copy).json"), "{}");
            expect(await service.getStatus(v1408)).toBe("conflict");

            await lastValueFrom(service.resolveConflict(v1408, "local"));

            expect(await service.getStatus(v1408)).toBe("in-sync");
        });

        it("refuses to use one instance link from two folders (I8)", async () => {
            const { data: first } = await create(v1408, "T");
            const copy: BSVersion = { BSVersion: "1.40.8", name: "Copy" };
            installed.push(copy);
            await mkdir(folderOf(copy), { recursive: true });
            await deps.versions.setVersionSyncInstanceId(copy, first.instanceId);

            await expect(service.getStatus(copy)).rejects.toMatchObject({ code: "sync-duplicate-link" });
        });

        it("refuses to pull over local changes without confirmation (I11)", async () => {
            await create(v1408, "T");
            await put(v1408, "UserData/cfg.json", "local edit");

            await expect(lastValueFrom(service.pull(v1408))).rejects.toMatchObject({ code: "sync-local-changes" });
            expect(await readFile(path.join(folderOf(v1408), "UserData/cfg.json"), "utf-8")).toBe("local edit");
        });
    });

    describe("launch integration", () => {
        const sha = (c: string) => crypto.createHash("sha256").update(c).digest("hex");

        it("launch mode defaults to ask and persists", async () => {
            await create(v1408, "T");

            expect(await service.getLaunchMode(v1408)).toBe("ask");
            await service.setLaunchMode(v1408, "auto");
            expect(await service.getLaunchMode(v1408)).toBe("auto");
        });

        it("launch mode is null for unlinked versions", async () => {
            expect(await service.getLaunchMode(v1408)).toBeNull();
        });

        it("describeConflict uses the last synced revision from history as base", async () => {
            const { data: first } = await create(v1408, "T");
            await put(v1408, "UserData/cfg.json", "local edit");
            const store = new FolderSyncStore(syncRoot);
            await store.archiveToHistory(first.instanceId, first.revision, ["UserData/cfg.json"], first);
            const other = path.join(base, "other.json");
            await writeFile(other, "remote edit");
            await store.writeFile(first.instanceId, "UserData/cfg.json", other);
            await store.writeManifest({ ...first, revision: "r2", parentRevision: first.revision, files: { "UserData/cfg.json": { sha256: sha("remote edit"), size: 11 } } });

            const report = (await lastValueFrom(service.describeConflict(v1408))).data;

            expect(report.hasBase).toBe(true);
            expect(report.both.map(i => i.key)).toEqual(["file:UserData/cfg.json"]);
        });

        it("describeConflict without a common sync point lists differences only", async () => {
            const { data: first } = await create(v1408, "T");
            const other: BSVersion = { BSVersion: "1.40.8", name: "Other" };
            installed.push(other);
            await put(other, "UserData/cfg.json", "different");
            await deps.versions.setVersionSyncInstanceId(v1408, null);
            await lastValueFrom(service.linkExisting(other, { storeTarget: syncRoot, instanceId: first.instanceId }));

            const report = (await lastValueFrom(service.describeConflict(other))).data;

            expect(report.hasBase).toBe(false);
            expect(report.both.map(i => i.key)).toEqual(["file:UserData/cfg.json"]);
        });
    });

    describe("launch review fixes", () => {
        it("reports the sync folder as unavailable instead of remote-changed (I1)", async () => {
            await create(v1408, "T");
            await rm(syncRoot, { recursive: true, force: true });

            await expect(service.getStatus(v1408)).rejects.toMatchObject({ code: "sync-store-unavailable" });
        });

        it("resolving a conflict by keeping the synced copy returns the version it now lives in (I2)", async () => {
            const { data: first } = await create(v1408, "T");
            const v1410: BSVersion = { BSVersion: "1.41.0" };
            installed.push(v1410);
            await mkdir(folderOf(v1410), { recursive: true });
            await new FolderSyncStore(syncRoot).writeManifest({ ...first, revision: "r2", parentRevision: first.revision, game: { version: "1.41.0", store: "steam" } });
            await put(v1408, "UserData/cfg.json", "local edit");

            const { data } = await lastValueFrom(service.resolveConflict(v1408, "remote"));

            expect((data as { version: BSVersion }).version.BSVersion).toBe("1.41.0");
        });
    });

    describe("linking an identical folder", () => {
        it("is in sync right away when nothing differs", async () => {
            const { data: first } = await create(v1408, "T");
            const other: BSVersion = { BSVersion: "1.40.8", name: "Other" };
            installed.push(other);
            await put(other, "UserData/cfg.json", "v1");
            await deps.versions.setVersionSyncInstanceId(v1408, null);

            expect((await lastValueFrom(service.linkExisting(other, { storeTarget: syncRoot, instanceId: first.instanceId }))).data).toBe("in-sync");
        });

        it("still reports a conflict when something differs", async () => {
            const { data: first } = await create(v1408, "T");
            const other: BSVersion = { BSVersion: "1.40.8", name: "Other" };
            installed.push(other);
            await put(other, "UserData/cfg.json", "different");
            await deps.versions.setVersionSyncInstanceId(v1408, null);

            expect((await lastValueFrom(service.linkExisting(other, { storeTarget: syncRoot, instanceId: first.instanceId }))).data).toBe("conflict");
        });
    });

    describe("unlink", () => {
        it("removes the link and this PC's sync state, leaving the sync folder alone", async () => {
            const { data: first } = await create(v1408, "T");

            await service.unlink(v1408);

            expect(metadata.get(folderOf(v1408)).syncInstanceId).toBeUndefined();
            expect(deps.state.get(first.instanceId)).toBeNull();
            expect(await service.getLaunchMode(v1408)).toBeNull();
            expect((await service.listRemoteInstances(syncRoot)).map(e => e.instanceId)).toEqual([first.instanceId]);
        });
    });

    describe("completeness fixes", () => {
        it("reports sync info with last synced time and folder", async () => {
            await create(v1408, "T");

            const info = await service.getSyncInfo(v1408);

            expect(info).toMatchObject({ linked: true, status: "in-sync", storeTarget: syncRoot, launchMode: "ask", name: "T" });
            expect(info.linked && Date.parse(info.lastSyncedAt)).not.toBeNaN();
        });

        it("reports an unreachable sync folder in the info instead of failing", async () => {
            await create(v1408, "T");
            await rm(syncRoot, { recursive: true, force: true });

            expect(await service.getSyncInfo(v1408)).toMatchObject({ linked: true, status: null, errorCode: "sync-store-unavailable" });
        });

        it("reports unlinked versions in the info", async () => {
            expect(await service.getSyncInfo(v1408)).toEqual({ linked: false });
        });

        it("changes the sync folder to another copy of the same instance", async () => {
            const { data: first } = await create(v1408, "T");
            const moved = path.join(base, "moved-sync");
            await copy(syncRoot, moved);

            await service.setStoreTarget(v1408, moved);

            expect(deps.state.get(first.instanceId).storeTarget).toBe(moved);
            expect(await service.getStatus(v1408)).toBe("in-sync");
        });

        it("refuses a folder that does not hold this instance", async () => {
            await create(v1408, "T");
            const empty = await mkdtemp(path.join(base, "empty-"));

            await expect(service.setStoreTarget(v1408, empty)).rejects.toMatchObject({ code: "sync-remote-missing" });
        });

        it("tells who changed the synced copy and when, and lists conflict copies", async () => {
            const { data: first } = await create(v1408, "T");
            await new FolderSyncStore(syncRoot).writeManifest({ ...first, revision: "r2", parentRevision: first.revision, createdBy: "other-pc", createdAt: "2026-12-06T10:00:00.000Z" });
            await writeFile(path.join(syncRoot, first.instanceId, "manifest (conflicted copy).json"), "{}");
            await put(v1408, "UserData/cfg.json", "local edit");

            const report = (await lastValueFrom(service.describeConflict(v1408))).data;

            expect(report.remoteChangedAt).toBe("2026-12-06T10:00:00.000Z");
            expect(report.remoteChangedByThisPc).toBe(false);
            expect(report.conflictCopies).toEqual(["manifest (conflicted copy).json"]);
            expect(Date.parse(report.localLastSyncedAt)).not.toBeNaN();
        });

        it("names items that could not be downloaded", async () => {
            const { data: first } = await create(v1408, "T");
            await new FolderSyncStore(syncRoot).writeManifest({ ...first, revision: "r2", parentRevision: first.revision, maps: [{ hash: "gone", folder: "1a (Song - Mapper)" }] });
            ports.downloadMap.mockResolvedValue(null);

            const { data } = await lastValueFrom(service.pull(v1408));

            expect(data.missingUpstream).toEqual([{ kind: "map", id: "gone", label: "1a (Song - Mapper)" }]);
        });
    });

    describe("excludes and pruning", () => {
        it("saves extra excluded paths and leaves them out of sync", async () => {
            const { data: first } = await create(v1408, "T");
            await put(v1408, "UserData/Big/cache.bin", "huge");

            await service.setExtraExcludes(v1408, [" UserData\\Big\\ ", "", "UserData/Big/"]);

            expect(deps.state.get(first.instanceId).extraExcludes).toEqual(["UserData/Big/"]);
            expect(await service.getStatus(v1408)).toBe("in-sync");
            const info = await service.getSyncInfo(v1408);
            expect(info.linked && info.extraExcludes).toEqual(["UserData/Big/"]);
        });

        it("rejects excludes that point outside the instance", async () => {
            await create(v1408, "T");

            await expect(service.setExtraExcludes(v1408, ["../etc/"])).rejects.toMatchObject({ code: "sync-invalid-exclude" });
            await expect(service.setExtraExcludes(v1408, ["/abs/path"])).rejects.toMatchObject({ code: "sync-invalid-exclude" });
        });

        it("keeps only the 10 newest local conflict backups", async () => {
            const { data: first } = await create(v1408, "T");
            const backups = path.join(versionsDir, ".sync-backups", first.instanceId);
            for (let i = 0; i < 12; i++) {
                await mkdir(path.join(backups, `2026-01-${String(i + 1).padStart(2, "0")}T00-00-00-000Z`), { recursive: true });
            }
            deps.state.save({ ...deps.state.get(first.instanceId), lastSyncedRevision: "older" });
            await put(v1408, "UserData/cfg.json", "local edit");

            await lastValueFrom(service.resolveConflict(v1408, "remote"));

            const left = (await readdir(backups)).filter(d => !d.startsWith("pull-"));
            expect(left).toHaveLength(10);
            expect(left).not.toContain("2026-01-01T00-00-00-000Z");
        });

        it("prunes remote history after a push", async () => {
            const { data: first } = await create(v1408, "T");
            for (let i = 0; i < 12; i++) {
                await put(v1408, "UserData/cfg.json", `v${i + 2}`);
                await lastValueFrom(service.push(v1408));
            }

            const history = (await readdir(path.join(syncRoot, first.instanceId, "history")));
            expect(history.length).toBeLessThanOrEqual(10);
        });
    });

    describe("zip export/import", () => {
        const zipPath = () => path.join(base, "export.zip");
        const tmpLeft = async () => (await readdir(base)).filter(d => d.startsWith("tmp-"));

        it("exports a linked version with its instance id and name, without history", async () => {
            const { data: first } = await create(v1408, "T");
            await put(v1408, "UserData/cfg.json", "v2");
            await lastValueFrom(service.push(v1408));
            const stateBefore = deps.state.get(first.instanceId);

            await lastValueFrom(service.exportZip(v1408, zipPath()));

            const manifest = JSON.parse(await readFile(path.join(zipPath(), first.instanceId, "manifest.json"), "utf-8"));
            expect(manifest).toMatchObject({ instanceId: first.instanceId, name: "T" });
            expect(await readFile(path.join(zipPath(), first.instanceId, "files", "UserData", "cfg.json"), "utf-8")).toBe("v2");
            expect(await pathExists(path.join(zipPath(), first.instanceId, "history"))).toBe(false);
            expect(await pathExists(path.join(zipPath(), "instances.json"))).toBe(true);
            expect(deps.state.get(first.instanceId)).toEqual(stateBefore);
            expect(await tmpLeft()).toEqual([]);
        });

        it("exports only the replay folders chosen for the zip", async () => {
            await put(v1408, "UserData/BeatLeader/Replays/a.bsor", "bl");
            await put(v1408, "UserData/LocalLeaderboard/Replays/a.bsor", "ll");

            await lastValueFrom(service.exportZip(v1408, zipPath(), { keepReplays: ["UserData/LocalLeaderboard/Replays/"] }));

            const index = JSON.parse(await readFile(path.join(zipPath(), "instances.json"), "utf-8"));
            const [entry] = Object.values(index) as { instanceId: string }[];
            const manifest = JSON.parse(await readFile(path.join(zipPath(), entry.instanceId, "manifest.json"), "utf-8"));
            expect(Object.keys(manifest.files)).toContain("UserData/LocalLeaderboard/Replays/a.bsor");
            expect(Object.keys(manifest.files)).not.toContain("UserData/BeatLeader/Replays/a.bsor");
            expect(manifest.keepReplays).toEqual(["UserData/LocalLeaderboard/Replays/"]);
        });

        it("exports an unlinked version under a new id and leaves it unlinked", async () => {
            await lastValueFrom(service.exportZip(v1408, zipPath()));

            const index = JSON.parse(await readFile(path.join(zipPath(), "instances.json"), "utf-8"));
            const [entry] = Object.values(index) as { name: string; gameVersion: string }[];
            expect(entry).toMatchObject({ name: "1.40.8", gameVersion: "1.40.8" });
            expect(metadata.get(folderOf(v1408))?.syncInstanceId).toBeUndefined();
        });

        it("refuses to export store-managed versions", async () => {
            await expect(lastValueFrom(service.exportZip({ BSVersion: "1.40.8", steam: true }, zipPath()))).rejects.toMatchObject({ code: "sync-unsupported-version" });
        });

        it("reads zip info and finds the linked local version", async () => {
            const { data: first } = await create(v1408, "T");
            await lastValueFrom(service.exportZip(v1408, zipPath()));

            const info = await service.readZip(zipPath());

            expect(info).toMatchObject({ instanceId: first.instanceId, name: "T", gameVersion: "1.40.8" });
            expect(info.linkedVersion?.BSVersion).toBe("1.40.8");
            expect(await tmpLeft()).toEqual([]);
        });

        it("rejects a zip that is not a sync export", async () => {
            await mkdir(zipPath(), { recursive: true });
            await writeFile(path.join(zipPath(), "random.txt"), "x");

            await expect(service.readZip(zipPath())).rejects.toMatchObject({ code: "sync-invalid-zip" });
            expect(await tmpLeft()).toEqual([]);
        });

        it("imports as a new, unlinked version folder", async () => {
            const { data: first } = await create(v1408, "T");
            await lastValueFrom(service.exportZip(v1408, zipPath()));
            const stateBefore = deps.state.get(first.instanceId);

            const { data: { version: created } } = await lastValueFrom(service.importZip({ zipPath: zipPath(), mode: "new" }));

            expect(created.name).toBe("T");
            expect(await readFile(path.join(folderOf(created), "UserData/cfg.json"), "utf-8")).toBe("v1");
            expect(metadata.get(folderOf(created))?.syncInstanceId).toBeUndefined();
            expect(deps.state.get(first.instanceId)).toEqual(stateBefore);
            expect(await tmpLeft()).toEqual([]);
        });

        it("updates the linked version after backing up its content", async () => {
            const { data: first } = await create(v1408, "T");
            await lastValueFrom(service.exportZip(v1408, zipPath()));
            await put(v1408, "UserData/cfg.json", "local edit");
            const stateBefore = deps.state.get(first.instanceId);

            const { data: { version: updated } } = await lastValueFrom(service.importZip({ zipPath: zipPath(), mode: "update" }));

            expect(updated.BSVersion).toBe("1.40.8");
            expect(await readFile(path.join(folderOf(v1408), "UserData/cfg.json"), "utf-8")).toBe("v1");
            const backups = await readdir(path.join(versionsDir, ".sync-backups", first.instanceId));
            const backup = backups.find(b => !b.startsWith("pull-"));
            expect(await readFile(path.join(versionsDir, ".sync-backups", first.instanceId, backup, "UserData", "cfg.json"), "utf-8")).toBe("local edit");
            expect(metadata.get(folderOf(v1408)).syncInstanceId).toBe(first.instanceId);
            expect(deps.state.get(first.instanceId)).toEqual(stateBefore);
        });

        it("refuses to update a version whose content folders are links", async () => {
            await create(v1408, "T");
            await lastValueFrom(service.exportZip(v1408, zipPath()));
            const shared = await mkdtemp(path.join(base, "shared-"));
            await mkdir(path.join(folderOf(v1408), "Beat Saber_Data"), { recursive: true });
            await symlink(shared, path.join(folderOf(v1408), "Beat Saber_Data", "CustomLevels"), "junction");

            await expect(lastValueFrom(service.importZip({ zipPath: zipPath(), mode: "update" }))).rejects.toMatchObject({ code: "sync-linked-content" });
            expect(await tmpLeft()).toEqual([]);
        });
    });

    describe("zip review fixes", () => {
        const zipPath = () => path.join(base, "export.zip");
        const exported = async () => {
            const { data: first } = await create(v1408, "T");
            await lastValueFrom(service.exportZip(v1408, zipPath()));
            return first;
        };
        const rewriteManifest = async (id: string, change: (m: SyncManifest) => SyncManifest) => {
            const p = path.join(zipPath(), id, "manifest.json");
            await writeFile(p, JSON.stringify(change(JSON.parse(await readFile(p, "utf-8")))));
        };

        it("rejects a zip whose instance id is not a plain id (A)", async () => {
            const first = await exported();
            await rewriteManifest(first.instanceId, m => ({ ...m, instanceId: "../../escape" }));

            await expect(service.readZip(zipPath())).rejects.toMatchObject({ code: "sync-invalid-zip" });
            await expect(lastValueFrom(service.importZip({ zipPath: zipPath(), mode: "new" }))).rejects.toMatchObject({ code: "sync-invalid-zip" });
            expect(deps.versions.cloneVersion).not.toHaveBeenCalled();
        });

        it("rejects a zip with unsafe paths before cloning or backing up (A)", async () => {
            const first = await exported();
            await rewriteManifest(first.instanceId, m => ({ ...m, files: { ...m.files, "../evil": { sha256: "x", size: 1 } } }));

            await expect(lastValueFrom(service.importZip({ zipPath: zipPath(), mode: "update" }))).rejects.toMatchObject({ code: "sync-invalid-zip" });
            expect(await pathExists(path.join(versionsDir, ".sync-backups"))).toBe(false);
        });

        it("refuses joining from a sync folder whose instance id is unsafe (A)", async () => {
            const first = await exported();
            const evilRoot = path.join(base, "evil-sync");
            await copy(path.join(syncRoot), evilRoot);
            const m = JSON.parse(await readFile(path.join(evilRoot, first.instanceId, "manifest.json"), "utf-8"));
            await writeFile(path.join(evilRoot, first.instanceId, "manifest.json"), JSON.stringify({ ...m, instanceId: "../x" }));

            await expect(lastValueFrom(service.pullNewInstance({ storeTarget: evilRoot, instanceId: first.instanceId }))).rejects.toMatchObject({ code: "sync-invalid-manifest" });
        });

        it("refuses update across game versions and says so in the zip info (B)", async () => {
            const first = await exported();
            await rewriteManifest(first.instanceId, m => ({ ...m, game: { ...m.game, version: "1.41.0" } }));

            const info = await service.readZip(zipPath());
            expect(info.canUpdate).toBe(false);
            await expect(lastValueFrom(service.importZip({ zipPath: zipPath(), mode: "update" }))).rejects.toMatchObject({ code: "sync-zip-game-mismatch" });
        });

        it("reports items that could not be downloaded (C)", async () => {
            const first = await exported();
            await rewriteManifest(first.instanceId, m => ({ ...m, maps: [{ hash: "gone", folder: "G" }] }));
            ports.downloadMap.mockResolvedValue(null);

            const { data } = await lastValueFrom(service.importZip({ zipPath: zipPath(), mode: "new" }));

            expect(data.missingUpstream).toEqual([{ kind: "map", id: "gone", label: "G" }]);
            expect(data.version.name).toBe("T");
        });

        it("turns extraction errors into sync-invalid-zip (D)", async () => {
            deps.zip.extract = async () => { throw new Error("end of central directory record signature not found"); };

            await expect(service.readZip(zipPath())).rejects.toMatchObject({ code: "sync-invalid-zip" });
        });

        it("deletes the new version folder when a new import fails (E)", async () => {
            await exported();
            ports.ensureReachable.mockRejectedValue(new Error("offline"));
            const first = await new FolderSyncStore(syncRoot).readIndex();
            await rewriteManifest(Object.keys(first)[0], m => ({ ...m, maps: [{ hash: "h", folder: "M" }] }));

            await expect(lastValueFrom(service.importZip({ zipPath: zipPath(), mode: "new" }))).rejects.toThrow("offline");

            expect(deps.versions.deleteVersion).toHaveBeenCalledTimes(1);
            expect(await pathExists(folderOf({ BSVersion: "1.40.8", name: "T" }))).toBe(false);
        });

        it("reports whether the game version is installed (F)", async () => {
            const first = await exported();
            await rewriteManifest(first.instanceId, m => ({ ...m, game: { ...m.game, version: "1.99.0" } }));

            expect((await service.readZip(zipPath())).gameInstalled).toBe(false);
        });

        it("reads only the index and manifests to show zip info (G)", async () => {
            await exported();

            await service.readZip(zipPath());

            expect(extractCalls.at(-1)).toEqual({ zipPath: zipPath(), only: true });
        });

        it("keeps references the last pull could not download in the export (H)", async () => {
            const { data: first } = await create(v1408, "T");
            await new FolderSyncStore(syncRoot).writeManifest({ ...first, revision: "r2", parentRevision: first.revision, maps: [{ hash: "gone", folder: "G" }] });
            ports.downloadMap.mockResolvedValue(null);
            await lastValueFrom(service.pull(v1408));

            await lastValueFrom(service.exportZip(v1408, zipPath()));

            const m = JSON.parse(await readFile(path.join(zipPath(), first.instanceId, "manifest.json"), "utf-8"));
            expect(m.maps).toEqual([{ hash: "gone", folder: "G" }]);
        });

        it("removes a partly written export file when export fails (J)", async () => {
            deps.zip.create = async (_src: string, out: string) => { await writeFile(out, "partial"); throw new Error("disk full"); };

            await expect(lastValueFrom(service.exportZip(v1408, zipPath()))).rejects.toThrow("disk full");
            expect(await pathExists(zipPath())).toBe(false);
        });
    });

    describe("pulling into shared folders", () => {
        const sha = (c: string) => crypto.createHash("sha256").update(c).digest("hex");
        let shared: string;

        const shareCustomLevels = async (v: BSVersion) => {
            await mkdir(path.join(folderOf(v), "Beat Saber_Data"), { recursive: true });
            await symlink(shared, path.join(folderOf(v), "Beat Saber_Data", "CustomLevels"), "junction");
        };

        beforeEach(async () => {
            shared = await mkdtemp(path.join(base, "shared-"));
            await mkdir(path.join(shared, "OldMap"), { recursive: true });
            await writeFile(path.join(shared, "OldMap", "info.dat"), "old map");
        });

        const remoteWithEditedMap = async () => {
            const { data: first } = await create(v1408, "T");
            const store = new FolderSyncStore(syncRoot);
            const src = path.join(base, "edited.dat");
            await writeFile(src, "edited");
            await store.writeFile(first.instanceId, "Beat Saber_Data/CustomLevels/Edited/info.dat", src);
            await store.writeManifest({ ...first, revision: "r2", parentRevision: first.revision, files: { ...first.files, "Beat Saber_Data/CustomLevels/Edited/info.dat": { sha256: sha("edited"), size: 6 } } });
            return first;
        };

        it("asks before pulling into shared folders, naming them and the other versions using them", async () => {
            await remoteWithEditedMap();
            await shareCustomLevels(v1408);
            const other: BSVersion = { BSVersion: "1.39.1", name: "Old" };
            installed.push(other);
            await shareCustomLevels(other);

            await expect(lastValueFrom(service.pull(v1408, { force: true }))).rejects.toMatchObject({
                code: "sync-linked-content",
                data: { folders: ["Beat Saber_Data/CustomLevels/"], sharedWith: [{ label: "Old (1.39.1)", synced: false }] },
            });
        });

        it("pulls through the link when allowed and keeps a backup of what it replaced", async () => {
            await shareCustomLevels(v1408);
            const { data: first } = await create(v1408, "T");
            const store = new FolderSyncStore(syncRoot);
            const src = path.join(base, "edited.dat");
            await writeFile(src, "edited");
            await store.writeFile(first.instanceId, "Beat Saber_Data/CustomLevels/Edited/info.dat", src);
            const files: SyncManifest["files"] = { ...first.files, "Beat Saber_Data/CustomLevels/Edited/info.dat": { sha256: sha("edited"), size: 6 } };
            delete files["Beat Saber_Data/CustomLevels/OldMap/info.dat"];
            await store.writeManifest({ ...first, revision: "r2", parentRevision: first.revision, files });

            await lastValueFrom(service.pull(v1408, { allowShared: true }));

            expect((await lstat(path.join(folderOf(v1408), "Beat Saber_Data", "CustomLevels"))).isSymbolicLink()).toBe(true);
            expect(await readFile(path.join(shared, "Edited", "info.dat"), "utf-8")).toBe("edited");
            expect(await pathExists(path.join(shared, "OldMap", "info.dat"))).toBe(false);
            const backups = await readdir(path.join(versionsDir, ".sync-backups", first.instanceId));
            const kept = backups.find(b => b.endsWith("-shared"));
            expect(await readFile(path.join(versionsDir, ".sync-backups", first.instanceId, kept, "Beat Saber_Data", "CustomLevels", "OldMap", "info.dat"), "utf-8")).toBe("old map");
        });

        it("passes the permission through conflict resolution", async () => {
            const first = await remoteWithEditedMap();
            deps.state.save({ ...deps.state.get(first.instanceId), lastSyncedRevision: "older" });
            await shareCustomLevels(v1408);

            await expect(lastValueFrom(service.resolveConflict(v1408, "remote"))).rejects.toMatchObject({ code: "sync-linked-content" });
            await lastValueFrom(service.resolveConflict(v1408, "remote", { allowShared: true }));

            expect(await readFile(path.join(shared, "Edited", "info.dat"), "utf-8")).toBe("edited");
        });

        it("passes the permission through a zip update", async () => {
            await create(v1408, "T");
            const zip = path.join(base, "export.zip");
            await lastValueFrom(service.exportZip(v1408, zip));
            await shareCustomLevels(v1408);

            await expect(lastValueFrom(service.importZip({ zipPath: zip, mode: "update" }))).rejects.toMatchObject({ code: "sync-linked-content" });
            await lastValueFrom(service.importZip({ zipPath: zip, mode: "update", allowShared: true }));

            expect(await pathExists(path.join(shared, "OldMap", "info.dat"))).toBe(false);
        });
    });

    describe("shared folders review fixes", () => {
        let shared: string;
        beforeEach(async () => {
            shared = await mkdtemp(path.join(base, "shared-"));
            await mkdir(path.join(shared, "OldMap"), { recursive: true });
            await writeFile(path.join(shared, "OldMap", "info.dat"), "old map");
        });
        const link = async (v: BSVersion, rel: string) => {
            await mkdir(path.dirname(path.join(folderOf(v), rel)), { recursive: true });
            await symlink(shared, path.join(folderOf(v), rel), "junction");
        };

        it("declining Keep synced leaves no backup behind (1)", async () => {
            const { data: first } = await create(v1408, "T");
            deps.state.save({ ...deps.state.get(first.instanceId), lastSyncedRevision: "older" });
            await link(v1408, "Beat Saber_Data/CustomLevels");

            await expect(lastValueFrom(service.resolveConflict(v1408, "remote"))).rejects.toMatchObject({ code: "sync-linked-content" });

            expect(await pathExists(path.join(versionsDir, ".sync-backups", first.instanceId))).toBe(false);
        });

        it("prunes kept shared backups after normal pulls (2)", async () => {
            await link(v1408, "Beat Saber_Data/CustomLevels");
            const { data: first } = await create(v1408, "T");
            const backups = path.join(versionsDir, ".sync-backups", first.instanceId);
            for (let i = 0; i < 12; i++) {
                await mkdir(path.join(backups, `2026-01-${String(i + 1).padStart(2, "0")}T00-00-00-000Z-shared`), { recursive: true });
            }
            const files: SyncManifest["files"] = { ...first.files };
            delete files["Beat Saber_Data/CustomLevels/OldMap/info.dat"];
            await new FolderSyncStore(syncRoot).writeManifest({ ...first, revision: "r2", parentRevision: first.revision, files });

            await lastValueFrom(service.pull(v1408, { allowShared: true }));

            expect((await readdir(backups)).filter(d => !d.startsWith("pull-"))).toHaveLength(10);
        });

        it("detects shared folders nested inside a content folder (4)", async () => {
            const { data: first } = await create(v1408, "T");
            await link(v1408, "UserData/SomeMod");
            await new FolderSyncStore(syncRoot).writeManifest({ ...first, revision: "r2", parentRevision: first.revision });

            await expect(lastValueFrom(service.pull(v1408, { force: true }))).rejects.toMatchObject({
                code: "sync-linked-content",
                data: { folders: ["UserData/SomeMod/"] },
            });
        });

        it("replaces nested shared folders a clone inherited (4)", async () => {
            const { data: manifest } = await create(v1408, "T");
            await deps.versions.setVersionSyncInstanceId(v1408, null);
            (deps.versions.cloneVersion as jest.Mock).mockImplementationOnce(async (v: BSVersion, name: string) => {
                const clone = { ...v, name };
                await link(clone, "UserData/SomeMod");
                installed.push(clone);
                return clone;
            });

            const { data: created } = await lastValueFrom(service.pullNewInstance({ storeTarget: syncRoot, instanceId: manifest.instanceId }));

            expect((await lstat(path.join(folderOf(created), "UserData", "SomeMod"))).isSymbolicLink()).toBe(false);
            expect(await readFile(path.join(shared, "OldMap", "info.dat"), "utf-8")).toBe("old map");
        });

        it("marks which sharing versions are synced themselves (5)", async () => {
            await create(v1408, "T");
            await link(v1408, "Beat Saber_Data/CustomLevels");
            const other: BSVersion = { BSVersion: "1.40.8", name: "Challenge" };
            installed.push(other);
            await link(other, "Beat Saber_Data/CustomLevels");
            await deps.versions.setVersionSyncInstanceId(other, "other-instance");
            deps.state.save({ instanceId: "other-instance", storeKind: "folder", storeTarget: syncRoot, lastSyncedRevision: null, lastSyncedFingerprint: null, extraExcludes: [] });

            await expect(lastValueFrom(service.pull(v1408, { force: true }))).rejects.toMatchObject({
                data: { sharedWith: [{ label: "Challenge (1.40.8)", synced: true }] },
            });
        });

        it("does not ask about shared folders when the pull goes into a new version folder (minor)", async () => {
            await link(v1408, "Beat Saber_Data/CustomLevels");
            const { data: first } = await create(v1408, "T");
            const v1410: BSVersion = { BSVersion: "1.41.0" };
            installed.push(v1410);
            await mkdir(folderOf(v1410), { recursive: true });
            await new FolderSyncStore(syncRoot).writeManifest({ ...first, revision: "r2", parentRevision: first.revision, game: { version: "1.41.0", store: "steam" } });

            const { data } = await lastValueFrom(service.pull(v1408));

            expect(data.version.BSVersion).toBe("1.41.0");
        });
    });

    describe("Google Drive targets and moving", () => {
        it("moves an instance to another target under the same id", async () => {
            const { data: first } = await create(v1408, "T");
            await put(v1408, "UserData/cfg.json", "v2");
            const newRoot = path.join(base, "new-sync");

            await lastValueFrom(service.moveToTarget(v1408, newRoot));

            const moved = await new FolderSyncStore(newRoot).readManifest(first.instanceId);
            expect(moved.instanceId).toBe(first.instanceId);
            expect(await readFile(path.join(newRoot, first.instanceId, "files", "UserData", "cfg.json"), "utf-8")).toBe("v2");
            expect(deps.state.get(first.instanceId).storeTarget).toBe(newRoot);
            expect((await new FolderSyncStore(syncRoot).readManifest(first.instanceId)).revision).toBe(first.revision);
            expect(await service.getStatus(v1408)).toBe("in-sync");
        });

        it("refuses to move while the synced copy is newer or in conflict", async () => {
            const { data: first } = await create(v1408, "T");
            deps.state.save({ ...deps.state.get(first.instanceId), lastSyncedRevision: "older" });

            await expect(lastValueFrom(service.moveToTarget(v1408, path.join(base, "new-sync")))).rejects.toMatchObject({ code: "sync-conflict" });
        });

        it("refuses to move onto a target that already holds the instance", async () => {
            await create(v1408, "T");
            const copyRoot = path.join(base, "copy-sync");
            await copy(syncRoot, copyRoot);

            await expect(lastValueFrom(service.moveToTarget(v1408, copyRoot))).rejects.toMatchObject({ code: "sync-target-has-instance" });
        });

        it("records the Drive OAuth client for Drive targets and refuses another client", async () => {
            driveClientId = "client-A";
            const { data: first } = await create(v1408, "T");
            deps.state.save({ ...deps.state.get(first.instanceId), storeKind: "gdrive", driveClientId: "client-A" });
            driveClientId = "client-B";

            await expect(service.getStatus(v1408)).rejects.toMatchObject({ code: "sync-drive-client-mismatch" });
        });

        it("saves the target kind and Drive client when linking a Drive target", async () => {
            driveClientId = "client-A";
            deps.createStore = target => new FolderSyncStore(target.startsWith("gdrive://") ? syncRoot : target);
            const { data: first } = await lastValueFrom(service.createInstance(v1408, { storeTarget: "gdrive://acc/root1", name: "T" }));

            expect(deps.state.get(first.instanceId)).toMatchObject({ storeKind: "gdrive", driveClientId: "client-A", storeTarget: "gdrive://acc/root1" });
        });
    });

    describe("interrupted push recovery (C1)", () => {
        it("stays usable and completes on retry after a push failed mid-upload", async () => {
            const { data: first } = await create(v1408, "T");
            await put(v1408, "UserData/cfg.json", "v2");
            await put(v1408, "UserData/new.json", "n");
            const realCreate = deps.createStore;
            let failNext = true;
            deps.createStore = target => {
                const store = realCreate(target);
                const writeFile = store.writeFile.bind(store);
                store.writeFile = async (...args: Parameters<typeof store.writeFile>) => {
                    if (failNext && args[1] === "UserData/new.json") { failNext = false; throw new Error("token expired"); }
                    return writeFile(...args);
                };
                return store;
            };

            await expect(lastValueFrom(service.push(v1408))).rejects.toThrow("token expired");

            // the live manifest still describes revision 1, whose cfg.json now sits in history/
            expect(await service.getStatus(v1408)).toBe("local-changed");
            const other = path.join(base, "other.json");
            await new FolderSyncStore(syncRoot).readFileTo(first.instanceId, "UserData/cfg.json", other, { expected: first.files["UserData/cfg.json"], revision: first.revision });
            expect(await readFile(other, "utf-8")).toBe("v1");

            const { data: pushed } = await lastValueFrom(service.push(v1408));
            expect(Object.keys(pushed.files).sort()).toEqual(["UserData/cfg.json", "UserData/new.json"]);
            expect(await service.getStatus(v1408)).toBe("in-sync");
        });
    });

    describe("Drive client mismatch scope (I5)", () => {
        const mismatched = async () => {
            driveClientId = "client-A";
            const { data: first } = await create(v1408, "T");
            deps.state.save({ ...deps.state.get(first.instanceId), storeKind: "gdrive", driveClientId: "client-A" });
            driveClientId = "client-B";
            return first;
        };

        it("still lets settings, location and unlink change", async () => {
            const first = await mismatched();

            await service.setLaunchMode(v1408, "off");
            await service.setExtraExcludes(v1408, ["UserData/X/"]);
            await service.setStoreTarget(v1408, syncRoot);
            expect(deps.state.get(first.instanceId)).toMatchObject({ launchMode: "off", storeKind: "folder" });
        });

        it("says Google Drive is not set up when no client is configured", async () => {
            await mismatched();
            driveClientId = undefined;

            await expect(service.getStatus(v1408)).rejects.toMatchObject({ code: "sync-drive-not-configured" });
        });
    });

    it("does not hide errors from the move target", async () => {
        await create(v1408, "T");
        const realCreate = deps.createStore;
        deps.createStore = target => {
            const store = realCreate(target);
            if (target.endsWith("broken")) {
                store.readManifest = async () => { throw Object.assign(new Error("auth"), { code: "sync-drive-auth" }); };
            }
            return store;
        };

        await expect(lastValueFrom(service.moveToTarget(v1408, path.join(base, "broken")))).rejects.toMatchObject({ code: "sync-drive-auth" });
    });

    it("runs operations on one instance one after another", async () => {
        const { data: first } = await create(v1408, "T");
        await put(v1408, "UserData/cfg.json", "v2");
        const realCreate = deps.createStore;
        let uploads = 0;
        deps.createStore = target => {
            const store = realCreate(target);
            const writeFile = store.writeFile.bind(store);
            store.writeFile = async (...args: Parameters<typeof store.writeFile>) => { uploads++; await new Promise(resolve => { setTimeout(resolve, 20); }); return writeFile(...args); };
            return store;
        };

        const results = await Promise.allSettled([lastValueFrom(service.push(v1408)), lastValueFrom(service.push(v1408))]);

        expect(uploads).toBe(1);
        expect(results.map(r => r.status)).toEqual(["fulfilled", "fulfilled"]);
        expect((await new FolderSyncStore(syncRoot).readManifest(first.instanceId)).files["UserData/cfg.json"].size).toBe(2);
    });

    describe("replays and built-in levels", () => {
        const BL = "UserData/BeatLeader/Replays/";
        const LL = "UserData/LocalLeaderboard/Replays/";

        it("leaves replays and built-in levels out until a replay folder is kept", async () => {
            await put(v1408, `${BL}a.bsor`, "bl");
            await put(v1408, `${LL}a.bsor`, "ll");
            await put(v1408, "Beat Saber_Data/CustomLevels/Jaroslav Beck - Magic (Built in)/song.egg", "magic");
            const { data: first } = await create(v1408, "T");

            expect(Object.keys(first.files).sort()).toEqual(["UserData/cfg.json"]);
            expect(first.keepReplays).toEqual([]);
            expect((await service.listReplayFolders(v1408)).map(f => f.path).sort()).toEqual([BL, LL]);

            await service.setKeepReplays(v1408, [BL]);
            expect(await service.getStatus(v1408)).toBe("local-changed");
            const { data: second } = await lastValueFrom(service.push(v1408));

            expect(second.keepReplays).toEqual([BL]);
            expect(Object.keys(second.files)).toContain(`${BL}a.bsor`);
            expect(Object.keys(second.files)).not.toContain(`${LL}a.bsor`);
            expect(await service.getStatus(v1408)).toBe("in-sync");
        });

        it("syncs the replay folders chosen when creating the instance from the first push", async () => {
            await put(v1408, `${BL}a.bsor`, "bl");
            await put(v1408, `${LL}a.bsor`, "ll");

            const { data: first } = await lastValueFrom(service.createInstance(v1408, { storeTarget: syncRoot, name: "T", keepReplays: [BL] }));

            expect(first.keepReplays).toEqual([BL]);
            expect(Object.keys(first.files)).toContain(`${BL}a.bsor`);
            expect(Object.keys(first.files)).not.toContain(`${LL}a.bsor`);
            expect(await service.getStatus(v1408)).toBe("in-sync");
        });

        it("rejects folders that are not replay folders", async () => {
            await create(v1408, "T");
            await expect(service.setKeepReplays(v1408, ["UserData/"])).rejects.toMatchObject({ code: "sync-invalid-exclude" });
        });

        it("pulls leave replay folders the remote does not sync alone, and adopt the remote's choice", async () => {
            await put(v1408, `${BL}a.bsor`, "bl");
            const { data: first } = await create(v1408, "T");
            await service.setKeepReplays(v1408, [BL]);
            await lastValueFrom(service.push(v1408));

            // Another PC (own sync state) with its own replays in both folders
            const pc2 = new InstanceSyncService({ ...deps, state: new SyncStateRepository(fakeConfig()) });
            const other: BSVersion = { BSVersion: "1.40.8", name: "Other" };
            installed.push(other);
            await put(other, `${LL}mine.bsor`, "only here");
            await put(other, `${BL}mine.bsor`, "bl here");
            await deps.versions.setVersionSyncInstanceId(v1408, null);
            await lastValueFrom(pc2.linkExisting(other, { storeTarget: syncRoot, instanceId: first.instanceId }));
            await lastValueFrom(pc2.resolveConflict(other, "remote"));

            expect(await readFile(path.join(folderOf(other), `${LL}mine.bsor`), "utf-8")).toBe("only here");
            expect(await pathExists(path.join(folderOf(other), `${BL}a.bsor`))).toBe(true);
            expect(await pathExists(path.join(folderOf(other), `${BL}mine.bsor`))).toBe(false); // the kept folder follows the remote
            expect(await pc2.getStatus(other)).toBe("in-sync");
        });
    });

    describe("cancelling", () => {
        const slowUploads = () => {
            const realCreate = deps.createStore;
            deps.createStore = target => {
                const store = realCreate(target);
                const writeFile = store.writeFile.bind(store);
                store.writeFile = async (...args: Parameters<typeof store.writeFile>) => { await new Promise(resolve => { setTimeout(resolve, 50); }); return writeFile(...args); };
                return store;
            };
        };

        it("cancels a running push and keeps the synced copy as it was", async () => {
            const { data: first } = await create(v1408, "T");
            for (let i = 0; i < 5; i++) { await put(v1408, `UserData/f${i}.json`, `x${i}`); }
            slowUploads();

            const pushing = lastValueFrom(service.push(v1408));
            await new Promise(resolve => { setTimeout(resolve, 30); });
            service.cancel(v1408);

            await expect(pushing).rejects.toMatchObject({ code: "sync-cancelled" });
            expect((await new FolderSyncStore(syncRoot).readManifest(first.instanceId)).revision).toBe(first.revision);
        });

        it("cancels a running export and removes the partial file", async () => {
            for (let i = 0; i < 5; i++) { await put(v1408, `UserData/f${i}.json`, `x${i}`); }
            slowUploads();
            const zip = path.join(base, "export.zip");
            const realFolderStore = FolderSyncStore.prototype.writeFile;
            jest.spyOn(FolderSyncStore.prototype, "writeFile").mockImplementation(async function delayedWrite(this: FolderSyncStore, ...args) {
                await new Promise(resolve => { setTimeout(resolve, 50); });
                return realFolderStore.apply(this, args);
            });

            const exporting = lastValueFrom(service.exportZip(v1408, zip));
            await new Promise(resolve => { setTimeout(resolve, 30); });
            service.cancel(v1408);

            await expect(exporting).rejects.toMatchObject({ code: "sync-cancelled" });
            expect(await pathExists(zip)).toBe(false);
            jest.restoreAllMocks();
        });
    });
});
