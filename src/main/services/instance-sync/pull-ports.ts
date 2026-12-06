import path from "path";
import { lastValueFrom, Observable } from "rxjs";
import { BSVersion } from "shared/bs-version.interface";
import { CustomError } from "shared/models/exceptions/custom-error.class";
import { BsvMapDetail } from "shared/models/maps";
import { MSModel } from "shared/models/models/model-saber.model";
import { BbmFullMod, BbmModVersion } from "shared/models/mods/mod.interface";
import { PullPorts } from "./pull-executor";
import { ManifestMod } from "./sync-manifest.model";
import { toManifestPath } from "./sync-scope";

/** The slices of BS Manager services the pull ports use (real singletons are wired in instance-sync.wiring.ts). */
export interface PullPortServices {
    root: string;
    probes: {
        beatMods(): Promise<boolean>;
        /** Rejects when BeatSaver's API cannot be reached. */
        beatSaver(): Promise<void>;
        /** Rejects when ModelSaber's API cannot be reached. */
        modelSaber(): Promise<void>;
    };
    mods: {
        getAvailableMods(version: BSVersion): Promise<BbmFullMod[]>;
        getInstalledMods(version: BSVersion): Promise<BbmModVersion[]>;
        installMods(mods: BbmFullMod[], version: BSVersion): Promise<unknown> | Observable<unknown>;
        uninstallMods(mods: BbmFullMod[], version: BSVersion): Promise<unknown> | Observable<unknown>;
    };
    beatSaver: { getMapDetailsFromHashs(hashes: string[]): Promise<BsvMapDetail[]> };
    maps: { downloadMap(map: BsvMapDetail, version?: BSVersion): Promise<{ path?: string } | null> };
    modelSaber: { getModelByHash(hash: string): Promise<MSModel | null> };
    models: { downloadModel(model: MSModel, version: BSVersion): Promise<unknown> | Observable<unknown> };
}

function settle(result: Promise<unknown> | Observable<unknown>): Promise<unknown> {
    return result instanceof Observable ? lastValueFrom(result, { defaultValue: undefined }) : result;
}

function unreachable(service: string, cause?: unknown): CustomError {
    return new CustomError(`${service} cannot be reached`, "sync-upstream-unreachable", { service, cause: String(cause ?? "") });
}

export function createPullPorts(version: BSVersion, svc: PullPortServices): PullPorts {
    return {
        ensureReachable: async needs => {
            if (needs.mods && !(await svc.probes.beatMods().catch(() => false))) {
                throw unreachable("BeatMods");
            }
            if (needs.maps) {
                await svc.probes.beatSaver().catch(e => { throw unreachable("BeatSaver", e); });
            }
            if (needs.models) {
                await svc.probes.modelSaber().catch(e => { throw unreachable("ModelSaber", e); });
            }
        },

        installMods: async wanted => {
            const available = await svc.mods.getAvailableMods(version);
            const full = available.filter(m => wanted.some(w => w.versionId === m.version.id));
            if (full.length) {
                await settle(svc.mods.installMods(full, version));
            }
            const installedIds = new Set((await svc.mods.getInstalledMods(version)).map(m => m.id));
            return wanted.filter((w: ManifestMod) => !installedIds.has(w.versionId));
        },

        uninstallMods: async modIds => {
            const available = await svc.mods.getAvailableMods(version);
            const full = available.filter(m => modIds.includes(m.mod.id));
            if (full.length) {
                await settle(svc.mods.uninstallMods(full, version));
            }
        },

        // BSIPA runs IPA when installed and re-patches on game launch
        runIpa: async () => {},

        downloadMap: async map => {
            const [detail] = await svc.beatSaver.getMapDetailsFromHashs([map.hash]);
            const exact = detail?.versions?.filter(v => v.hash?.toLowerCase() === map.hash.toLowerCase()) ?? [];
            if (!exact.length) {
                return null; // that exact version is no longer published
            }
            const local = await svc.maps.downloadMap({ ...detail, versions: exact }, version);
            return local?.path ? toManifestPath(path.relative(svc.root, local.path)) : `Beat Saber_Data/CustomLevels/${map.folder}`;
        },

        downloadModel: async model => {
            const msModel = await svc.modelSaber.getModelByHash(model.hash);
            if (!msModel) {
                return false;
            }
            await settle(svc.models.downloadModel(msModel, version));
            return true;
        },
    };
}
