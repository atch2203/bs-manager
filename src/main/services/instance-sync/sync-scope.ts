/**
 * Paths (manifest form, forward slashes) never synced.
 * A trailing "/" means a folder prefix; otherwise an exact file path.
 */
export const DEFAULT_SYNC_EXCLUDES: readonly string[] = [
    "Logs/",
    "IPA/Backups/",
    "IPA/Pending/",
    "Beat Saber_Data/Cache/",
    "Crashes/",
    "metadata.config",
];

/**
 * Folders holding user content. Files outside these are treated as game build files:
 * never uploaded, restored by downloading the game and running IPA.
 */
export const CONTENT_ROOTS: readonly string[] = [
    "Plugins/",
    "Libs/",
    "UserData/",
    "Beat Saber_Data/CustomLevels/",
    "Beat Saber_Data/CustomWIPLevels/",
    "Playlists/",
    "CustomAvatars/",
    "CustomNotes/",
    "CustomPlatforms/",
    "CustomSabers/",
];

export function toManifestPath(relativeOsPath: string): string {
    return relativeOsPath.replace(/\\/g, "/");
}

function matchesRule(manifestPath: string, rule: string): boolean {
    return rule.endsWith("/") ? manifestPath.startsWith(rule) : manifestPath === rule;
}

export function isInScope(manifestPath: string, extraExcludes: string[] = []): boolean {
    return ![...DEFAULT_SYNC_EXCLUDES, ...extraExcludes].some(rule => matchesRule(manifestPath, rule));
}

/** Replay folders kept by the sync: a list of folder prefixes, or "all" (manifests made before the option existed). */
export type KeepReplays = readonly string[] | "all";

/** What one instance syncs beyond the fixed rules above. */
export interface SyncScope {
    extraExcludes?: readonly string[];
    /** Default: none. Replays are large (MBs each) and saved by several leaderboard mods at once. */
    keepReplays?: KeepReplays;
}

const REPLAY_FOLDER_NAME = /^replays?$/i;
/** Levels some mods copy from the base game into CustomLevels: every install already has them. */
const BUILT_IN_LEVEL = /^Beat Saber_Data\/Custom(WIP)?Levels\/[^/]+ \(Built in\)(\/|$)/;

/**
 * The replay folder (e.g. "UserData/BeatLeader/Replays/") a path is in or is, if any:
 * any folder named Replays/Replay under UserData, whatever leaderboard mod made it.
 */
export function replayFolderOf(manifestPath: string): string | null {
    if (!manifestPath.startsWith("UserData/")) {
        return null;
    }
    const segments = manifestPath.split("/");
    // The last segment is a file name, or "" after a folder's trailing "/": never a replay folder itself
    for (let i = 1; i < segments.length - 1; i++) {
        if (REPLAY_FOLDER_NAME.test(segments[i])) {
            return `${segments.slice(0, i + 1).join("/")}/`;
        }
    }
    return null;
}

export function isBuiltInLevel(manifestPath: string): boolean {
    return BUILT_IN_LEVEL.test(manifestPath);
}

/** Whether a scan includes `manifestPath` (a folder ends with "/"). */
export function isSynced(manifestPath: string, scope: SyncScope = {}): boolean {
    if (!isInScope(manifestPath, [...(scope.extraExcludes ?? [])]) || isBuiltInLevel(manifestPath)) {
        return false;
    }
    const replays = replayFolderOf(manifestPath);
    const keep = scope.keepReplays ?? [];
    return !replays || keep === "all" || keep.includes(replays);
}

export function isContentPath(manifestPath: string): boolean {
    return CONTENT_ROOTS.some(root => manifestPath.startsWith(root));
}
