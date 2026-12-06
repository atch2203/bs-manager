import { mkdir, mkdtemp, readFile, rm, writeFile } from "fs/promises";
import os from "os";
import path from "path";
import { BSLocalVersionService } from "main/services/bs-local-version.service";
import { BSVersion } from "shared/bs-version.interface";

jest.mock("electron", () => ({
    app: { getPath: jest.fn(() => "") },
}));
jest.mock("electron-log", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock("main/services/bs-version-lib.service", () => ({
    BSVersionLibService: { getInstance: jest.fn(() => ({})) },
}));
jest.mock("main/services/installation-location.service", () => ({
    InstallationLocationService: { getInstance: jest.fn(() => ({})) },
}));
jest.mock("main/services/steam.service", () => ({
    SteamService: { getInstance: jest.fn(() => ({})) },
}));
jest.mock("main/services/oculus.service", () => ({
    OculusService: { getInstance: jest.fn(() => ({})) },
}));
jest.mock("main/services/configuration.service", () => ({
    ConfigurationService: { getInstance: jest.fn(() => ({})) },
}));
jest.mock("main/services/folder-linker.service", () => ({
    FolderLinkerService: { getInstance: jest.fn(() => ({})) },
}));
jest.mock("main/services/static-configuration.service", () => ({
    StaticConfigurationService: { getInstance: jest.fn(() => ({})) },
}));

type BSLocalVersionServiceInternals = {
    versionLibService: {
        getCachedVersions: jest.Mock<Promise<BSVersion[]>, []>;
    };
    getVersionFromGlobalGameManagerFile(versionFilePath: string): Promise<BSVersion>;
};

describe("BSLocalVersionService local version detection", () => {
    let tempDirectory: string;

    beforeEach(async () => {
        tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bs-manager-version-detection-"));
    });

    afterEach(async () => {
        await rm(tempDirectory, { recursive: true, force: true });
    });

    it("checks recent versions first without mutating the shared cached catalog", async () => {
        const versionFilePath = path.join(tempDirectory, "globalgamemanagers");
        await writeFile(versionFilePath, "metadata 1.2.10 metadata\n", "utf-8");

        const cachedVersions = [
            { BSVersion: "1.2" },
            { BSVersion: "1.2.10" },
        ] as BSVersion[];
        Object.freeze(cachedVersions);

        const service = Object.create(BSLocalVersionService.prototype) as BSLocalVersionService;
        const internals = service as unknown as BSLocalVersionServiceInternals;
        internals.versionLibService = {
            getCachedVersions: jest.fn().mockResolvedValue(cachedVersions),
        };

        await expect(internals.getVersionFromGlobalGameManagerFile(versionFilePath)).resolves.toEqual(cachedVersions[1]);
        expect(cachedVersions.map(version => version.BSVersion)).toEqual(["1.2", "1.2.10"]);
    });
});

describe("BSLocalVersionService sync instance link", () => {
    let tempDirectory: string;

    beforeEach(async () => {
        tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bs-manager-version-sync-"));
    });

    afterEach(async () => {
        await rm(tempDirectory, { recursive: true, force: true });
    });

    const serviceAt = (dir: string) => Object.assign(Object.create(BSLocalVersionService.prototype), {
        METADATA_FILE: "metadata.config",
        getVersionPath: jest.fn().mockResolvedValue(dir),
    }) as unknown as BSLocalVersionService;

    it("writes syncInstanceId and keeps existing metadata", async () => {
        await writeFile(path.join(tempDirectory, "metadata.config"), JSON.stringify({ id: "v-1", store: "steam" }));
        const service = serviceAt(tempDirectory);

        await service.setVersionSyncInstanceId({ BSVersion: "1.40.8" }, "inst-1");

        expect(JSON.parse(await readFile(path.join(tempDirectory, "metadata.config"), "utf-8"))).toEqual({ id: "v-1", store: "steam", syncInstanceId: "inst-1" });
    });

    it("removes syncInstanceId when given null", async () => {
        await writeFile(path.join(tempDirectory, "metadata.config"), JSON.stringify({ id: "v-1", store: "steam", syncInstanceId: "inst-1" }));
        const service = serviceAt(tempDirectory);

        await service.setVersionSyncInstanceId({ BSVersion: "1.40.8" }, null);

        expect(JSON.parse(await readFile(path.join(tempDirectory, "metadata.config"), "utf-8"))).toEqual({ id: "v-1", store: "steam" });
    });
});

describe("BSLocalVersionService clone and sync link (I8)", () => {
    let tempDirectory: string;

    beforeEach(async () => {
        tempDirectory = await mkdtemp(path.join(os.tmpdir(), "bs-manager-version-clone-"));
    });

    afterEach(async () => {
        await rm(tempDirectory, { recursive: true, force: true });
    });

    it("does not copy the sync instance link into the clone", async () => {
        const origin = path.join(tempDirectory, "1.40.8");
        await mkdir(origin, { recursive: true });
        await writeFile(path.join(origin, "metadata.config"), JSON.stringify({ id: "v-1", store: "steam", syncInstanceId: "inst-1" }));
        const service = Object.assign(Object.create(BSLocalVersionService.prototype), {
            METADATA_FILE: "metadata.config",
            CUSTOM_VERSIONS_KEY: "custom",
            getVersionPath: jest.fn(async (v: BSVersion) => path.join(tempDirectory, v.name ?? v.BSVersion)),
            configService: { get: jest.fn(() => []), set: jest.fn() },
        }) as unknown as BSLocalVersionService;

        const clone = await service.cloneVersion({ BSVersion: "1.40.8" }, "Challenge", "#fff");

        const cloned = JSON.parse(await readFile(path.join(tempDirectory, clone.name, "metadata.config"), "utf-8"));
        expect(cloned.syncInstanceId).toBeUndefined();
        expect(cloned.id).toBe("v-1");
    });
});
