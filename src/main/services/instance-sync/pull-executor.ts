import path from "path";
import { copy, pathExists, remove } from "fs-extra";
import { Observable } from "rxjs";
import { Progression } from "main/helpers/fs.helpers";
import { CustomError } from "shared/models/exceptions/custom-error.class";
import { diffForPull } from "./sync-diff";
import { ManifestContent, ManifestMap, ManifestMod, ManifestModel, SyncManifest } from "./sync-manifest.model";
import { SyncStore } from "./sync-store.interface";

const CUSTOM_LEVELS = "Beat Saber_Data/CustomLevels";

/** Side effects pull needs from the rest of BS Manager (wired in InstanceSyncService). */
export interface PullPorts {
    installMods(mods: ManifestMod[]): Promise<void>;
    uninstallMods(modIds: number[]): Promise<void>;
    runIpa(): Promise<void>;
    /** Resolves false when upstream no longer has the map. */
    downloadMap(map: ManifestMap): Promise<boolean>;
    /** Resolves false when upstream no longer has the model. */
    downloadModel(model: ManifestModel): Promise<boolean>;
}

export interface PullResult {
    manifest: SyncManifest;
    missingUpstream: { kind: "map" | "model"; id: string }[];
}

export class RemoteStillSyncingError extends CustomError {
    constructor(missing: string[]) {
        super(`Remote instance is still syncing (${missing.length} file(s) not ready)`, "sync-remote-still-syncing", missing);
    }
}

export interface PullArgs {
    store: SyncStore;
    root: string;
    remote: SyncManifest;
    local: ManifestContent;
    ports: PullPorts;
    backupDir: string;
}

/**
 * Remembers the pre-pull state of every path the pull touches, so a failure can put it back.
 * Paths are manifest paths (files or folders) relative to the instance root.
 */
export class PullBackup {
    /** Paths that existed before the pull; their copy lives under backupDir. */
    public readonly backedUp: string[] = [];
    /** Paths that did not exist before the pull; rollback deletes them. */
    public readonly created: string[] = [];

    constructor(private readonly root: string, private readonly backupDir: string) {}

    private abs(base: string, manifestPath: string): string {
        return path.join(base, ...manifestPath.split("/"));
    }

    /** Call before touching `manifestPath`. Tracks each path once. */
    public async track(manifestPath: string): Promise<void> {
        if (this.backedUp.includes(manifestPath) || this.created.includes(manifestPath)) {
            return;
        }
        if (await pathExists(this.abs(this.root, manifestPath))) {
            await copy(this.abs(this.root, manifestPath), this.abs(this.backupDir, manifestPath), { dereference: true });
            this.backedUp.push(manifestPath);
        } else {
            this.created.push(manifestPath);
        }
    }

    /** Put every tracked path back the way it was before the pull. */
    public async restore(): Promise<void> {
        for(const file of this.backedUp){
            await copy(this.abs(this.backupDir, file), this.abs(this.root, file));
        }

        for(const file of this.created){
            await remove(this.abs(this.root, file));
        }
    }

    public discard(): Promise<void> {
        return remove(this.backupDir);
    }
}

export function runPull(args: PullArgs): Observable<Progression<PullResult>> {
    return new Observable<Progression<PullResult>>(subscriber => {
        (async () => {
            const { store, root, remote, ports } = args;
            const plan = diffForPull(args.local, remote);
            const id = remote.instanceId;
            const abs = (manifestPath: string) => path.join(root, ...manifestPath.split("/"));

            // 1. Never touch anything unless every uploaded file is fully there (synced-folder clients lag).
            const notReady: string[] = [];
            for (const p of plan.writeFiles) {
                if (!(await store.hasFile(id, p, remote.files[p]))) {
                    notReady.push(p);
                }
            }
            if (notReady.length) {
                throw new RemoteStillSyncingError(notReady);
            }

            const steps = plan.deleteFiles.length + plan.deleteModelFiles.length + plan.deleteMapFolders.length
                + plan.writeFiles.length + 3 + plan.downloadMaps.length + plan.downloadModels.length;
            let current = 0;
            const tick = () => subscriber.next({ current: ++current, total: steps });

            const backup = new PullBackup(root, args.backupDir);
            const missingUpstream: PullResult["missingUpstream"] = [];

            try {
                // 2. Local file changes (cheap, fully reversible)
                for (const p of [...plan.deleteFiles, ...plan.deleteModelFiles, ...plan.deleteMapFolders.map(f => `${CUSTOM_LEVELS}/${f}`)]) {
                    await backup.track(p);
                    await remove(abs(p));
                    tick();
                }
                for (const p of plan.writeFiles) {
                    await backup.track(p);
                    await store.readFileTo(id, p, abs(p));
                    tick();
                }

                // 3. Mods, then IPA patching
                if (plan.uninstallModIds.length) { await ports.uninstallMods(plan.uninstallModIds); }
                tick();
                if (plan.installMods.length) { await ports.installMods(plan.installMods); }
                tick();
                if (plan.uninstallModIds.length || plan.installMods.length) { await ports.runIpa(); }
                tick();

                // 4. Re-downloadable content
                for (const map of plan.downloadMaps) {
                    await backup.track(`${CUSTOM_LEVELS}/${map.folder}`);
                    if (!(await ports.downloadMap(map))) { missingUpstream.push({ kind: "map", id: map.hash }); }
                    tick();
                }
                for (const model of plan.downloadModels) {
                    await backup.track(model.file);
                    if (!(await ports.downloadModel(model))) { missingUpstream.push({ kind: "model", id: model.hash }); }
                    tick();
                }
            } catch (e) {
                await backup.restore();
                await backup.discard();
                throw e;
            }

            await backup.discard();
            subscriber.next({ current: steps, total: steps, data: { manifest: remote, missingUpstream } });
            subscriber.complete();
        })().catch(e => subscriber.error(e));
    });
}
