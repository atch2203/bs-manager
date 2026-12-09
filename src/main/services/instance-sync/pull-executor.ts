import path from "path";
import log from "electron-log";
import { readdir, stat, utimes } from "fs/promises";
import { copy, move, outputJson, pathExists, readJson, remove } from "fs-extra";
import { Observable } from "rxjs";
import { Progression } from "main/helpers/fs.helpers";
import { validateRemoteManifest } from "./manifest-validation";
import { diffForPull } from "./sync-diff";
import { RemoteStillSyncingError, throwIfCancelled } from "./sync-errors";
import { forEachLimit, TRANSFER_CONCURRENCY } from "./concurrency";
import { ManifestContent, ManifestFileEntry, ManifestMap, ManifestMod, ManifestModel, SyncManifest, SyncPhaseProgress } from "./sync-manifest.model";
import { SyncStore } from "./sync-store.interface";

const CUSTOM_LEVELS = "Beat Saber_Data/CustomLevels";
const JOURNAL_FILE = ".journal.json";

/** Side effects pull needs from the rest of BS Manager (wired in InstanceSyncService). */
export interface PullPorts {
    /** Throws if a needed upstream service (BeatMods, BeatSaver, ModelSaber) cannot be reached. */
    ensureReachable(needs: { mods: boolean; maps: boolean; models: boolean }): Promise<void>;
    /** Resolves with the mods that could not be installed. */
    installMods(mods: ManifestMod[]): Promise<ManifestMod[]>;
    uninstallMods(modIds: number[]): Promise<void>;
    runIpa(): Promise<void>;
    /** Resolves with the manifest path of the folder written, or null when upstream no longer has the map. */
    downloadMap(map: ManifestMap): Promise<string | null>;
    /** Resolves false when upstream no longer has the model. */
    downloadModel(model: ManifestModel): Promise<boolean>;
}

export interface PullResult {
    manifest: SyncManifest;
    missingUpstream: { kind: "map" | "model" | "mod"; id: string; label: string }[];
}

export { RemoteStillSyncingError } from "./sync-errors";

export interface PullArgs {
    store: SyncStore;
    root: string;
    remote: SyncManifest;
    local: ManifestContent;
    ports: PullPorts;
    /** Unique per pull; holds the rollback copy and journal. */
    backupDir: string;
    /** When set, the copy of everything the pull replaced is kept here after success instead of being deleted. */
    keepBackupDir?: string;
    /** Cancelling rolls back like any other failure. */
    signal?: AbortSignal;
    platform?: NodeJS.Platform;
}

/** Paths whose remote copy is missing or does not match the manifest yet. */
export async function findNotReady(store: SyncStore, instanceId: string, files: Record<string, ManifestFileEntry>, paths?: string[], revision?: string): Promise<string[]> {
    const notReady: string[] = [];
    for (const p of paths ?? Object.keys(files)) {
        if (!(await store.hasFile(instanceId, p, files[p], revision))) {
            notReady.push(p);
        }
    }
    return notReady;
}

interface Journal {
    root: string;
    backedUp: string[];
    created: string[];
}

/**
 * Remembers the pre-pull state of every path the pull touches, so a failure can put it back.
 * Paths are manifest paths (files or folders) relative to the instance root.
 * A journal is kept in backupDir so a crashed pull can be undone on the next run.
 */
export class PullBackup {
    /** Paths that existed before the pull; their copy lives under backupDir. */
    public readonly backedUp: string[] = [];
    /** Paths that did not exist before the pull; rollback deletes them. */
    public readonly created: string[] = [];

    constructor(private readonly root: string, private readonly backupDir: string) {}

    public static async fromJournal(backupDir: string): Promise<PullBackup | null> {
        const journal: Journal | null = await readJson(path.join(backupDir, JOURNAL_FILE)).catch((): null => null);
        if (!journal) {
            return null;
        }
        const backup = new PullBackup(journal.root, backupDir);
        backup.backedUp.push(...journal.backedUp);
        backup.created.push(...journal.created);
        return backup;
    }

    private abs(base: string, manifestPath: string): string {
        return path.join(base, ...manifestPath.split("/"));
    }

    private isTracked(manifestPath: string): boolean {
        return this.backedUp.includes(manifestPath) || this.created.includes(manifestPath);
    }

