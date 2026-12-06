import path from "path";
import { app } from "electron";
import { lastValueFrom } from "rxjs";
import { BSVersion } from "shared/bs-version.interface";
import { BSLocalVersionService } from "../bs-local-version.service";
import { ConfigurationService } from "../configuration.service";
import { InstallationLocationService } from "../installation-location.service";
import { BsModsManagerService } from "../mods/bs-mods-manager.service";
import { LocalMapsManagerService } from "../additional-content/maps/local-maps-manager.service";
import { LocalModelsManagerService } from "../additional-content/local-models-manager.service";
import { BeatSaverService } from "../thrid-party/beat-saver/beat-saver.service";
import { ModelSaberService } from "../thrid-party/model-saber/model-saber.service";
import { createFetchableResolvers } from "./fetchable-resolvers";
import { FolderSyncStore } from "./folder-sync-store";
import { InstanceSyncDeps, InstanceSyncService } from "./instance-sync.service";
import { PullPorts } from "./pull-executor";
import { SyncStateRepository } from "./sync-state.repository";

/** Real BS Manager services behind the InstanceSyncService ports. */
function createDefaultDeps(): InstanceSyncDeps {
    const versions = BSLocalVersionService.getInstance();
    const mods = BsModsManagerService.getInstance();
    const maps = LocalMapsManagerService.getInstance();
    const models = LocalModelsManagerService.getInstance();
    const beatSaver = BeatSaverService.getInstance();
    const modelSaber = ModelSaberService.getInstance();

    const createPorts = (version: BSVersion): PullPorts => ({
        installMods: async wanted => {
            const available = await mods.getAvailableMods(version);
            const full = available.filter(m => wanted.some(w => w.versionId === m.version.id));
            if (full.length) {
                await lastValueFrom(mods.installMods(full, version));
            }
        },
        uninstallMods: async modIds => {
            const available = await mods.getAvailableMods(version);
            const full = available.filter(m => modIds.includes(m.mod.id));
            if (full.length) {
                await lastValueFrom(mods.uninstallMods(full, version));
            }
        },
        // BSIPA runs IPA when installed and re-patches on game launch
        runIpa: async () => {},
        downloadMap: async map => {
            const [detail] = await beatSaver.getMapDetailsFromHashs([map.hash]);
            if (!detail) { return false; }
            await maps.downloadMap(detail, version);
            return true;
        },
        downloadModel: async model => {
            const msModel = await modelSaber.getModelByHash(model.hash);
            if (!msModel) { return false; }
            await lastValueFrom(models.downloadModel(msModel, version));
            return true;
        },
    });

    return {
        versions,
        state: new SyncStateRepository(ConfigurationService.getInstance()),
        createStore: storeTarget => new FolderSyncStore(storeTarget),
        createResolvers: (version, root) => createFetchableResolvers(root, {
            mods: {
                getInstalledMods: () => mods.getInstalledMods(version),
                getAvailableMods: () => mods.getAvailableMods(version),
            },
            maps: {
                hashForFolder: async folder => (await maps.loadMapInfoFromPath(folder))?.hash,
                findOnBeatSaver: async hashes => {
                    const details = await beatSaver.getMapDetailsFromHashs(hashes);
                    return new Set(details.flatMap(d => d?.versions?.map(v => v.hash.toLowerCase()) ?? []));
                },
            },
            models: {
                existsOnModelSaber: async md5 => !!(await modelSaber.getModelByHash(md5)),
            },
        }),
        createPorts,
        versionsDirectory: () => InstallationLocationService.getInstance().versionsDirectory(),
        hashCachePath: instanceId => path.join(app.getPath("userData"), "instance-sync", `hash-cache-${instanceId}.json`),
    };
}

let instance: InstanceSyncService;

export function getInstanceSyncService(): InstanceSyncService {
    if (!instance) {
        instance = new InstanceSyncService(createDefaultDeps());
    }
    return instance;
}
