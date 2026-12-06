import crypto from "crypto";
import path from "path";
import { copy } from "fs-extra";
import { Observable, Subscriber } from "rxjs";
import { Progression } from "main/helpers/fs.helpers";
import { BSVersion, BSVersionMetadata } from "shared/bs-version.interface";
import { CustomError } from "shared/models/exceptions/custom-error.class";
import { classifyInstance, FetchableResolvers } from "./content-classifier";
import { createJsonHashCache, ScannedFile, scanInstance } from "./instance-scanner";
import { PullPorts, PullResult, runPull } from "./pull-executor";
import { runPush } from "./push-executor";
import { InstanceIndexEntry, ManifestGame, SyncManifest, SyncStatus } from "./sync-manifest.model";
import { isContentPath } from "./sync-scope";
import { InstanceSyncState, SyncStateRepository } from "./sync-state.repository";
import { computeSyncStatus, fingerprint } from "./sync-status";
import { SyncStore } from "./sync-store.interface";

export interface InstanceSyncDeps {
    versions: {
        getVersionPath(version: BSVersion): Promise<string>;
        getAllVersionMetadata(version: BSVersion): Promise<BSVersionMetadata>;
        setVersionSyncInstanceId(version: BSVersion, instanceId: string | null): Promise<void>;
        getInstalledVersions(): Promise<BSVersion[]>;
        cloneVersion(version: BSVersion, name: string, color: string): Promise<BSVersion>;
    };
    state: SyncStateRepository;
    createStore(storeTarget: string): SyncStore;
    createResolvers(version: BSVersion, root: string): FetchableResolvers;
    createPorts(version: BSVersion): PullPorts;
    versionsDirectory(): string;
    hashCachePath(instanceId: string): string;
}

export interface PullOutcome extends PullResult {
    /** The version the instance now lives in (differs from the input after a game-version switch). */
    version: BSVersion;
}

const DEFAULT_CLONE_COLOR = "#808080";

interface Linked {
    instanceId: string;
    state: InstanceSyncState;
    store: SyncStore;
    root: string;
}

/** Run `work`, emitting its progress on `subscriber`, then complete with the work's result. */
function asProgress<T>(work: (subscriber: Subscriber<Progression<T>>) => Promise<T>): Observable<Progression<T>> {
    return new Observable<Progression<T>>(subscriber => {
        work(subscriber)
            .then(data => {
                subscriber.next({ current: 1, total: 1, data });
                subscriber.complete();
            })
            .catch(e => subscriber.error(e));
    });
}

/** Forward an inner progress Observable's progress (without its data) and resolve with its last data. */
function forward<T>(inner: Observable<Progression<T>>, outer: Subscriber<Progression<unknown>>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        let last: T;
        inner.subscribe({
            next: p => {
                last = p.data ?? last;
                outer.next({ current: p.current, total: p.total });
            },
            error: reject,
            complete: () => resolve(last),
        });
    });
}

export class InstanceSyncService {
    constructor(private readonly deps: InstanceSyncDeps) {}

    private assertSyncable(version: BSVersion): void {
        if (version.steam || version.oculus) {
            throw new CustomError("Store-managed installs cannot be synced", "sync-unsupported-version");
        }
    }

    private gameOf(version: BSVersion, metadata: BSVersionMetadata | undefined): ManifestGame {
        return {
            version: version.BSVersion,
            store: metadata?.store ?? "steam",
            steamManifest: version.BSManifest,
            oculusBinaryId: version.OculusBinaryId,
        };
    }

    private async linked(version: BSVersion): Promise<Linked> {
        const instanceId = (await this.deps.versions.getAllVersionMetadata(version))?.syncInstanceId;
        const state = instanceId ? this.deps.state.get(instanceId) : null;
        if (!state) {
            throw new CustomError("Version is not linked to a sync instance", "sync-not-linked");
        }
        return {
            instanceId,
            state,
            store: this.deps.createStore(state.storeTarget),
            root: await this.deps.versions.getVersionPath(version),
        };
    }

