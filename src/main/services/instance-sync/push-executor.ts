import crypto from "crypto";
import { Observable, Subscriber } from "rxjs";
import { Progression } from "main/helpers/fs.helpers";
import { classifyInstance, FetchableResolvers } from "./content-classifier";
import { HashCache, scanInstance } from "./instance-scanner";
import { ManifestGame, SYNC_MANIFEST_SCHEMA_VERSION, SyncManifest, SyncPhaseProgress, SyncProgressReporter } from "./sync-manifest.model";
import { throwIfCancelled } from "./sync-errors";
import { forEachLimit, TRANSFER_CONCURRENCY } from "./concurrency";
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
    /** Replay folders to include (default none); recorded in the manifest. */
    keepReplays?: string[];
    cache?: HashCache;
    /** References to keep even though they are not on disk (items upstream no longer serves). */
    carryForward?: Pick<SyncManifest, "mods" | "maps" | "models">;
    /** Cancels before the manifest is written (the synced copy then stays at its previous revision). */
    signal?: AbortSignal;
}

/** Emit each phase's progress on `subscriber` (the bar follows the current phase). */
export function phaseReporter(subscriber: Subscriber<Progression<unknown>>): SyncProgressReporter {
    return (phase, done, total, unit) => {
        subscriber.next({ current: done, total: Math.max(total, 1), extra: { phase, done, total, unit } satisfies SyncPhaseProgress });
    };
}

/**
 * Push order (commit point = manifest write):
 * archive displaced remote files -> upload new/changed files -> manifest -> index -> README.
 */
export function runPush(args: PushArgs): Observable<Progression<SyncManifest>> {
    return new Observable<Progression<SyncManifest>>(subscriber => {
        (async () => {
            const { store, instance, previous, signal } = args;
            const report = phaseReporter(subscriber);

            const scanned = await scanInstance(args.root, { extraExcludes: args.extraExcludes, keepReplays: args.keepReplays ?? [] });
            const content = await classifyInstance(scanned, args.resolvers, { cache: args.cache, report, signal });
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
                keepReplays: [...(args.keepReplays ?? [])].sort(),
            };

            throwIfCancelled(signal);
            if (previous) {
                const displaced = Object.entries(previous.files)
                    .filter(([p, entry]) => manifest.files[p]?.sha256 !== entry.sha256)
                    .map(([p]) => p);
                await store.archiveToHistory(instance.instanceId, previous.revision, displaced, previous);
            }

            const toUpload: string[] = [];
            const entries = Object.entries(manifest.files);
            for (const [index, [p, entry]] of entries.entries()) {
                throwIfCancelled(signal);
                if (index % 25 === 0) { report("remote", index, entries.length, "items"); }
                if (!(await store.hasFile(instance.instanceId, p, entry))) {
                    toUpload.push(p);
                }
            }
            report("remote", entries.length, entries.length, "items");

            const bytesTotal = toUpload.reduce((sum, p) => sum + manifest.files[p].size, 0);
            let bytesDone = 0;
            report("upload", 0, bytesTotal, "bytes");
            await forEachLimit(toUpload, TRANSFER_CONCURRENCY, async p => {
                throwIfCancelled(signal);
                await store.writeFile(instance.instanceId, p, absByPath.get(p));
                bytesDone += manifest.files[p].size;
                report("upload", bytesDone, bytesTotal, "bytes");
            });
            throwIfCancelled(signal);

            await store.writeManifest(manifest);
            await store.writeIndexEntry({
                instanceId: instance.instanceId,
                name: instance.name,
                gameVersion: args.game.version,
                revision: manifest.revision,
                updatedAt: manifest.createdAt,
            });
            await store.ensureReadme(instance.instanceId);

            subscriber.next({ current: 1, total: 1, data: manifest, extra: { phase: "upload", done: bytesDone, total: bytesTotal, unit: "bytes" } satisfies SyncPhaseProgress });
            subscriber.complete();
        })().catch(e => subscriber.error(e));
    });
}
