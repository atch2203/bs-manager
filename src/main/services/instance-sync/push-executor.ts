import crypto from "crypto";
import { Observable } from "rxjs";
import { Progression } from "main/helpers/fs.helpers";
import { classifyInstance, FetchableResolvers } from "./content-classifier";
import { HashCache, scanInstance } from "./instance-scanner";
import { ManifestGame, SYNC_MANIFEST_SCHEMA_VERSION, SyncManifest } from "./sync-manifest.model";
import { SyncStore } from "./sync-store.interface";

export interface PushArgs {
    store: SyncStore;
    root: string;
    instance: { instanceId: string; name: string };
    game: ManifestGame;
    resolvers: FetchableResolvers;
    /** Remote manifest this push replaces (null for the first push). */
    previous: SyncManifest | null;
    machineId: string;
    extraExcludes: string[];
    cache?: HashCache;
    /** References to keep even though they are not on disk (items upstream no longer serves). */
    carryForward?: Pick<SyncManifest, "mods" | "maps" | "models">;
}

/**
 * Push order (commit point = manifest write):
 * archive displaced remote files -> upload new/changed files -> manifest -> index -> README.
 */
export function runPush(args: PushArgs): Observable<Progression<SyncManifest>> {
    return new Observable<Progression<SyncManifest>>(subscriber => {
        (async () => {
            const { store, instance, previous } = args;

            const scanned = await scanInstance(args.root, { extraExcludes: args.extraExcludes, cache: args.cache });
            const content = await classifyInstance(scanned, args.resolvers);
            if (args.carryForward) {
                const carry = args.carryForward;
                content.mods.push(...carry.mods.filter(m => !content.mods.some(c => c.modId === m.modId)));
                content.maps.push(...carry.maps.filter(m => !content.maps.some(c => c.hash === m.hash)));
                content.models.push(...carry.models.filter(m => !content.models.some(c => c.file === m.file)));
            }
            const absByPath = new Map(scanned.map(f => [f.path, f.absPath]));

            const manifest: SyncManifest = {
                schemaVersion: SYNC_MANIFEST_SCHEMA_VERSION,
                instanceId: instance.instanceId,
                name: instance.name,
                revision: crypto.randomUUID(),
                parentRevision: previous?.revision ?? null,
                createdAt: new Date().toISOString(),
                createdBy: args.machineId,
                game: args.game,
                ...content,
            };

            if (previous) {
                const displaced = Object.entries(previous.files)
                    .filter(([p, entry]) => manifest.files[p]?.sha256 !== entry.sha256)
                    .map(([p]) => p);
                await store.archiveToHistory(instance.instanceId, previous.revision, displaced, previous);
            }

            const toUpload: string[] = [];
            for (const [p, entry] of Object.entries(manifest.files)) {
                if (!(await store.hasFile(instance.instanceId, p, entry))) {
                    toUpload.push(p);
                }
            }

            // Progress in bytes (+1 for the final manifest write), with the byte counts for the UI label
            const bytesTotal = toUpload.reduce((sum, p) => sum + manifest.files[p].size, 0);
            const total = bytesTotal + 1;
            let bytesDone = 0;
            subscriber.next({ current: 0, total, extra: { bytesDone, bytesTotal } });
            for (const p of toUpload) {
                await store.writeFile(instance.instanceId, p, absByPath.get(p));
                bytesDone += manifest.files[p].size;
                subscriber.next({ current: bytesDone, total, extra: { bytesDone, bytesTotal } });
            }

            await store.writeManifest(manifest);
            await store.writeIndexEntry({
                instanceId: instance.instanceId,
                name: instance.name,
                gameVersion: args.game.version,
                revision: manifest.revision,
                updatedAt: manifest.createdAt,
            });
            await store.ensureReadme(instance.instanceId);

            subscriber.next({ current: total, total, data: manifest, extra: { bytesDone, bytesTotal } });
            subscriber.complete();
        })().catch(e => subscriber.error(e));
    });
}