    private async scan(root: string, state: InstanceSyncState): Promise<ScannedFile[]> {
        const cache = await createJsonHashCache(this.deps.hashCachePath(state.instanceId));
        const files = await scanInstance(root, { extraExcludes: state.extraExcludes, cache });
        await cache.save();
        return files;
    }

    private markSynced(state: InstanceSyncState, revision: string, files: ScannedFile[]): void {
        this.deps.state.save({ ...state, lastSyncedRevision: revision, lastSyncedFingerprint: fingerprint(files) });
    }

    private async statusOf(link: Linked): Promise<SyncStatus> {
        const [files, remote, conflictCopies] = await Promise.all([
            this.scan(link.root, link.state),
            link.store.readManifest(link.instanceId),
            link.store.findConflictCopies(link.instanceId),
        ]);
        return computeSyncStatus({ localFingerprint: fingerprint(files), state: link.state, remoteRevision: remote?.revision ?? null, conflictCopies });
    }

    private backupRoot(instanceId: string): string {
        return path.join(this.deps.versionsDirectory(), ".sync-backups", instanceId);
    }

    /** Clone an installed version of the manifest's game version, named after the instance. */
    private async cloneForInstance(remote: SyncManifest): Promise<BSVersion> {
        const candidates = (await this.deps.versions.getInstalledVersions()).filter(v => v.BSVersion === remote.game.version);
        const base = candidates.find(v => !v.name) ?? candidates[0];
        if (!base) {
            throw new CustomError(`Beat Saber ${remote.game.version} must be installed first`, "sync-needs-game-version", { gameVersion: remote.game.version });
        }
        return this.deps.versions.cloneVersion(base, remote.name, base.color ?? DEFAULT_CLONE_COLOR);
    }

    private async pullInto(version: BSVersion, link: Linked, remote: SyncManifest, outer: Subscriber<Progression<unknown>>): Promise<PullOutcome> {
        const files = await this.scan(link.root, link.state);
        const local = await classifyInstance(files, this.deps.createResolvers(version, link.root));
        const result = await forward(runPull({
            store: link.store,
            root: link.root,
            remote,
            local,
            ports: this.deps.createPorts(version),
            backupDir: path.join(this.backupRoot(link.instanceId), "pull-tmp"),
        }), outer);
        this.markSynced(link.state, remote.revision, await this.scan(link.root, link.state));
        return { ...result, version };
    }

    private async requireRemote(store: SyncStore, instanceId: string): Promise<SyncManifest> {
        const remote = await store.readManifest(instanceId);
        if (!remote) {
            throw new CustomError("Sync instance not found in the sync folder", "sync-remote-missing");
        }
        return remote;
    }

    public async listRemoteInstances(storeTarget: string): Promise<InstanceIndexEntry[]> {
        return Object.values(await this.deps.createStore(storeTarget).readIndex());
    }

    public createInstance(version: BSVersion, opts: { storeTarget: string; name: string }): Observable<Progression<SyncManifest>> {
        return asProgress(async subscriber => {
            this.assertSyncable(version);
            const instanceId = crypto.randomUUID();
            await this.deps.versions.setVersionSyncInstanceId(version, instanceId);
            this.deps.state.save({ instanceId, storeKind: "folder", storeTarget: opts.storeTarget, lastSyncedRevision: null, lastSyncedFingerprint: null, extraExcludes: [] });
            return this.pushLinked(version, await this.linked(version), opts.name, null, subscriber);
        });
    }

    public async linkExisting(version: BSVersion, opts: { storeTarget: string; instanceId: string }): Promise<SyncStatus> {
        this.assertSyncable(version);
        await this.requireRemote(this.deps.createStore(opts.storeTarget), opts.instanceId);
        await this.deps.versions.setVersionSyncInstanceId(version, opts.instanceId);
        this.deps.state.save({ instanceId: opts.instanceId, storeKind: "folder", storeTarget: opts.storeTarget, lastSyncedRevision: null, lastSyncedFingerprint: null, extraExcludes: [] });
        return this.getStatus(version);
    }