    private saveJournal(): Promise<void> {
        const journal: Journal = { root: this.root, backedUp: this.backedUp, created: this.created };
        return outputJson(path.join(this.backupDir, JOURNAL_FILE), journal);
    }

    /** Call before touching `manifestPath`. Tracks each path once. */
    public async track(manifestPath: string): Promise<void> {
        if (this.isTracked(manifestPath)) {
            return;
        }
        if (await pathExists(this.abs(this.root, manifestPath))) {
            await copyKeepingTime(this.abs(this.root, manifestPath), this.abs(this.backupDir, manifestPath), { dereference: true });
            this.backedUp.push(manifestPath);
        } else {
            this.created.push(manifestPath);
        }
        await this.saveJournal();
    }

    /** Record a path something else created (e.g. a map download picking its own folder name). */
    public async markCreated(manifestPath: string): Promise<void> {
        if (this.isTracked(manifestPath)) {
            return;
        }
        this.created.push(manifestPath);
        await this.saveJournal();
    }

    /** Put every tracked path back the way it was before the pull. */
    public async restore(): Promise<void> {
        for (const file of this.backedUp) {
            await copyKeepingTime(this.abs(this.backupDir, file), this.abs(this.root, file));
        }

        for (const file of this.created) {
            await remove(this.abs(this.root, file));
        }
    }

    public discard(): Promise<void> {
        return remove(this.backupDir);
    }

    /** Keep the copies as a permanent backup (no journal, so it is never "recovered"). */
    public async keep(destDir: string): Promise<void> {
        // Move first: if this fails the journal still lets recovery deal with the folder
        await move(this.backupDir, destDir);
        await remove(path.join(destDir, JOURNAL_FILE));
    }
}

/**
 * Copy a file keeping its modification time exactly: sync status compares size + mtime, so a restored file
 * must look unchanged. (fs-extra's preserveTimestamps goes through a millisecond Date and can land 1 ms early.)
 */
async function copyKeepingTime(src: string, dest: string, opts: { dereference?: boolean } = {}): Promise<void> {
    await copy(src, dest, opts);
    // Whole folders are tracked too (map folders): fix every file inside, not just the top path
    const fixTimes = async (from: string, to: string): Promise<void> => {
        const st = await stat(from);
        if (st.isDirectory()) {
            for (const entry of await readdir(from)) {
                await fixTimes(path.join(from, entry), path.join(to, entry));
            }
        }
        await utimes(to, st.atimeMs / 1000, st.mtimeMs / 1000);
    };
    await fixTimes(src, dest);
}

/** In a kept pull backup: the mods, maps, models and files this PC had before the pull. */
export const LOCAL_CONTENT_FILE = "local-content.json";

/** Undo a pull that crashed before it could roll back or finish. No-op if backupDir holds no journal. */
export async function recoverInterruptedPull(backupDir: string): Promise<boolean> {
    const backup = await PullBackup.fromJournal(backupDir);
    if (!backup) {
        return false;
    }
    await backup.restore();
    await backup.discard();
    return true;
}

