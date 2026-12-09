import path from "path";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { mkdtemp } from "fs/promises";
import os from "os";
import { createSyncZip, extractSyncZip } from "./sync-zip";
import { LookupCache } from "./lookup-cache";
import { app, shell } from "electron";
import { OAuth2Client } from "google-auth-library";
import { BSVersion } from "shared/bs-version.interface";
import { BSLocalVersionService } from "../bs-local-version.service";
import { ConfigurationService } from "../configuration.service";
import { InstallationLocationService } from "../installation-location.service";
import { BsModsManagerService } from "../mods/bs-mods-manager.service";
import { LocalMapsManagerService } from "../additional-content/maps/local-maps-manager.service";
import { LocalModelsManagerService } from "../additional-content/local-models-manager.service";
import { BeatSaverService } from "../thrid-party/beat-saver/beat-saver.service";
import { ModelSaberService } from "../thrid-party/model-saber/model-saber.service";
import { ModelSaberApiService } from "../thrid-party/model-saber/model-saber-api.service";
import { MSGetQueryFilterType, MSModelPlatform } from "shared/models/models/model-saber.model";
import { createFetchableResolvers } from "./fetchable-resolvers";
import { lookupBeatSaverHashes } from "./beatsaver-lookup";
import { BeatSaverApiService } from "../thrid-party/beat-saver/beat-saver-api.service";
import { FolderSyncStore } from "./folder-sync-store";
import { GoogleDriveApi } from "./drive-api.google";
import { LazyDriveApi, mapDriveError } from "./drive-api.lazy";
import { createDriveTokenStore } from "./drive-token-store";
import { GoogleDriveAuthService } from "./google-drive-auth.service";
import { GoogleDriveSyncStore } from "./google-drive-sync-store";
import { startOAuthLoopback } from "./oauth-loopback";
import { driveTarget, parseTarget } from "./sync-target";
import { HashCache } from "./instance-scanner";
import { InstanceSyncDeps, InstanceSyncService } from "./instance-sync.service";
import { PullPorts } from "./pull-executor";
import { createPullPorts } from "./pull-ports";
import { RequestService } from "../request.service";
import { BeatModsApiService } from "../mods/beat-mods-api.service";
import { SyncStateRepository } from "./sync-state.repository";

const BEATSAVER_PROBE_URL = "https://api.beatsaver.com/maps/latest?pageSize=1";
const MODELSABER_PROBE_URL = "https://modelsaber.com/api/v2/get.php?start=0&end=1";

/**
 * Hashes of files in sync folders, keyed by path + size + mtime, so launch-time status checks
 * do not re-hash an unchanged remote. Loaded once, written back shortly after changes.
 */
function createRemoteHashCache(filePath: string): HashCache {
    let entries: Record<string, string> = {};
    try {
        entries = JSON.parse(readFileSync(filePath, "utf-8"));
    } catch {
        entries = {};
    }
    let saveTimer: NodeJS.Timeout | null = null;
    const key = (p: string, size: number, mtimeMs: number) => `${p}|${size}|${mtimeMs}`;
    return {
        get: (p, size, mtimeMs) => entries[key(p, size, mtimeMs)],
        set: (p, size, mtimeMs, sha256) => {
            entries[key(p, size, mtimeMs)] = sha256;
            if (saveTimer) { return; }
            saveTimer = setTimeout(() => {
                saveTimer = null;
                mkdirSync(path.dirname(filePath), { recursive: true });
                writeFileSync(filePath, JSON.stringify(entries));
            }, 1000);
        },
    };
}

/** Built-in OAuth client injected at build time (electron.vite.config.mts); empty when none. */
export function parseBuiltInClient(raw: string | undefined): { clientId: string; clientSecret: string } | null {
    try {
        const c = raw ? JSON.parse(raw) : null;
        return c?.clientId && c?.clientSecret ? c : null;
    } catch {
        return null;
    }
}

let driveAuth: GoogleDriveAuthService;

export function getGoogleDriveAuth(): GoogleDriveAuthService {
    driveAuth ??= new GoogleDriveAuthService({
        config: ConfigurationService.getInstance(),
        secureStore: createDriveTokenStore(path.join(app.getPath("userData"), "instance-sync", "google-drive-auth.bin")),
        openExternal: url => shell.openExternal(url),
        createOAuthClient: (clientId, clientSecret, redirectUri) => new OAuth2Client({ clientId, clientSecret, redirectUri }),
        startLoopback: startOAuthLoopback,
        fetchAccount: client => new GoogleDriveApi(client as OAuth2Client).about(),
        builtInClient: parseBuiltInClient(process.env.BSM_DRIVE_CLIENT),
    });
    return driveAuth;
}

