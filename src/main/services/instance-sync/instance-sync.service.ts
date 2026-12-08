import crypto from "crypto";
import { Dirent } from "fs";
import path from "path";
import { lstat, mkdir, readdir, realpath, rm, unlink } from "fs/promises";
import { copy } from "fs-extra";
import { Observable, Subscriber } from "rxjs";
import { Progression } from "main/helpers/fs.helpers";
import { BSVersion, BSVersionMetadata } from "shared/bs-version.interface";
import { CustomError } from "shared/models/exceptions/custom-error.class";
import { classifyInstance, FetchableResolvers } from "./content-classifier";
import { createJsonHashCache, findReplayFolders, hashFiles, ReplayFolder, ScannedFile, scanInstance } from "./instance-scanner";
import { findNotReady, PullPorts, PullResult, recoverInterruptedPull, runPull } from "./pull-executor";
import { phaseReporter, runPush } from "./push-executor";
import { RemoteStillSyncingError, throwIfCancelled } from "./sync-errors";
import { buildConflictReport, ConflictReport } from "./conflict-report";
import { InstanceIndex, InstanceIndexEntry, LaunchSyncMode, ManifestContent, ManifestGame, SyncInfo, SyncManifest, SyncStatus } from "./sync-manifest.model";
import { CONTENT_ROOTS, isContentPath, KeepReplays, replayFolderOf } from "./sync-scope";
import { InstanceSyncState, SyncStateRepository } from "./sync-state.repository";
import { computeSyncStatus, fingerprint, FINGERPRINT_PREFIX, legacyFingerprint } from "./sync-status";
import { SyncStore } from "./sync-store.interface";
import { FolderSyncStore } from "./folder-sync-store";
import { parseTarget } from "./sync-target";
import { validateRemoteManifest } from "./manifest-validation";

export interface InstanceSyncDeps {
    versions: {
        getVersionPath(version: BSVersion): Promise<string>;
        getAllVersionMetadata(version: BSVersion): Promise<BSVersionMetadata>;
        setVersionSyncInstanceId(version: BSVersion, instanceId: string | null): Promise<void>;
        getInstalledVersions(): Promise<BSVersion[]>;
        cloneVersion(version: BSVersion, name: string, color: string): Promise<BSVersion>;
        deleteVersion(version: BSVersion): Promise<void>;
    };
    state: SyncStateRepository;
    createStore(storeTarget: string): SyncStore;
    createResolvers(version: BSVersion, root: string): FetchableResolvers;
    createPorts(version: BSVersion): PullPorts | Promise<PullPorts>;
    versionsDirectory(): string;
    hashCachePath(instanceId: string): string;
    /** Zip helpers (Archive / BsmZipExtractor in production). */
    zip: {
        create(srcDir: string, outPath: string, onProgress?: (bytesDone: number, bytesTotal: number) => void, signal?: AbortSignal): Promise<void>;
        /** `only` limits extraction to the entry names it accepts (forward slashes). */
        extract(zipPath: string, destDir: string, only?: (entryName: string) => boolean): Promise<void>;
    };
    /** A fresh empty temporary folder. */
    tempDir(): Promise<string>;
    /** OAuth client ID configured for Google Drive (drive.file only sees that client's files). */
    currentDriveClientId?(): string | undefined;
}

export interface ZipInstanceInfo {
    instanceId: string;
    name: string;
    gameVersion: string;
    /** The version on this PC linked to that instance, if any. */
    linkedVersion: BSVersion | null;
    /** "Update" is possible: a linked version exists and runs the zip's game version. */
    canUpdate: boolean;
    /** The zip's game version is installed (needed for "Download as new version"). */
    gameInstalled: boolean;
}

export interface ZipImportOutcome {
    version: BSVersion;
    missingUpstream: PullResult["missingUpstream"];
}

/** Instance ids become folder and file names: only plain ids are accepted from outside. */
const SAFE_INSTANCE_ID = /^[A-Za-z0-9-]{1,64}$/;

export interface PullOutcome extends PullResult {
    /** The version the instance now lives in (differs from the input after a game-version switch). */
    version: BSVersion;
}

const DEFAULT_CLONE_COLOR = "#808080";
/** Revisions kept in the sync folder's history/, and conflict backups kept per instance on this PC. */
export const KEEP_REVISIONS = 10;
const MAX_NAME_ATTEMPTS = 20;

/** A running operation: where its progress goes, and what cancels it. */
interface Op {
    outer: Subscriber<Progression<unknown>>;
    signal?: AbortSignal;
}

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
                outer.next({ current: p.current, total: p.total, extra: p.extra });
            },
            error: reject,
            complete: () => resolve(last),
        });
    });
}

/**
 * Folders inside content roots that are symlinks/junctions, at any depth (e.g. CustomLevels, or a single
 * UserData/<mod> folder shared via VersionFolderLinkerService). Manifest paths with a trailing "/".
 */
async function linkedContentRoots(root: string): Promise<string[]> {
    const linked: string[] = [];
    const walk = async (rel: string): Promise<void> => {
        const abs = path.join(root, ...rel.split("/").filter(Boolean));
        const st = await lstat(abs).catch((): null => null);
        if (!st) { return; }
        if (st.isSymbolicLink()) {
            linked.push(`${rel}/`);
            return;
        }
        if (!st.isDirectory()) { return; }
        for (const entry of await readdir(abs, { withFileTypes: true }).catch((): Dirent[] => [])) {
            if (entry.isDirectory() || entry.isSymbolicLink()) {
                await walk(`${rel}/${entry.name}`);
            }
        }
    };
    for (const contentRoot of CONTENT_ROOTS) {
        await walk(contentRoot.replace(/\/$/, ""));
    }
    return linked;
}

