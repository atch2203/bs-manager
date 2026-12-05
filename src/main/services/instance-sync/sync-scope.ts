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

export function isContentPath(manifestPath: string): boolean {
    return CONTENT_ROOTS.some(root => manifestPath.startsWith(root));
}