    public pullNewInstance(opts: { storeTarget: string; instanceId: string }): Observable<Progression<BSVersion>> {
        return asProgress(async subscriber => {
            const store = this.deps.createStore(opts.storeTarget);
            const remote = await this.requireRemote(store, opts.instanceId);
            const version = await this.cloneForInstance(remote);
            await this.deps.versions.setVersionSyncInstanceId(version, opts.instanceId);
            this.deps.state.save({ instanceId: opts.instanceId, storeKind: "folder", storeTarget: opts.storeTarget, lastSyncedRevision: null, lastSyncedFingerprint: null, extraExcludes: [] });
            const outcome = await this.pullInto(version, await this.linked(version), remote, subscriber);
            return outcome.version;
        });
    }

    public async getStatus(version: BSVersion): Promise<SyncStatus> {
        return this.statusOf(await this.linked(version));
    }

    private async pushLinked(version: BSVersion, link: Linked, name: string | null, previous: SyncManifest | null, outer: Subscriber<Progression<unknown>>): Promise<SyncManifest> {
        const metadata = await this.deps.versions.getAllVersionMetadata(version);
        const cache = await createJsonHashCache(this.deps.hashCachePath(link.instanceId));
        const manifest = await forward(runPush({
            store: link.store,
            root: link.root,
            instance: { instanceId: link.instanceId, name: name ?? previous?.name ?? version.name ?? version.BSVersion },
            game: this.gameOf(version, metadata),
            resolvers: this.deps.createResolvers(version, link.root),
            previous,
            machineId: this.deps.state.machineId(),
            extraExcludes: link.state.extraExcludes,
            cache,
        }), outer);
        await cache.save();
        this.markSynced(link.state, manifest.revision, await this.scan(link.root, link.state));
        return manifest;
    }

    public push(version: BSVersion, force = false): Observable<Progression<SyncManifest>> {
        return asProgress(async subscriber => {
            const link = await this.linked(version);
            if (!force) {
                const status = await this.statusOf(link);
                if (status === "conflict" || status === "remote-changed") {
                    throw new CustomError(`Cannot push: ${status}`, "sync-conflict", { status });
                }
            }
            return this.pushLinked(version, link, null, await link.store.readManifest(link.instanceId), subscriber);
        });
    }

    public pull(version: BSVersion, force = false): Observable<Progression<PullOutcome>> {
        return asProgress(async subscriber => {
            const link = await this.linked(version);
            if (!force && (await this.statusOf(link)) === "conflict") {
                throw new CustomError("Cannot pull: conflict", "sync-conflict", { status: "conflict" });
            }
            const remote = await this.requireRemote(link.store, link.instanceId);

            if (remote.game.version === version.BSVersion) {
                return this.pullInto(version, link, remote, subscriber);
            }

            // Game version changed on the other PC: new folder for the new version, old folder left untouched
            const switched = await this.cloneForInstance(remote);
            await this.deps.versions.setVersionSyncInstanceId(version, null);
            await this.deps.versions.setVersionSyncInstanceId(switched, link.instanceId);
            return this.pullInto(switched, await this.linked(switched), remote, subscriber);
        });
    }

    public resolveConflict(version: BSVersion, keep: "local" | "remote"): Observable<Progression<unknown>> {
        if (keep === "local") {
            return this.push(version, true);
        }
        return asProgress(async subscriber => {
            const link = await this.linked(version);
            const stamp = new Date().toISOString().replace(/[:.]/g, "-");
            const backupDir = path.join(this.backupRoot(link.instanceId), stamp);
            for (const f of (await this.scan(link.root, link.state)).filter(file => isContentPath(file.path))) {
                await copy(f.absPath, path.join(backupDir, ...f.path.split("/")));
            }
            return forward(this.pull(version, true), subscriber);
        });
    }
}
