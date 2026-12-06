import { buildConflictReport } from "main/services/instance-sync/conflict-report";
import { ManifestContent, ManifestMod } from "main/services/instance-sync/sync-manifest.model";

const empty: ManifestContent = { mods: [], maps: [], models: [], files: {} };
const file = (sha256: string) => ({ sha256, size: 1 });
const songCore = (version: string, versionId: number): ManifestMod => ({ modId: 1, versionId, name: "SongCore", version, paths: [] });

describe("buildConflictReport", () => {
    it("lists a config edited on both sides as a conflict", () => {
        const report = buildConflictReport(
            { ...empty, files: { "UserData/cfg.json": file("aaaaaaaaaa") } },
            { ...empty, files: { "UserData/cfg.json": file("bbbbbbbbbb") } },
            { ...empty, files: { "UserData/cfg.json": file("cccccccccc") } },
        );

        expect(report.hasBase).toBe(true);
        expect(report.both).toEqual([{
            kind: "file", key: "file:UserData/cfg.json", label: "UserData/cfg.json",
            local: "changed", remote: "changed", localDetail: "bbbbbbbb", remoteDetail: "cccccccc",
        }]);
        expect(report.localOnly).toEqual([]);
        expect(report.remoteOnly).toEqual([]);
    });

    it("lists a mod upgraded only remotely as remote-only", () => {
        const report = buildConflictReport({ ...empty, mods: [songCore("1.2", 12)] }, { ...empty, mods: [songCore("1.2", 12)] }, { ...empty, mods: [songCore("1.3", 13)] });

        expect(report.remoteOnly).toEqual([{ kind: "mod", key: "mod:1", label: "SongCore", remote: "changed", localDetail: "1.2", remoteDetail: "1.3" }]);
        expect(report.both).toEqual([]);
    });

    it("lists a map added only locally as local-only", () => {
        const report = buildConflictReport(empty, { ...empty, maps: [{ hash: "h1", folder: "1a (Song - Mapper)" }] }, empty);

        expect(report.localOnly).toEqual([{ kind: "map", key: "map:h1", label: "1a (Song - Mapper)", local: "added", localDetail: "h1" }]);
    });

    it("omits the same change made on both sides", () => {
        const report = buildConflictReport(
            { ...empty, files: { "UserData/cfg.json": file("a") } },
            { ...empty, files: { "UserData/cfg.json": file("b") } },
            { ...empty, files: { "UserData/cfg.json": file("b") } },
        );

        expect(report).toEqual({ hasBase: true, both: [], localOnly: [], remoteOnly: [] });
    });

    it("lists every difference in both when there is no base", () => {
        const report = buildConflictReport(null, { ...empty, mods: [songCore("1.2", 12)] }, { ...empty, mods: [songCore("1.3", 13)] });

        expect(report.hasBase).toBe(false);
        expect(report.both).toEqual([{ kind: "mod", key: "mod:1", label: "SongCore", local: "changed", remote: "changed", localDetail: "1.2", remoteDetail: "1.3" }]);
    });

    it("omits unchanged items and reports removals", () => {
        const model = { type: "saber" as never, hash: "m", file: "CustomSabers/a.saber" };
        const report = buildConflictReport(
            { ...empty, models: [model], files: { "UserData/keep.json": file("k") } },
            { ...empty, files: { "UserData/keep.json": file("k") } },
            { ...empty, models: [model], files: { "UserData/keep.json": file("k") } },
        );

        expect(report.both).toEqual([]);
        expect(report.remoteOnly).toEqual([]);
        expect(report.localOnly).toEqual([{ kind: "model", key: "model:CustomSabers/a.saber", label: "CustomSabers/a.saber", local: "removed", remoteDetail: "m" }]);
    });
});