export function runPull(args: PullArgs): Observable<Progression<PullResult>> {
    return new Observable<Progression<PullResult>>(subscriber => {
        (async () => {
            const { store, root, remote, ports } = args;
            const id = remote.instanceId;
            const abs = (manifestPath: string) => path.join(root, ...manifestPath.split("/"));

            // 1. Checks that must pass before anything is touched
            validateRemoteManifest(remote, args.platform);
            const plan = diffForPull(args.local, remote);

            const notReady = await findNotReady(store, id, remote.files, plan.writeFiles, remote.revision);
            if (notReady.length) {
                throw new RemoteStillSyncingError(notReady);
            }

            const needs = { mods: plan.installMods.length > 0, maps: plan.downloadMaps.length > 0, models: plan.downloadModels.length > 0 };
            if (needs.mods || needs.maps || needs.models) {
                await ports.ensureReachable(needs);
            }

            const bytesTotal = plan.writeFiles.reduce((sum, p) => sum + remote.files[p].size, 0);
            let bytesDone = 0;
            /** Each phase has its own progress (mods installed, bytes downloaded, maps, models); also the cancel point. */
            const report = (phase: SyncPhaseProgress["phase"], done: number, total: number, unit: SyncPhaseProgress["unit"] = "items") => {
                throwIfCancelled(args.signal);
                subscriber.next({ current: done, total: Math.max(total, 1), extra: { phase, done, total, unit } satisfies SyncPhaseProgress });
            };
            const tick = () => report("download", bytesDone, bytesTotal, "bytes");

            const backup = new PullBackup(root, args.backupDir);
            const missingUpstream: PullResult["missingUpstream"] = [];

            // Mod changes are not covered by the file rollback: cancelling is only checked before and after them
            throwIfCancelled(args.signal);
            try {
                // 2. Mods first: uninstalling can delete files the remote ships as uploaded files, so files come after
                const modChanges = plan.uninstallModIds.length + plan.installMods.length;
                if (modChanges) {
                    subscriber.next({ current: 0, total: modChanges, extra: { phase: "mod-installs", done: 0, total: modChanges, unit: "items" } satisfies SyncPhaseProgress });
                }
                if (plan.uninstallModIds.length) { await ports.uninstallMods(plan.uninstallModIds); }
                if (plan.installMods.length) {
                    const failed = await ports.installMods(plan.installMods);
                    failed.forEach(m => missingUpstream.push({ kind: "mod", id: String(m.versionId), label: m.name ? `${m.name} ${m.version}` : String(m.versionId) }));
                }
                if (modChanges) { await ports.runIpa(); }
                report("mod-installs", modChanges, modChanges);

                // 3. Local file changes (fully reversible)
                for (const p of [...plan.deleteFiles, ...plan.deleteModelFiles, ...plan.deleteMapFolders.map(f => `${CUSTOM_LEVELS}/${f}`)]) {
                    await backup.track(p);
                    await remove(abs(p));
                    tick();
                }
                // Journal every path first (the journal is one file: not written in parallel), then download in parallel
                for (const p of plan.writeFiles) {
                    await backup.track(p);
                }
                await forEachLimit(plan.writeFiles, TRANSFER_CONCURRENCY, async p => {
                    throwIfCancelled(args.signal);
                    await store.readFileTo(id, p, abs(p), { expected: remote.files[p], revision: remote.revision });
                    bytesDone += remote.files[p].size;
                    tick();
                });

                // 4. Re-downloadable content
                let mapsDone = 0;
                if (plan.downloadMaps.length) { report("map-downloads", 0, plan.downloadMaps.length); }
                for (const map of plan.downloadMaps) {
                    await backup.track(`${CUSTOM_LEVELS}/${map.folder}`);
                    const written = await ports.downloadMap(map);
                    if (written) {
                        await backup.markCreated(written);
                    } else {
                        missingUpstream.push({ kind: "map", id: map.hash, label: map.folder });
                    }
                    report("map-downloads", ++mapsDone, plan.downloadMaps.length);
                }
                let modelsDone = 0;
                if (plan.downloadModels.length) { report("model-downloads", 0, plan.downloadModels.length); }
                for (const model of plan.downloadModels) {
                    await backup.track(model.file);
                    if (!(await ports.downloadModel(model))) { missingUpstream.push({ kind: "model", id: model.hash, label: model.file }); }
                    report("model-downloads", ++modelsDone, plan.downloadModels.length);
                }
            } catch (e) {
                await backup.restore();
                await backup.discard();
                throw e;
            }

            if (args.keepBackupDir && backup.backedUp.length) {
                // The pull already succeeded: a failure to keep the copy must not fail it
                await backup.keep(args.keepBackupDir).catch(e => log.warn("Could not keep the pull's backup", e));
            } else {
                await backup.discard();
            }
            if (args.keepBackupDir) {
                // Mods are not file-tracked: record what this side had, so it can be put back by hand
                await outputJson(path.join(args.keepBackupDir, LOCAL_CONTENT_FILE), args.local, { spaces: 2 })
                    .catch(e => log.warn("Could not record the replaced content", e));
            }
            subscriber.next({ current: 1, total: 1, data: { manifest: remote, missingUpstream }, extra: { phase: "download", done: bytesDone, total: bytesTotal, unit: "bytes" } satisfies SyncPhaseProgress });
            subscriber.complete();
        })().catch(e => subscriber.error(e));
    });
}