export class InstanceSyncService {
    /** Per-instance queue: push/pull/move on one instance never overlap (each has its own Drive listing cache). */
    private readonly locks = new Map<string, Promise<unknown>>();
    /** Running operations by cancel key. */
    private readonly running = new Map<string, Set<AbortController>>();

    constructor(private readonly deps: InstanceSyncDeps) {}

    private exclusive<T>(instanceId: string, work: () => Promise<T>): Promise<T> {
        const previous = this.locks.get(instanceId) ?? Promise.resolve();
        const run = previous.catch(() => undefined).then(work);
        const settled = run.catch(() => undefined);
        this.locks.set(instanceId, settled);
        settled.then(() => { if (this.locks.get(instanceId) === settled) { this.locks.delete(instanceId); } });
        return run;
    }

    /** Like asProgress, with an AbortSignal that cancel() for the same version (or null) triggers. */
    private cancellable<T>(version: BSVersion | null, work: (op: Op) => Promise<T>): Observable<Progression<T>> {
        return asProgress<T>(async subscriber => {
            const key = InstanceSyncService.cancelKey(version);
            const controller = new AbortController();
            const running = this.running.get(key) ?? new Set<AbortController>();
            running.add(controller);
            this.running.set(key, running);
            try {
                return await work({ outer: subscriber, signal: controller.signal });
            } finally {
                running.delete(controller);
                if (!running.size) { this.running.delete(key); }
            }
        });
    }

    private static cancelKey(version: BSVersion | null): string {
        return version ? `${version.BSVersion}\0${version.name ?? ""}` : "";
    }

    /**
     * Cancel what is running for `version` (null: zip imports and new-instance pulls).
     * Pushes stop before the manifest is written; pulls roll back; exports remove the partial zip.
     */
    public cancel(version: BSVersion | null): void {
        for (const controller of this.running.get(InstanceSyncService.cancelKey(version)) ?? []) {
            controller.abort();
        }
    }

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

    /** `checkDriveClient` is false for changes that never touch the store (settings, location). */
    private async linked(version: BSVersion, checkDriveClient = true): Promise<Linked> {
        const instanceId = (await this.deps.versions.getAllVersionMetadata(version))?.syncInstanceId;
        const state = instanceId ? this.deps.state.get(instanceId) : null;
        if (!state) {
            throw new CustomError("Version is not linked to a sync instance", "sync-not-linked");
        }
        const root = await this.deps.versions.getVersionPath(version);
        await this.assertSingleLink(instanceId, root);
        if (checkDriveClient && state.storeKind === "gdrive") {
            const current = this.deps.currentDriveClientId?.();
            if (!current) {
                throw new CustomError("Google Drive is not set up", "sync-drive-not-configured");
            }
            if (state.driveClientId && state.driveClientId !== current) {
                throw new CustomError("This instance was synced with another Google OAuth client", "sync-drive-client-mismatch", { expected: state.driveClientId });
            }
        }
        return { instanceId, state, store: this.deps.createStore(state.storeTarget), root };
    }

    /** Two folders pushing to one instance would silently overwrite each other (e.g. after a plain Clone). */
    private async assertSingleLink(instanceId: string, root: string): Promise<void> {
        for (const other of await this.deps.versions.getInstalledVersions()) {
            const otherRoot = await this.deps.versions.getVersionPath(other).catch((): string => null);
            if (!otherRoot || otherRoot === root) { continue; }
            const otherId = (await this.deps.versions.getAllVersionMetadata(other).catch((): null => null))?.syncInstanceId;
            if (otherId === instanceId) {
                throw new CustomError("Another version folder is linked to the same sync instance", "sync-duplicate-link", { other });
            }
        }
    }

    /**
     * Pulling writes and deletes through shared (linked) content folders, which changes every version using them.
     * Refuse unless the user allowed it; the error names the folders and the other versions sharing them.
     * Resolves true when shared folders are involved (and allowed).
     */
    private async checkLinkedContent(root: string, allowShared = false): Promise<boolean> {
        const linked = await linkedContentRoots(root);
        if (!linked.length) {
            return false;
        }
        if (allowShared) {
            return true;
        }
        const sharedWith: { label: string; synced: boolean }[] = [];
        const targets = await Promise.all(linked.map(f => realpath(path.join(root, ...f.split("/").filter(Boolean))).catch((): string => null)));
        for (const other of await this.deps.versions.getInstalledVersions()) {
            const otherRoot = await this.deps.versions.getVersionPath(other).catch((): string => null);
            if (!otherRoot || otherRoot === root) { continue; }
            for (const [i, f] of linked.entries()) {
                const otherTarget = await realpath(path.join(otherRoot, ...f.split("/").filter(Boolean))).catch((): string => null);
                if (otherTarget && otherTarget === targets[i]) {
                    const otherId = (await this.deps.versions.getAllVersionMetadata(other).catch((): null => null))?.syncInstanceId;
                    sharedWith.push({
                        label: other.name ? `${other.name} (${other.BSVersion})` : other.BSVersion,
                        synced: !!(otherId && this.deps.state.get(otherId)),
                    });
                    break;
                }
            }
        }
        throw new CustomError("This version uses shared folders", "sync-linked-content", { folders: linked, sharedWith });
    }

    private sharedBackupDir(instanceId: string): string {
        return path.join(this.backupRoot(instanceId), `${new Date().toISOString().replace(/[:.]/g, "-")}-shared`);
    }

