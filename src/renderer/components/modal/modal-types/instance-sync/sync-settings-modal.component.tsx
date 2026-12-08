import { useEffect, useState } from "react";
import type { LaunchSyncMode, SyncInfo } from "main/services/instance-sync/sync-manifest.model";
import type { ReplayFolder } from "main/services/instance-sync/instance-scanner";
import { DEFAULT_SYNC_EXCLUDES } from "main/services/instance-sync/sync-scope";
import { BsmButton } from "renderer/components/shared/bsm-button.component";
import { useService } from "renderer/hooks/use-service.hook";
import { useTranslation } from "renderer/hooks/use-translation.hook";
import { InstanceSyncService } from "renderer/services/instance-sync.service";
import { ModalComponent, ModalExitCode } from "renderer/services/modale.service";

const MODES: LaunchSyncMode[] = ["ask", "auto", "off"];

export interface SyncSettingsResult {
    mode: LaunchSyncMode;
    storeTarget: string;
    extraExcludes: string[];
    /** Replay folders to sync (manifest paths ending with "/"). */
    keepReplays: string[];
    /** Upload the instance to the new location instead of just pointing at it. */
    move?: boolean;
}

type LinkedInfo = Extract<SyncInfo, { linked: true }> & { replayFolders: ReplayFolder[] };

