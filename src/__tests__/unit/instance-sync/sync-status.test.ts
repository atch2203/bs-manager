import { computeSyncStatus, fingerprint } from "main/services/instance-sync/sync-status";
import { InstanceSyncState, SyncStateRepository } from "main/services/instance-sync/sync-state.repository";
import { ScannedFile } from "main/services/instance-sync/instance-scanner";

const file = (p: string, sha256: string): ScannedFile => ({ path: p, absPath: `/x/${p}`, size: 1, mtimeMs: 0, sha256 });

const state = (lastSyncedRevision: string, lastSyncedFingerprint: string): InstanceSyncState => ({
    instanceId: "i",
    storeKind: "folder",
    storeTarget: "/sync",
    lastSyncedRevision,
    lastSyncedFingerprint,
    extraExcludes: [],
});

describe("fingerprint", () => {
    it("is order independent", () => {
        const a = [file("UserData/a.json", "1"), file("Plugins/b.dll", "2")];
        expect(fingerprint(a)).toBe(fingerprint([...a].reverse()));
    });

    it("changes when a content file changes", () => {
        expect(fingerprint([file("UserData/a.json", "1")])).not.toBe(fingerprint([file("UserData/a.json", "2")]));
    });

    it("ignores game build files", () => {
        expect(fingerprint([file("UserData/a.json", "1"), file("Beat Saber_Data/Managed/Main.dll", "x")]))
            .toBe(fingerprint([file("UserData/a.json", "1"), file("Beat Saber_Data/Managed/Main.dll", "y")]));
    });
});

describe("computeSyncStatus", () => {
    it.each([
        ["in-sync", "F", state("R", "F"), "R", []],
        ["local-changed", "F2", state("R", "F"), "R", []],
        ["remote-changed", "F", state("R", "F"), "R2", []],
        ["conflict", "F2", state("R", "F"), "R2", []],
        ["conflict", "F", state("R", "F"), "R", ["/sync/i/manifest (conflicted copy).json"]],
        ["conflict", "F", null, "R", []],
        ["local-changed", "F", null, null, []],
        ["local-changed", "F", state(null, null), null, []],
    ])("returns %s (local %s, state %o, remote %s, copies %o)", (expected, localFingerprint, st, remoteRevision, conflictCopies) => {
        expect(computeSyncStatus({
            localFingerprint: localFingerprint as string,
            state: st as InstanceSyncState | null,
            remoteRevision: remoteRevision as string | null,
            conflictCopies: conflictCopies as string[],
        })).toBe(expected);
    });
});

describe("SyncStateRepository", () => {
    const fakeConfig = () => {
        const data = new Map<string, unknown>();
        return { get: <T>(k: string) => data.get(k) as T, set: (k: string, v: unknown) => { data.set(k, v); } };
    };

    it("saves and reads state per instance", () => {
        const repo = new SyncStateRepository(fakeConfig());
        repo.save(state("R", "F"));

        expect(repo.get("i")).toEqual(state("R", "F"));
        expect(repo.get("other")).toBeNull();
    });

    it("generates a stable machine id", () => {
        const repo = new SyncStateRepository(fakeConfig());
        const id = repo.machineId();

        expect(id).toMatch(/^[0-9a-f-]{36}$/);
        expect(repo.machineId()).toBe(id);
    });
});