    /** Turn inherited links into empty real folders so a pull never writes into content shared with other versions. */
    private async replaceLinkedContent(root: string): Promise<void> {
        for (const contentRoot of await linkedContentRoots(root)) {
            const abs = path.join(root, ...contentRoot.split("/").filter(Boolean));
            await unlink(abs); // removes the link itself, never its target
            await mkdir(abs, { recursive: true });
        }
    }

    /** List files only (no hashing): enough for status fingerprints and backups. */
    private scan(root: string, state: InstanceSyncState, keepReplays: KeepReplays = state.keepReplays ?? []): Promise<ScannedFile[]> {
        return scanInstance(root, { extraExcludes: state.extraExcludes, keepReplays });
    }

    /**
     * Replay folders `remote` covers. Pulls and comparisons scan with these, so replay folders the remote left out
     * are neither deleted nor reported as differences. Manifests from before the option hold every replay folder.
     */
    private static remoteReplays(remote: SyncManifest): KeepReplays {
        return remote.keepReplays ?? "all";
    }

    /** The replay choice is per instance: a pull adopts the remote's (older manifests keep this PC's). */
    private static adoptReplays(state: InstanceSyncState, remote: SyncManifest): InstanceSyncState {
        return remote.keepReplays ? { ...state, keepReplays: [...remote.keepReplays] } : state;
    }

    /** Split `files` into references and files to upload, hashing only the latter (through the hash cache). */
    private async classify(version: BSVersion, root: string, files: ScannedFile[], cacheId: string, op?: Op): Promise<ManifestContent> {
        const cache = await createJsonHashCache(this.deps.hashCachePath(cacheId));
        try {
            return await classifyInstance(files, this.deps.createResolvers(version, root), { cache, report: op && phaseReporter(op.outer), signal: op?.signal });
        } finally {
            await cache.save().catch((): void => undefined);
        }
    }

    private markSynced(state: InstanceSyncState, revision: string, files: ScannedFile[], missingUpstream = state.missingUpstream): void {
        this.deps.state.save({ ...state, lastSyncedRevision: revision, lastSyncedFingerprint: fingerprint(files), missingUpstream, lastSyncedAt: new Date().toISOString() });
    }

    /**
     * States saved before size+mtime fingerprints hold a content-hash fingerprint: check it once the old way
     * (hashing content files) and, if nothing changed, store the new fingerprint so later checks stay fast.
     */
    private async upgradeFingerprint(state: InstanceSyncState, files: ScannedFile[]): Promise<InstanceSyncState> {
        const stored = state.lastSyncedFingerprint;
        if (!stored || stored.startsWith(FINGERPRINT_PREFIX)) {
            return state;
        }
        const content = files.filter(f => isContentPath(f.path));
        const cache = await createJsonHashCache(this.deps.hashCachePath(state.instanceId));
        await hashFiles(content, { cache });
        await cache.save().catch((): void => undefined);
        if (legacyFingerprint(content) !== stored) {
            return state; // really changed: stays "local-changed" until the next sync
        }
        const upgraded = { ...state, lastSyncedFingerprint: fingerprint(files) };
        this.deps.state.save(upgraded);
        return upgraded;
    }

    private backupRoot(instanceId: string): string {
        return path.join(this.deps.versionsDirectory(), ".sync-backups", instanceId);
    }

    /** Keep the newest conflict backups (timestamp folders); pull journals are handled by recovery. */
    private async pruneLocalBackups(instanceId: string): Promise<void> {
        const dir = this.backupRoot(instanceId);
        const stamps = (await readdir(dir).catch((): string[] => [])).filter(d => !d.startsWith("pull-")).sort().reverse();
        for (const old of stamps.slice(KEEP_REVISIONS)) {
            await rm(path.join(dir, old), { recursive: true, force: true });
        }
    }

    /** Undo pulls that crashed (power loss, killed process) before their own rollback could run. */
    private async recoverInterruptedPulls(instanceId: string): Promise<void> {
        const dir = this.backupRoot(instanceId);
        for (const entry of await readdir(dir).catch((): string[] => [])) {
            if (entry.startsWith("pull-")) {
                await recoverInterruptedPull(path.join(dir, entry));
            }
        }
    }

    /** The remote manifest, verified complete; throws RemoteStillSyncingError while a sync client is mid-transfer. */
    private async readyRemote(store: SyncStore, instanceId: string): Promise<SyncManifest | null> {
        if (!SAFE_INSTANCE_ID.test(instanceId)) {
            throw new CustomError("Invalid sync instance id", "sync-invalid-manifest", instanceId);
        }
        const remote = await store.readManifest(instanceId);
        if (remote && remote.instanceId !== instanceId) {
            throw new CustomError("Sync manifest does not match its instance folder", "sync-invalid-manifest", remote.instanceId);
        }
        if (remote) {
            const notReady = await findNotReady(store, instanceId, remote.files, undefined, remote.revision);
            if (notReady.length) {
                throw new RemoteStillSyncingError(notReady);
            }
        }
        return remote;
    }

    private async statusOf(link: Linked): Promise<SyncStatus> {
        await this.recoverInterruptedPulls(link.instanceId);
        let remote: SyncManifest | null;
        try {
            remote = await this.readyRemote(link.store, link.instanceId);
        } catch (e) {
            if (e instanceof RemoteStillSyncingError) { return "remote-syncing"; }
            throw e;
        }
        if (!remote && link.state.lastSyncedRevision) {
            // Synced before but nothing there now: folder unplugged, not mounted yet, or deleted
            throw new CustomError("The sync folder or this instance in it cannot be found", "sync-store-unavailable");
        }
        const [files, conflictCopies] = await Promise.all([
            this.scan(link.root, link.state),
            link.store.findConflictCopies(link.instanceId),
        ]);
        const state = await this.upgradeFingerprint(link.state, files);
        return computeSyncStatus({ localFingerprint: fingerprint(files), state, remoteRevision: remote?.revision ?? null, conflictCopies });
    }