/** The signed-in account's "BS Manager Sync" folder as a sync target (created on first use). */
export async function getDriveRootTarget(): Promise<string> {
    const { client, accountId } = await getGoogleDriveAuth().getAuthorizedClient();
    const api = new GoogleDriveApi(client as OAuth2Client);
    return driveTarget(accountId, await api.ensureRoot().catch(e => { throw mapDriveError(e); }));
}

function createSyncStore(storeTarget: string, folderHashCache: HashCache) {
    const target = parseTarget(storeTarget);
    if (target.kind === "folder") {
        return new FolderSyncStore(target.path, { hashCache: folderHashCache });
    }
    const lazy = new LazyDriveApi(target.accountId, async () => {
        const authorized = await getGoogleDriveAuth().getAuthorizedClient();
        return { api: new GoogleDriveApi(authorized.client as OAuth2Client), accountId: authorized.accountId, email: authorized.email };
    });
    return new GoogleDriveSyncStore(lazy, target.rootId);
}

/** Real BS Manager services behind the InstanceSyncService ports. */
function createDefaultDeps(): InstanceSyncDeps {
    const versions = BSLocalVersionService.getInstance();
    const mods = BsModsManagerService.getInstance();
    const maps = LocalMapsManagerService.getInstance();
    const models = LocalModelsManagerService.getInstance();
    const beatSaver = BeatSaverService.getInstance();
    const beatSaverApi = BeatSaverApiService.getInstance();
    const modelSaber = ModelSaberService.getInstance();

    const lookupCache = new LookupCache(path.join(app.getPath("userData"), "instance-sync", "lookup-cache.json"));
    const remoteHashCache = createRemoteHashCache(path.join(app.getPath("userData"), "instance-sync", "remote-hash-cache.json"));
    const request = RequestService.getInstance();
    const beatModsApi = BeatModsApiService.getInstance();

    const createPorts = async (version: BSVersion): Promise<PullPorts> => createPullPorts(version, {
        root: await versions.getVersionPath(version),
        probes: {
            beatMods: () => beatModsApi.isUp(),
            beatSaver: async () => { await request.getJSON(BEATSAVER_PROBE_URL); },
            modelSaber: async () => { await request.getJSON(MODELSABER_PROBE_URL); },
        },
        mods: {
            getAvailableMods: v => mods.getAvailableMods(v),
            getInstalledMods: v => mods.getInstalledMods(v),
            installMods: (m, v) => mods.installMods(m, v),
            uninstallMods: (m, v) => mods.uninstallMods(m, v),
        },
        beatSaver,
        maps,
        modelSaber,
        models: { downloadModel: (m, v) => models.downloadModel(m, v) },
    });

    return {
        versions,
        state: new SyncStateRepository(ConfigurationService.getInstance()),
        createStore: storeTarget => createSyncStore(storeTarget, remoteHashCache),
        currentDriveClientId: () => getGoogleDriveAuth().currentClientId(),
        createResolvers: (version, root) => createFetchableResolvers(root, {
            mods: {
                getInstalledMods: () => mods.getInstalledMods(version),
                getAvailableMods: () => mods.getAvailableMods(version),
            },
            maps: {
                hashForFolder: async folder => (await maps.loadMapInfoFromPath(folder))?.hash,
                findOnBeatSaver: (hashes, opts) => lookupBeatSaverHashes(hashes, batch => beatSaverApi.getMapsDetailsByHashs(batch), opts),
            },
            models: {
                // The API directly: a network error must reject (not read as "unknown", which would be cached)
                existsOnModelSaber: async md5 => Object.keys(await ModelSaberApiService.getInstance().searchModel({
                    start: 0, end: 1, platform: MSModelPlatform.PC, filter: [{ type: MSGetQueryFilterType.Hash, value: md5 }],
                }) ?? {}).length > 0,
            },
            cache: lookupCache,
        }),
        createPorts,
        zip: { create: createSyncZip, extract: extractSyncZip },
        tempDir: () => mkdtemp(path.join(os.tmpdir(), "bsm-sync-")),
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