const formatSize = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(1)} MB`);

export const SyncSettingsModal: ModalComponent<SyncSettingsResult, LinkedInfo> = ({ resolver, options: { data } }) => {
    const t = useTranslation();
    const instanceSync = useService(InstanceSyncService);
    const [mode, setMode] = useState<LaunchSyncMode>(data.launchMode ?? "ask");
    const [storeTarget, setStoreTarget] = useState(data.storeTarget);
    const [move, setMove] = useState(false);
    const [driveEmail, setDriveEmail] = useState<string>();

    useEffect(() => {
        instanceSync.driveStatus().then(s => setDriveEmail(s.email)).catch(() => undefined);
    }, []);
    const [excludesText, setExcludesText] = useState((data.extraExcludes ?? []).join("\n"));
    const extraExcludes = excludesText.split("\n").map(line => line.trim()).filter(Boolean);
    const [keepReplays, setKeepReplays] = useState<string[]>(data.keepReplays ?? []);
    const toggleReplays = (folder: string, keep: boolean) => setKeepReplays(prev => (keep ? [...prev, folder] : prev.filter(f => f !== folder)));

    const change = async (kind: "folder" | "gdrive") => {
        const target = await instanceSync.pickTarget(kind, kind === "folder" && !storeTarget.startsWith("gdrive://") ? storeTarget : undefined);
        if (target) {
            setStoreTarget(target);
        }
    };

    const statusText = data.status
        ? t(`modals.instance-sync.settings.status.${data.status}`)
        : t(`notifications.instance-sync.${data.errorCode ?? "error"}.title`);

    return (
        <div className="w-[28rem] max-w-full text-gray-800 dark:text-gray-200">
            <h1 className="text-3xl uppercase tracking-wide w-full text-center">{t("modals.instance-sync.settings.title")}</h1>
            {data.name && <p className="mt-2 text-center opacity-80">{data.name}</p>}

            <p className="mt-3 text-sm"><span className="font-bold">{t("modals.instance-sync.settings.status-label")}</span> {statusText}</p>
            <p className="text-sm">
                <span className="font-bold">{t("modals.instance-sync.settings.last-synced")}</span>{" "}
                {data.lastSyncedAt ? new Date(data.lastSyncedAt).toLocaleString() : t("modals.instance-sync.settings.never")}
            </p>

            <p className="mt-3 font-bold">{t("modals.instance-sync.settings.folder")}</p>
            <div className="flex gap-2 items-center mt-1">
                <span className="grow truncate rounded-md bg-light-main-color-1 dark:bg-main-color-1 px-2 py-1 text-sm">{InstanceSyncService.targetLabel(storeTarget, driveEmail)}</span>
            </div>
            <div className="flex gap-2 mt-1">
                <BsmButton typeColor="secondary" className="rounded-md px-3 py-1" withBar={false} text="modals.instance-sync.settings.change-folder" onClick={() => change("folder")} />
                <BsmButton typeColor="secondary" className="rounded-md px-3 py-1" withBar={false} text="modals.instance-sync.settings.use-drive" onClick={() => change("gdrive")} />
            </div>
            {storeTarget !== data.storeTarget && (
                <label htmlFor="sync-move" className="flex items-start gap-2 mt-2 text-sm cursor-pointer">
                    <input id="sync-move" type="checkbox" className="mt-1" checked={move} onChange={e => setMove(e.target.checked)} />
                    <span>{t("modals.instance-sync.settings.move")}</span>
                </label>
            )}

            <p className="mt-3 font-bold">{t("modals.instance-sync.settings.launch-mode")}</p>
            {MODES.map(m => (
                <label key={m} htmlFor={`launch-mode-${m}`} className="flex items-start gap-2 mt-2 cursor-pointer">
                    <input id={`launch-mode-${m}`} type="radio" name="launch-mode" className="mt-1" checked={mode === m} onChange={() => setMode(m)} />
                    <span>
                        <span className="block">{t(`modals.instance-sync.settings.modes.${m}.title`)}</span>
                        <span className="block text-sm opacity-70">{t(`modals.instance-sync.settings.modes.${m}.desc`)}</span>
                    </span>
                </label>
            ))}
            <p className="mt-3 font-bold">{t("modals.instance-sync.settings.excludes")}</p>
            <p className="text-sm opacity-70">{t("modals.instance-sync.settings.excludes-help")}</p>
            <textarea
                className="mt-1 w-full h-20 rounded-md bg-light-main-color-1 dark:bg-main-color-1 px-2 py-1 font-mono text-sm"
                placeholder="UserData/SomeMod/Cache/"
                value={excludesText}
                onChange={e => setExcludesText(e.target.value)}
            />
            <p className="text-xs opacity-60">{t("modals.instance-sync.settings.default-excludes")} {DEFAULT_SYNC_EXCLUDES.join(", ")}</p>

            <p className="mt-3 font-bold">{t("modals.instance-sync.settings.replays")}</p>
            <p className="text-sm opacity-70">{t("modals.instance-sync.settings.replays-help")}</p>
            {!data.replayFolders.length && <p className="text-sm opacity-70 mt-1">{t("modals.instance-sync.settings.replays-none")}</p>}
            {data.replayFolders.map(folder => (
                <label key={folder.path} htmlFor={`replays-${folder.path}`} className="flex items-start gap-2 mt-1 text-sm cursor-pointer">
                    <input id={`replays-${folder.path}`} type="checkbox" className="mt-1" checked={keepReplays.includes(folder.path)} onChange={e => toggleReplays(folder.path, e.target.checked)} />
                    <span>
                        <span className="block font-mono">{folder.path}</span>
                        <span className="block opacity-70">{t("modals.instance-sync.settings.replays-files", { count: String(folder.files), size: formatSize(folder.bytes) })}</span>
                    </span>
                </label>
            ))}

            <div className="grid grid-flow-col grid-cols-2 gap-4 mt-4">
                <BsmButton typeColor="cancel" className="rounded-md text-center transition-all" withBar={false} text="misc.cancel" onClick={() => resolver({ exitCode: ModalExitCode.CANCELED })} />
                <BsmButton typeColor="primary" className="rounded-md text-center transition-all" withBar={false} text="modals.instance-sync.settings.save" onClick={() => resolver({ exitCode: ModalExitCode.COMPLETED, data: { mode, storeTarget, extraExcludes, keepReplays, move } })} />
            </div>
        </div>
    );
};