    /** Clone an installed version of the manifest's game version under a free name derived from the instance name. */
    private async cloneForInstance(remote: SyncManifest): Promise<BSVersion> {
        const candidates = (await this.deps.versions.getInstalledVersions()).filter(v => v.BSVersion === remote.game.version && !v.steam && !v.oculus);
        const all = (await this.deps.versions.getInstalledVersions()).filter(v => v.BSVersion === remote.game.version);
        const base = candidates.find(v => !v.name) ?? candidates[0] ?? all[0];
        if (!base) {
            throw new CustomError(`Beat Saber ${remote.game.version} must be installed first`, "sync-needs-game-version", { gameVersion: remote.game.version });
        }
        for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt++) {
            const name = attempt === 1 ? remote.name : `${remote.name} (${attempt})`;
            try {
                const clone = await this.deps.versions.cloneVersion(base, name, base.color ?? DEFAULT_CLONE_COLOR);
                await this.replaceLinkedContent(await this.deps.versions.getVersionPath(clone));
                return clone;
            } catch (e) {
                if ((e as CustomError)?.code !== "VersionAlreadExist") { throw e; }
            }
        }
        throw new CustomError("No free folder name for the instance", "VersionAlreadExist");
    }

    private async pullInto(version: BSVersion, link: Linked, remote: SyncManifest, op: Op, allowShared = false): Promise<PullOutcome> {
        await this.recoverInterruptedPulls(link.instanceId);
        const shared = await this.checkLinkedContent(link.root, allowShared);
        const local = await this.classify(version, link.root, await this.scan(link.root, link.state, InstanceSyncService.remoteReplays(remote)), link.instanceId, op);
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const result = await forward(runPull({
            store: link.store,
            root: link.root,
            remote,
            local,
            ports: await this.deps.createPorts(version),
            backupDir: path.join(this.backupRoot(link.instanceId), `pull-${stamp}`),
            keepBackupDir: shared ? this.sharedBackupDir(link.instanceId) : undefined,
            signal: op.signal,
        }), op.outer);
        if (shared) {
            await this.pruneLocalBackups(link.instanceId);
        }

        // Items upstream no longer serves are remembered, and kept in the manifest by later pushes
        const adopted = InstanceSyncService.adoptReplays(link.state, remote);
        this.markSynced(adopted, remote.revision, await this.scan(link.root, adopted), result.missingUpstream);
        return { ...result, version };
    }

    private async requireRemote(store: SyncStore, instanceId: string): Promise<SyncManifest> {
        const remote = await this.readyRemote(store, instanceId);
        if (!remote) {
            throw new CustomError("Sync instance not found in the sync folder", "sync-remote-missing");
        }
        return remote;
    }

    private freshState(instanceId: string, storeTarget: string, name?: string): InstanceSyncState {
        return { instanceId, lastSyncedRevision: null, lastSyncedFingerprint: null, extraExcludes: [], name, ...this.targetFields(storeTarget) };
    }

    /** storeTarget + storeKind (+ the Drive OAuth client for Drive targets). */
    private targetFields(storeTarget: string): Pick<InstanceSyncState, "storeTarget" | "storeKind" | "driveClientId"> {
        if (!storeTarget || parseTarget(storeTarget).kind === "folder") {
            return { storeTarget, storeKind: "folder", driveClientId: undefined };
        }
        return { storeTarget, storeKind: "gdrive", driveClientId: this.deps.currentDriveClientId?.() };
    }

    /** Clone a folder for `remote`, pull into it, and only then point the instance link at it. */
    private async pullIntoNewFolder(remote: SyncManifest, state: InstanceSyncState, store: SyncStore, op: Op): Promise<PullOutcome> {
        const version = await this.cloneForInstance(remote);
        const link: Linked = { instanceId: state.instanceId, state, store, root: await this.deps.versions.getVersionPath(version) };
        return this.pullInto(version, link, remote, op).catch(async e => {
            // Never leave a half-filled copy of the game behind
            await this.deps.versions.deleteVersion(version).catch((): void => undefined);
            throw e;
        });
    }

    public async listRemoteInstances(storeTarget: string): Promise<InstanceIndexEntry[]> {
        return Object.values(await this.deps.createStore(storeTarget).readIndex());
    }

    /** `keepReplays`: replay folders to sync from the first push (default none). */
    public createInstance(version: BSVersion, opts: { storeTarget: string; name: string; keepReplays?: string[] }): Observable<Progression<SyncManifest>> {
        return this.cancellable(version, async op => {
            this.assertSyncable(version);
            const keepReplays = [...new Set(opts.keepReplays ?? [])].sort();
            if (keepReplays.some(f => replayFolderOf(f) !== f)) {
                throw new CustomError("Not a replay folder", "sync-invalid-exclude", keepReplays);
            }
            const instanceId = crypto.randomUUID();
            await this.deps.versions.setVersionSyncInstanceId(version, instanceId);
            this.deps.state.save({ ...this.freshState(instanceId, opts.storeTarget, opts.name), keepReplays });
            return this.pushLinked(version, await this.linked(version), opts.name, null, op);
        });
    }

    public linkExisting(version: BSVersion, opts: { storeTarget: string; instanceId: string }): Observable<Progression<SyncStatus>> {
        return this.cancellable(version, op => this.linkExistingNow(version, opts, op));
    }

    private async linkExistingNow(version: BSVersion, opts: { storeTarget: string; instanceId: string }, op: Op): Promise<SyncStatus> {
        this.assertSyncable(version);
        const remote = await this.requireRemote(this.deps.createStore(opts.storeTarget), opts.instanceId);
        await this.deps.versions.setVersionSyncInstanceId(version, opts.instanceId);
        const state = this.freshState(opts.instanceId, opts.storeTarget, remote.name);
        this.deps.state.save(state);

        // Same content on both sides: start in sync instead of asking which side to keep
        const link = await this.linked(version);
        const files = await this.scan(link.root, state, InstanceSyncService.remoteReplays(remote));
        const local = await this.classify(version, link.root, files, link.instanceId, op);
        const adopted = InstanceSyncService.adoptReplays(state, remote);
        this.deps.state.save(adopted);
        if (buildConflictReport(null, local, remote).both.length === 0) {
            this.markSynced(adopted, remote.revision, await this.scan(link.root, adopted));
        }
        return this.getStatus(version);
    }

    public pullNewInstance(opts: { storeTarget: string; instanceId: string }): Observable<Progression<BSVersion>> {
        return this.cancellable(null, async op => {
            const store = this.deps.createStore(opts.storeTarget);
            const remote = await this.requireRemote(store, opts.instanceId);
            const state = this.freshState(opts.instanceId, opts.storeTarget, remote.name);
            const outcome = await this.pullIntoNewFolder(remote, state, store, op);
            await this.deps.versions.setVersionSyncInstanceId(outcome.version, opts.instanceId);
            if (!this.deps.state.get(opts.instanceId)) { this.deps.state.save(state); }
            return outcome.version;
        });
    }

    public async getStatus(version: BSVersion): Promise<SyncStatus> {
        return this.statusOf(await this.linked(version));
    }

    /** `carryFrom` supplies missing-upstream references when it is not `previous` (e.g. moving to a new target). */
    private async pushLinked(version: BSVersion, link: Linked, name: string | null, previous: SyncManifest | null, op: Op, carryFrom: SyncManifest | null = previous): Promise<SyncManifest> {
        if (previous) {
            // Never archive or overwrite a revision whose files have not fully arrived
            const notReady = await findNotReady(link.store, link.instanceId, previous.files, undefined, previous.revision);
            if (notReady.length) { throw new RemoteStillSyncingError(notReady); }
        }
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
            keepReplays: link.state.keepReplays ?? [],
            cache,
            carryForward: this.carryForward(link.state, carryFrom),
            signal: op.signal,
        }), op.outer).finally(() => cache.save().catch((): void => undefined));
        this.markSynced(link.state, manifest.revision, await this.scan(link.root, link.state));
        await link.store.pruneHistory(link.instanceId, KEEP_REVISIONS).catch((): void => undefined);
        return manifest;
    }

    /** References from the previous manifest to items the last pull could not download. */
    private carryForward(state: InstanceSyncState, previous: SyncManifest | null): Pick<SyncManifest, "mods" | "maps" | "models"> | undefined {
        const missing = state.missingUpstream ?? [];
        if (!previous || !missing.length) {
            return undefined;
        }
        const has = (kind: string, id: string) => missing.some(m => m.kind === kind && m.id === id);
        return {
            mods: previous.mods.filter(m => has("mod", String(m.versionId))),
            maps: previous.maps.filter(m => has("map", m.hash)),
            models: previous.models.filter(m => has("model", m.hash)),
        };
    }

    public push(version: BSVersion, force = false): Observable<Progression<SyncManifest>> {
        return this.cancellable(version, async op => {
            const { instanceId } = await this.linked(version, false);
            return this.exclusive(instanceId, async () => {
            const link = await this.linked(version);
            await this.recoverInterruptedPulls(link.instanceId);
            if (!force) {
                const status = await this.statusOf(link);
                if (status === "remote-syncing") {
                    throw new RemoteStillSyncingError([]);
                }
                if (status === "conflict" || status === "remote-changed") {
                    throw new CustomError(`Cannot push: ${status}`, "sync-conflict", { status });
                }
            }
            return this.pushLinked(version, link, null, await link.store.readManifest(link.instanceId), op);
            });
        });
    }

    public pull(version: BSVersion, opts: { force?: boolean; allowShared?: boolean } = {}): Observable<Progression<PullOutcome>> {
        const { force = false, allowShared = false } = opts;
        return this.cancellable(version, async op => {
            const { instanceId } = await this.linked(version, false);
            return this.exclusive(instanceId, async () => {
            const link = await this.linked(version);
            if (!force) {
                const status = await this.statusOf(link);
                if (status === "remote-syncing") {
                    throw new RemoteStillSyncingError([]);
                }
                if (status === "conflict") {
                    throw new CustomError("Cannot pull: conflict", "sync-conflict", { status });
                }
                if (status === "local-changed") {
                    // Pulling would discard them: the user must choose (and the losing side gets a backup)
                    throw new CustomError("Cannot pull over local changes", "sync-local-changes", { status });
                }
            }
            const remote = await this.requireRemote(link.store, link.instanceId);

            if (remote.game.version === version.BSVersion) {
                return this.pullInto(version, link, remote, op, allowShared);
            }

            // Game version changed on the other PC: new folder for the new version; link moves only on success
            const outcome = await this.pullIntoNewFolder(remote, link.state, link.store, op);
            await this.deps.versions.setVersionSyncInstanceId(version, null);
            await this.deps.versions.setVersionSyncInstanceId(outcome.version, link.instanceId);
            return outcome;
            });
        });
    }

    /** Stop syncing this version folder on this PC. The sync folder and other PCs are left untouched. */
    public async unlink(version: BSVersion): Promise<void> {
        const instanceId = (await this.deps.versions.getAllVersionMetadata(version))?.syncInstanceId;
        await this.deps.versions.setVersionSyncInstanceId(version, null);
        if (!instanceId) {
            return;
        }
        // Keep the state while another folder on this PC still uses the instance (e.g. a duplicate link being fixed)
        for (const other of await this.deps.versions.getInstalledVersions()) {
            const otherId = (await this.deps.versions.getAllVersionMetadata(other).catch((): null => null))?.syncInstanceId;
            if (otherId === instanceId) {
                return;
            }
        }
        this.deps.state.remove(instanceId);
    }

    /**
     * Upload this instance to another target (e.g. a sync folder to Google Drive) under the same id,
     * then sync with that target from now on. Other PCs re-point with "Change folder". The old target is not touched.
     */
    public moveToTarget(version: BSVersion, storeTarget: string): Observable<Progression<SyncManifest>> {
        return this.cancellable(version, async op => {
            const { instanceId } = await this.linked(version, false);
            return this.exclusive(instanceId, async () => {
            const link = await this.linked(version);
            const status = await this.statusOf(link);
            if (status === "remote-syncing") {
                throw new RemoteStillSyncingError([]);
            }
            if (status !== "in-sync" && status !== "local-changed") {
                throw new CustomError(`Cannot move while ${status}`, "sync-conflict", { status });
            }
            const target = this.deps.createStore(storeTarget);
            const existing = await target.readManifest(link.instanceId).catch(e => {
                if (e instanceof RemoteStillSyncingError) { return true; } // something is there, just unreadable
                throw e;
            });
            if (existing) {
                throw new CustomError("That location already holds this instance: use Change folder instead", "sync-target-has-instance");
            }
            const oldManifest = await link.store.readManifest(link.instanceId);
            const moved: Linked = { ...link, store: target, state: { ...link.state, ...this.targetFields(storeTarget) } };
            return this.pushLinked(version, moved, oldManifest?.name ?? null, null, op, oldManifest);
            });
        });
    }

    public async getLaunchMode(version: BSVersion): Promise<LaunchSyncMode | null> {
        const instanceId = (await this.deps.versions.getAllVersionMetadata(version))?.syncInstanceId;
        const state = instanceId ? this.deps.state.get(instanceId) : null;
        return state ? state.launchMode ?? "ask" : null;
    }

    public async setLaunchMode(version: BSVersion, mode: LaunchSyncMode): Promise<void> {
        const link = await this.linked(version, false);
        this.deps.state.save({ ...link.state, launchMode: mode });
    }

    /** Everything the version page shows about sync; never throws for an unreachable sync folder. */
    public async getSyncInfo(version: BSVersion): Promise<SyncInfo> {
        const instanceId = (await this.deps.versions.getAllVersionMetadata(version))?.syncInstanceId;
        const state = instanceId ? this.deps.state.get(instanceId) : null;
        if (!state) {
            return { linked: false };
        }
        const info: SyncInfo = {
            linked: true,
            status: null,
            name: state.name,
            storeTarget: state.storeTarget,
            launchMode: state.launchMode ?? "ask",
            lastSyncedAt: state.lastSyncedAt,
            extraExcludes: state.extraExcludes ?? [],
            keepReplays: state.keepReplays ?? [],
        };
        try {
            info.status = await this.getStatus(version);
        } catch (e) {
            info.errorCode = (e as CustomError)?.code ?? "unknown";
        }
        return info;
    }

    /**
     * Replace the user's extra excluded paths. Entries are normalised to forward slashes;
     * a trailing "/" means a folder. Paths must stay inside the instance.
     */
    public async setExtraExcludes(version: BSVersion, excludes: string[]): Promise<void> {
        const link = await this.linked(version, false);
        const cleaned = [...new Set(excludes.map(e => e.trim().replace(/\\/g, "/")).filter(Boolean))];
        const invalid = cleaned.filter(e => e.startsWith("/") || /^[a-zA-Z]:/.test(e) || e.split("/").some(seg => seg === ".." || seg === "."));
        if (invalid.length) {
            throw new CustomError("Excluded paths must be relative to the game folder", "sync-invalid-exclude", invalid);
        }
        this.deps.state.save({ ...link.state, extraExcludes: cleaned });
    }

    /** Replay folders of the version (synced or not) with their size, for the settings. */
    public async listReplayFolders(version: BSVersion): Promise<ReplayFolder[]> {
        const root = await this.deps.versions.getVersionPath(version);
        const state = await this.linked(version, false).then(l => l.state).catch((): null => null);
        return findReplayFolders(root, { extraExcludes: state?.extraExcludes ?? [] });
    }

    /**
     * Choose the replay folders this instance syncs (manifest folder paths ending with "/").
     * Applies to every PC with the next push; until then this PC shows "local-changed".
     */
    public async setKeepReplays(version: BSVersion, folders: string[]): Promise<void> {
        const link = await this.linked(version, false);
        const cleaned = [...new Set(folders.map(f => (f.endsWith("/") ? f : `${f}/`).replace(/\\/g, "/")))].sort();
        const invalid = cleaned.filter(f => replayFolderOf(f) !== f);
        if (invalid.length) {
            throw new CustomError("Not a replay folder", "sync-invalid-exclude", invalid);
        }
        this.deps.state.save({ ...link.state, keepReplays: cleaned });
    }

    /** Point this PC at another copy of the same instance (e.g. the sync client's folder moved). */
    public async setStoreTarget(version: BSVersion, storeTarget: string): Promise<void> {
        const link = await this.linked(version, false);
        await this.requireRemote(this.deps.createStore(storeTarget), link.instanceId);
        this.deps.state.save({ ...link.state, ...this.targetFields(storeTarget) });
    }

    /** Information-only list of what differs, relative to the last revision both sides agreed on. */
    public describeConflict(version: BSVersion): Observable<Progression<ConflictReport>> {
        return this.cancellable(version, op => this.describeConflictNow(version, op));
    }

    private async describeConflictNow(version: BSVersion, op: Op): Promise<ConflictReport> {
        const link = await this.linked(version);
        const remote = await this.requireRemote(link.store, link.instanceId);
        const lastSynced = link.state.lastSyncedRevision;
        let base: SyncManifest | null = null;
        if (lastSynced) {
            base = lastSynced === remote.revision ? remote : await link.store.readHistoryManifest(link.instanceId, lastSynced).catch((): null => null);
        }
        const local = await this.classify(version, link.root, await this.scan(link.root, link.state, InstanceSyncService.remoteReplays(remote)), link.instanceId, op);
        const copies = await link.store.findConflictCopies(link.instanceId).catch((): string[] => []);
        return {
            ...buildConflictReport(base, local, remote),
            remoteChangedAt: remote.createdAt,
            remoteChangedByThisPc: remote.createdBy === this.deps.state.machineId(),
            localLastSyncedAt: link.state.lastSyncedAt,
            conflictCopies: copies.map(c => path.basename(c)),
        };
    }

    // === Zip export/import: a one-time copy that never touches sync state or links === //

    private async withTempDir<T>(work: (dir: string) => Promise<T>): Promise<T> {
        const dir = await this.deps.tempDir();
        try {
            return await work(dir);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    }


    /** Unzip (optionally only some entries) and return the single, validated instance it holds. */
    private async openZip(zipPath: string, dir: string, only?: (entryName: string) => boolean): Promise<{ store: SyncStore; remote: SyncManifest }> {
        const invalid = (why: string, data?: unknown) => new CustomError(`Not a valid sync export: ${why}`, "sync-invalid-zip", data);
        await this.deps.zip.extract(zipPath, dir, only).catch(e => {
            throw (e as CustomError)?.code === "sync-invalid-zip" ? e : invalid("unreadable zip", String(e));
        });
        const store = new FolderSyncStore(dir);
        const [entry] = Object.values(await store.readIndex().catch((): InstanceIndex => ({})));
        if (!entry || !SAFE_INSTANCE_ID.test(entry.instanceId)) {
            throw invalid("missing or invalid instance");
        }
        const remote = await store.readManifest(entry.instanceId).catch((): null => null);
        if (!remote || remote.instanceId !== entry.instanceId) {
            throw invalid("missing or mismatched manifest");
        }
        try {
            validateRemoteManifest(remote);
        } catch (e) {
            throw invalid("unsafe content", (e as CustomError).data);
        }
        return { store, remote };
    }

    private async findLinkedVersions(instanceId: string): Promise<BSVersion[]> {
        const linked: BSVersion[] = [];
        for (const v of await this.deps.versions.getInstalledVersions()) {
            if ((await this.deps.versions.getAllVersionMetadata(v).catch((): null => null))?.syncInstanceId === instanceId) {
                linked.push(v);
            }
        }
        return linked;
    }

    /** Pull `remote` into `version` without recording it as a sync (the zip is not the sync folder). */
    private async pullOnce(version: BSVersion, root: string, store: SyncStore, remote: SyncManifest, op: Op, allowShared = false): Promise<PullResult> {
        const shared = await this.checkLinkedContent(root, allowShared);
        const scanState = this.deps.state.get(remote.instanceId) ?? this.freshState(remote.instanceId, "");
        const local = await this.classify(version, root, await this.scan(root, scanState, InstanceSyncService.remoteReplays(remote)), remote.instanceId, op);
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const result = await forward(runPull({
            store,
            root,
            remote,
            local,
            ports: await this.deps.createPorts(version),
            backupDir: path.join(this.backupRoot(remote.instanceId), `pull-${stamp}`),
            keepBackupDir: shared ? this.sharedBackupDir(remote.instanceId) : undefined,
            signal: op.signal,
        }), op.outer);
        if (shared) {
            await this.pruneLocalBackups(remote.instanceId);
        }
        return result;
    }

    /** `keepReplays`: replay folders for this zip only (default: the instance's sync choice, none if not linked). */
    public exportZip(version: BSVersion, outPath: string, opts: { keepReplays?: string[] } = {}): Observable<Progression<string>> {
        return this.cancellable(version, async op => {
            this.assertSyncable(version);
            const metadata = await this.deps.versions.getAllVersionMetadata(version);
            const state = metadata?.syncInstanceId ? this.deps.state.get(metadata.syncInstanceId) : null;
            const instanceId = state?.instanceId ?? crypto.randomUUID();
            const name = state?.name ?? version.name ?? version.BSVersion;
            const root = await this.deps.versions.getVersionPath(version);

            // Keep references a previous pull could not download, as a normal push does
            const previous = state ? await this.deps.createStore(state.storeTarget).readManifest(instanceId).catch((): null => null) : null;
            // Unlinked versions get a cache keyed by their folder, so a second export skips hashing too
            const cacheId = state ? instanceId : `version-${crypto.createHash("sha1").update(root).digest("hex")}`;
            const cache = await createJsonHashCache(this.deps.hashCachePath(cacheId));

            return this.withTempDir(async dir => {
                await forward(runPush({
                    store: new FolderSyncStore(dir),
                    root,
                    instance: { instanceId, name },
                    game: this.gameOf(version, metadata),
                    resolvers: this.deps.createResolvers(version, root),
                    previous: null,
                    machineId: this.deps.state.machineId(),
                    extraExcludes: state?.extraExcludes ?? [],
                    keepReplays: opts.keepReplays ?? state?.keepReplays ?? [],
                    cache,
                    carryForward: state ? this.carryForward(state, previous) : undefined,
                    signal: op.signal,
                }), op.outer).finally(() => cache.save().catch((): void => undefined));
                const report = phaseReporter(op.outer);
                try {
                    await this.deps.zip.create(dir, outPath, (done, total) => report("zip", done, total, "bytes"), op.signal);
                } catch (e) {
                    await rm(outPath, { force: true });
                    throw e;
                }
                return outPath;
            });
        });
    }

    public readZip(zipPath: string): Promise<ZipInstanceInfo> {
        return this.withTempDir(async dir => {
            // Only the small JSON files: enough to describe the zip without unpacking it all
            const { remote } = await this.openZip(zipPath, dir, name => name === "instances.json" || name.endsWith("/manifest.json"));
            const [linkedVersion] = await this.findLinkedVersions(remote.instanceId);
            const installed = await this.deps.versions.getInstalledVersions();
            return {
                instanceId: remote.instanceId,
                name: remote.name,
                gameVersion: remote.game.version,
                linkedVersion: linkedVersion ?? null,
                canUpdate: !!linkedVersion && linkedVersion.BSVersion === remote.game.version,
                gameInstalled: installed.some(v => v.BSVersion === remote.game.version),
            };
        });
    }

    /** "new": clone a version for the instance and fill it. "update": replace the linked version's content (backed up first). */
    public importZip(opts: { zipPath: string; mode: "new" | "update"; allowShared?: boolean }): Observable<Progression<ZipImportOutcome>> {
        return this.cancellable(null, async op => this.withTempDir(async dir => {
            const { store, remote } = await this.openZip(opts.zipPath, dir);
            const missing = await findNotReady(store, remote.instanceId, remote.files, undefined, remote.revision);
            if (missing.length) {
                throw new CustomError("The sync export is incomplete", "sync-invalid-zip", missing);
            }

            if (opts.mode === "new") {
                const version = await this.cloneForInstance(remote);
                try {
                    await this.deps.versions.setVersionSyncInstanceId(version, null);
                    const result = await this.pullOnce(version, await this.deps.versions.getVersionPath(version), store, remote, op);
                    return { version, missingUpstream: result.missingUpstream };
                } catch (e) {
                    await this.deps.versions.deleteVersion(version).catch((): void => undefined);
                    throw e;
                }
            }

            const linked = await this.findLinkedVersions(remote.instanceId);
            if (!linked.length) {
                throw new CustomError("No version on this PC is linked to this instance", "sync-not-linked");
            }
            if (linked.length > 1) {
                throw new CustomError("Several version folders are linked to this instance", "sync-duplicate-link");
            }
            const [version] = linked;
            if (version.BSVersion !== remote.game.version) {
                throw new CustomError(`The zip is for Beat Saber ${remote.game.version}`, "sync-zip-game-mismatch", { gameVersion: remote.game.version });
            }
            const root = await this.deps.versions.getVersionPath(version);
            await this.checkLinkedContent(root, opts.allowShared);
            await this.recoverInterruptedPulls(remote.instanceId);
            const state = this.deps.state.get(remote.instanceId) ?? this.freshState(remote.instanceId, "");
            const stamp = new Date().toISOString().replace(/[:.]/g, "-");
            const backupDir = path.join(this.backupRoot(remote.instanceId), stamp);
            for (const f of (await this.scan(root, state, InstanceSyncService.remoteReplays(remote))).filter(file => isContentPath(file.path))) {
                throwIfCancelled(op.signal);
                await copy(f.absPath, path.join(backupDir, ...f.path.split("/")));
            }
            await this.pruneLocalBackups(remote.instanceId);
            const result = await this.pullOnce(version, root, store, remote, op, opts.allowShared);
            return { version, missingUpstream: result.missingUpstream };
        }));
    }

    public resolveConflict(version: BSVersion, keep: "local" | "remote", opts: { allowShared?: boolean } = {}): Observable<Progression<unknown>> {
        return this.cancellable(version, async ({ outer: subscriber, signal }) => {
            const link = await this.linked(version);
            if (keep === "remote") {
                // Ask about shared folders before backing anything up, so declining changes nothing
                await this.checkLinkedContent(link.root, opts.allowShared);
            }
            let result: unknown;
            if (keep === "local") {
                result = await forward(this.push(version, true), subscriber);
            } else {
                const stamp = new Date().toISOString().replace(/[:.]/g, "-");
                const backupDir = path.join(this.backupRoot(link.instanceId), stamp);
                // Back up what the pull can replace: the remote's replay folders too
                const remote = await link.store.readManifest(link.instanceId).catch((): null => null);
                const replays = remote ? InstanceSyncService.remoteReplays(remote) : "all";
                for (const f of (await this.scan(link.root, link.state, replays)).filter(file => isContentPath(file.path))) {
                    throwIfCancelled(signal);
                    await copy(f.absPath, path.join(backupDir, ...f.path.split("/")));
                }
                await this.pruneLocalBackups(link.instanceId);
                result = await forward(this.pull(version, { force: true, allowShared: opts.allowShared }), subscriber);
            }
            await link.store.archiveConflictCopies(link.instanceId);
            return result;
        });
    }
}
