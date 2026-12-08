import { mkdir, mkdtemp, readFile, rm, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import { lastValueFrom } from "rxjs";
import { pathExists } from "fs-extra";
import { FetchableResolvers } from "main/services/instance-sync/content-classifier";
import { FolderSyncStore } from "main/services/instance-sync/folder-sync-store";
import { runPush } from "main/services/instance-sync/push-executor";
import { SyncManifest } from "main/services/instance-sync/sync-manifest.model";

jest.mock("electron-log", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const noneClaimed: FetchableResolvers = {
    matchMods: async () => ({ mods: [], claimedPaths: new Set() }),
    matchMaps: async () => ({ maps: [], claimedPaths: new Set() }),
    matchModels: async () => ({ models: [], claimedPaths: new Set() }),
};

describe("runPush", () => {
    let instanceRoot: string;
    let syncRoot: string;
    let store: FolderSyncStore;

    const put = async (rel: string, content: string) => {
        const abs = path.join(instanceRoot, rel);
        await mkdir(path.dirname(abs), { recursive: true });
        await writeFile(abs, content);
    };

    const push = async (previous: SyncManifest | null) => {
        const result = await lastValueFrom(runPush({
            store,
            root: instanceRoot,
            instance: { instanceId: "inst", name: "1.40.8 Tournament" },
            game: { version: "1.40.8", store: "steam", steamManifest: "123" },
            resolvers: noneClaimed,
            previous,
            machineId: "machine-a",
            extraExcludes: [],
        }));
        return result.data;
    };

    beforeEach(async () => {
        instanceRoot = await mkdtemp(path.join(os.tmpdir(), "bsm-push-inst-"));
        syncRoot = await mkdtemp(path.join(os.tmpdir(), "bsm-push-sync-"));
        store = new FolderSyncStore(syncRoot);
    });

    afterEach(async () => {
        await rm(instanceRoot, { recursive: true, force: true });
        await rm(syncRoot, { recursive: true, force: true });
    });

    it("first push uploads unfetchable files and writes the manifest last", async () => {
        await put("UserData/cfg.json", "v1");
        await put("Beat Saber_Data/Managed/Main.dll", "game");
        const calls: string[] = [];
        const origWriteFile = store.writeFile.bind(store);
        const origWriteManifest = store.writeManifest.bind(store);
        store.writeFile = async (...args) => { calls.push(`file:${args[1]}`); return origWriteFile(...args); };
        store.writeManifest = async m => { calls.push("manifest"); return origWriteManifest(m); };

        const manifest = await push(null);

        expect(calls).toEqual(["file:UserData/cfg.json", "manifest"]);
        expect(await readFile(path.join(syncRoot, "inst", "files", "UserData", "cfg.json"), "utf-8")).toBe("v1");
        expect(Object.keys(manifest.files)).toEqual(["UserData/cfg.json"]);
        expect(manifest.parentRevision).toBeNull();
        expect(manifest.createdBy).toBe("machine-a");
        expect((await store.readIndex()).inst).toMatchObject({ name: "1.40.8 Tournament", gameVersion: "1.40.8", revision: manifest.revision });
        expect(await pathExists(path.join(syncRoot, "inst", "README.txt"))).toBe(true);
    });

    it("second push uploads only changed files and archives old ones", async () => {
        await put("UserData/cfg.json", "v1");
        await put("UserData/same.json", "same");
        const first = await push(null);
        await put("UserData/cfg.json", "v2");
        const writes: string[] = [];
        const orig = store.writeFile.bind(store);
        store.writeFile = async (...args) => { writes.push(args[1]); return orig(...args); };

        const second = await push(first);

        expect(writes).toEqual(["UserData/cfg.json"]);
        expect(await readFile(path.join(syncRoot, "inst", "history", first.revision, "UserData", "cfg.json"), "utf-8")).toBe("v1");
        expect(await readFile(path.join(syncRoot, "inst", "files", "UserData", "cfg.json"), "utf-8")).toBe("v2");
        expect(second.parentRevision).toBe(first.revision);
    });

    it("archives deleted local files and drops them from the manifest", async () => {
        await put("UserData/gone.json", "bye");
        const first = await push(null);
        await rm(path.join(instanceRoot, "UserData", "gone.json"));

        const second = await push(first);

        expect(second.files["UserData/gone.json"]).toBeUndefined();
        expect(await pathExists(path.join(syncRoot, "inst", "history", first.revision, "UserData", "gone.json"))).toBe(true);
        expect(await pathExists(path.join(syncRoot, "inst", "files", "UserData", "gone.json"))).toBe(false);
    });

    it("reports progress in bytes uploaded", async () => {
        await put("UserData/a.json", "12345");
        await put("UserData/b.json", "123");
        const events: { current: number; total: number; extra?: unknown }[] = [];

        await new Promise<void>((resolve, reject) => {
            runPush({
                store, root: instanceRoot, instance: { instanceId: "inst", name: "T" }, game: { version: "1.40.8", store: "steam" },
                resolvers: noneClaimed, previous: null, machineId: "m", extraExcludes: [],
            }).subscribe({ next: e => events.push(e), error: reject, complete: resolve });
        });

        const uploads = events.filter(e => (e.extra as { phase?: string })?.phase === "upload");
        expect(uploads.at(-1)).toMatchObject({ extra: { phase: "upload", done: 8, total: 8, unit: "bytes" } });
        expect(uploads.map(e => (e.extra as { done: number }).done)).toEqual([...uploads.map(e => (e.extra as { done: number }).done)].sort((a, b) => a - b));
    });

    it("reports each phase in order, ending with the upload", async () => {
        await put("UserData/a.json", "12345");
        const phases: string[] = [];

        await new Promise<void>((resolve, reject) => {
            runPush({
                store, root: instanceRoot, instance: { instanceId: "inst", name: "T" }, game: { version: "1.40.8", store: "steam" },
                resolvers: noneClaimed, previous: null, machineId: "m", extraExcludes: [],
            }).subscribe({ next: e => { const p = (e.extra as { phase?: string })?.phase; if (p && phases.at(-1) !== p) { phases.push(p); } }, error: reject, complete: resolve });
        });

        expect(phases).toEqual(["hash", "remote", "upload"]);
    });
});
