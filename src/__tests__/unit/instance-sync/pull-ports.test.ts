import path from "path";
import { createPullPorts, PullPortServices } from "main/services/instance-sync/pull-ports";
import { MSModelType } from "shared/models/models/model-saber.model";
import { BSVersion } from "shared/bs-version.interface";

jest.mock("electron-log", () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const ROOT = "/bs/1.40.8";
const version: BSVersion = { BSVersion: "1.40.8" };

function services(overrides: Partial<PullPortServices> = {}): PullPortServices {
    return {
        root: ROOT,
        probes: { beatMods: jest.fn().mockResolvedValue(true), beatSaver: jest.fn().mockResolvedValue(undefined), modelSaber: jest.fn().mockResolvedValue(undefined) },
        mods: {
            getAvailableMods: jest.fn().mockResolvedValue([]),
            getInstalledMods: jest.fn().mockResolvedValue([]),
            installMods: jest.fn().mockResolvedValue(undefined),
            uninstallMods: jest.fn().mockResolvedValue(undefined),
        },
        beatSaver: { getMapDetailsFromHashs: jest.fn().mockResolvedValue([]) },
        maps: { downloadMap: jest.fn() },
        modelSaber: { getModelByHash: jest.fn().mockResolvedValue(null) },
        models: { downloadModel: jest.fn() },
        ...overrides,
    };
}

describe("createPullPorts", () => {
    it("throws when BeatMods is down and mods are needed (C1)", async () => {
        const svc = services();
        (svc.probes.beatMods as jest.Mock).mockResolvedValue(false);

        await expect(createPullPorts(version, svc).ensureReachable({ mods: true, maps: false, models: false }))
            .rejects.toMatchObject({ code: "sync-upstream-unreachable" });
    });

    it("throws when BeatSaver cannot be reached and maps are needed (C1)", async () => {
        const svc = services();
        (svc.probes.beatSaver as jest.Mock).mockRejectedValue(new Error("ENOTFOUND"));

        await expect(createPullPorts(version, svc).ensureReachable({ mods: false, maps: true, models: false }))
            .rejects.toMatchObject({ code: "sync-upstream-unreachable" });
    });

    it("reports mods that are not available or did not end up installed (I3)", async () => {
        const svc = services();
        const available = [{ mod: { id: 1 }, version: { id: 10 } }, { mod: { id: 2 }, version: { id: 20 } }];
        (svc.mods.getAvailableMods as jest.Mock).mockResolvedValue(available);
        (svc.mods.getInstalledMods as jest.Mock).mockResolvedValue([{ id: 10 }]);
        const wanted = [
            { modId: 1, versionId: 10, name: "A", version: "1", paths: [] as string[] },
            { modId: 2, versionId: 20, name: "B", version: "1", paths: [] as string[] },
            { modId: 3, versionId: 30, name: "Pinned", version: "0.9", paths: [] as string[] },
        ];

        const failed = await createPullPorts(version, svc).installMods(wanted);

        expect(failed.map(m => m.versionId)).toEqual([20, 30]);
        expect(svc.mods.installMods).toHaveBeenCalledWith(available, version);
    });

    it("downloads the exact map version from the manifest and returns its folder (I12)", async () => {
        const svc = services();
        const detail = { id: "abc", versions: [{ hash: "new" }, { hash: "wanted" }] };
        (svc.beatSaver.getMapDetailsFromHashs as jest.Mock).mockResolvedValue([detail]);
        (svc.maps.downloadMap as jest.Mock).mockResolvedValue({ path: path.join(ROOT, "Beat Saber_Data", "CustomLevels", "abc (Song - Mapper)") });

        const written = await createPullPorts(version, svc).downloadMap({ hash: "wanted", folder: "whatever" });

        expect(svc.maps.downloadMap).toHaveBeenCalledWith({ ...detail, versions: [{ hash: "wanted" }] }, version);
        expect(written).toBe("Beat Saber_Data/CustomLevels/abc (Song - Mapper)");
    });

    it("retries a broken map download, then succeeds", async () => {
        const svc = services({ retryDelaysMs: [0, 0, 0] });
        (svc.beatSaver.getMapDetailsFromHashs as jest.Mock).mockResolvedValue([{ id: "abc", versions: [{ hash: "h" }] }]);
        (svc.maps.downloadMap as jest.Mock)
            .mockRejectedValueOnce(new Error("End of central directory record signature not found."))
            .mockResolvedValueOnce({ path: path.join(ROOT, "Beat Saber_Data", "CustomLevels", "abc") });

        expect(await createPullPorts(version, svc).downloadMap({ hash: "h", folder: "abc" })).toBe("Beat Saber_Data/CustomLevels/abc");
        expect(svc.maps.downloadMap).toHaveBeenCalledTimes(2);
    });

    it("reports a map that keeps failing to download as missing instead of failing the pull", async () => {
        const svc = services({ retryDelaysMs: [0, 0] });
        (svc.beatSaver.getMapDetailsFromHashs as jest.Mock).mockResolvedValue([{ id: "abc", versions: [{ hash: "h" }] }]);
        (svc.maps.downloadMap as jest.Mock).mockRejectedValue(new Error("truncated"));

        expect(await createPullPorts(version, svc).downloadMap({ hash: "h", folder: "abc" })).toBeNull();
        expect(svc.maps.downloadMap).toHaveBeenCalledTimes(3);
    });

    it("reports a model that keeps failing to download as missing", async () => {
        const svc = services({ retryDelaysMs: [0] });
        (svc.modelSaber.getModelByHash as jest.Mock).mockResolvedValue({ id: 1 });
        (svc.models.downloadModel as jest.Mock).mockRejectedValue(new Error("broken"));

        expect(await createPullPorts(version, svc).downloadModel({ type: MSModelType.Saber, hash: "m", file: "CustomSabers/a.saber" })).toBe(false);
        expect(svc.models.downloadModel).toHaveBeenCalledTimes(2);
    });

    it("treats a map whose exact version is gone as missing (I12)", async () => {
        const svc = services();
        (svc.beatSaver.getMapDetailsFromHashs as jest.Mock).mockResolvedValue([{ id: "abc", versions: [{ hash: "newer" }] }]);

        expect(await createPullPorts(version, svc).downloadMap({ hash: "old", folder: "x" })).toBeNull();
        expect(svc.maps.downloadMap).not.toHaveBeenCalled();
    });
});
