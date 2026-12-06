import { diffForPull } from "main/services/instance-sync/sync-diff";
import { ManifestContent, SyncManifest } from "main/services/instance-sync/sync-manifest.model";
import { MSModelType } from "shared/models/models/model-saber.model";

const empty: ManifestContent = { mods: [], maps: [], models: [], files: {} };

const remote = (content: Partial<ManifestContent>): SyncManifest => ({
    schemaVersion: 1,
    instanceId: "i",
    name: "n",
    revision: "r",
    parentRevision: null,
    createdAt: "",
    createdBy: "",
    game: { version: "1.40.8", store: "steam" },
    ...empty,
    ...content,
});

describe("diffForPull", () => {
    it("is empty for identical sides", () => {
        const content: ManifestContent = {
            mods: [{ modId: 1, versionId: 10, name: "A", version: "1", paths: [] }],
            maps: [{ hash: "h", folder: "f" }],
            models: [{ type: MSModelType.Saber, hash: "m", file: "CustomSabers/a.saber" }],
            files: { "UserData/a.json": { sha256: "s", size: 1 } },
        };

        expect(diffForPull(content, remote(content))).toEqual({
            writeFiles: [], deleteFiles: [], installMods: [], uninstallModIds: [],
            downloadMaps: [], deleteMapFolders: [], downloadModels: [], deleteModelFiles: [],
        });
    });

    it("writes changed and new files and deletes local-only ones", () => {
        const plan = diffForPull(
            { ...empty, files: { "UserData/a.json": { sha256: "old", size: 1 }, "UserData/local.json": { sha256: "x", size: 1 } } },
            remote({ files: { "UserData/a.json": { sha256: "new", size: 1 }, "UserData/b.json": { sha256: "b", size: 1 } } }),
        );

        expect(plan.writeFiles.sort()).toEqual(["UserData/a.json", "UserData/b.json"]);
        expect(plan.deleteFiles).toEqual(["UserData/local.json"]);
    });

    it("installs remote-only mods and uninstalls mods absent remotely", () => {
        const plan = diffForPull(
            { ...empty, mods: [{ modId: 1, versionId: 10, name: "A", version: "1", paths: [] }, { modId: 2, versionId: 20, name: "B", version: "1", paths: [] }] },
            remote({ mods: [{ modId: 1, versionId: 11, name: "A", version: "2", paths: [] }, { modId: 3, versionId: 30, name: "C", version: "1", paths: [] }] }),
        );

        expect(plan.installMods.map(m => m.versionId).sort()).toEqual([11, 30]);
        // mod 1 changes version: reinstall, never uninstall (would remove the new version)
        expect(plan.uninstallModIds).toEqual([2]);
    });

    it("downloads missing maps/models and deletes local-only ones", () => {
        const plan = diffForPull(
            { ...empty, maps: [{ hash: "old", folder: "Old" }], models: [{ type: MSModelType.Saber, hash: "m1", file: "CustomSabers/a.saber" }] },
            remote({ maps: [{ hash: "new", folder: "New" }], models: [{ type: MSModelType.Saber, hash: "m2", file: "CustomSabers/b.saber" }] }),
        );

        expect(plan.downloadMaps).toEqual([{ hash: "new", folder: "New" }]);
        expect(plan.deleteMapFolders).toEqual(["Old"]);
        expect(plan.downloadModels.map(m => m.file)).toEqual(["CustomSabers/b.saber"]);
        expect(plan.deleteModelFiles).toEqual(["CustomSabers/a.saber"]);
    });
});

describe("diffForPull keeps content the remote references (C1)", () => {
    it("does not delete local files under a remote map folder even if they were classified as plain files", () => {
        const plan = diffForPull(
            { ...empty, files: { "Beat Saber_Data/CustomLevels/M (Song)/info.dat": { sha256: "x", size: 1 } } },
            remote({ maps: [{ hash: "h", folder: "M (Song)" }] }),
        );

        expect(plan.deleteFiles).toEqual([]);
    });

    it("does not delete local files that belong to a remote mod", () => {
        const plan = diffForPull(
            { ...empty, files: { "Plugins/SongCore.dll": { sha256: "x", size: 1 } } },
            remote({ mods: [{ modId: 1, versionId: 10, name: "SongCore", version: "1", paths: ["Plugins/SongCore.dll"] }] }),
        );

        expect(plan.deleteFiles).toEqual([]);
    });

    it("does not delete a local file that is a remote model", () => {
        const plan = diffForPull(
            { ...empty, files: { "CustomSabers/a.saber": { sha256: "x", size: 1 } } },
            remote({ models: [{ type: MSModelType.Saber, hash: "m", file: "CustomSabers/a.saber" }] }),
        );

        expect(plan.deleteFiles).toEqual([]);
    });
});
