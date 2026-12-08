import { useEffect, useState } from "react";
import { BSVersion } from "shared/bs-version.interface";
import type { InstanceIndexEntry } from "main/services/instance-sync/sync-manifest.model";
import type { ReplayFolder } from "main/services/instance-sync/instance-scanner";
import { BsmButton } from "renderer/components/shared/bsm-button.component";
import { useService } from "renderer/hooks/use-service.hook";
import { useTranslation } from "renderer/hooks/use-translation.hook";
import { InstanceSyncService } from "renderer/services/instance-sync.service";
import { ModalComponent, ModalExitCode } from "renderer/services/modale.service";
import { ReplayFolderChecklist } from "./replay-folder-checklist.component";

export type SyncSetupResult =
    | { action: "create"; storeTarget: string; name: string; keepReplays: string[] }
    | { action: "link"; storeTarget: string; instanceId: string }
    | { action: "pull-new"; storeTarget: string; instanceId: string };

/** With a version: create, link or download. Without one (join from the versions list): download only. */
export const SyncSetupModal: ModalComponent<SyncSetupResult, BSVersion | null> = ({ resolver, options: { data: version } }) => {
    const t = useTranslation();
    const instanceSync = useService(InstanceSyncService);

    const [storeTarget, setStoreTarget] = useState("");
    const [instances, setInstances] = useState<InstanceIndexEntry[]>([]);
    const [name, setName] = useState(version?.name ? `${version.BSVersion} ${version.name}` : version?.BSVersion ?? "");
    const [replayFolders, setReplayFolders] = useState<ReplayFolder[]>([]);
    const [keepReplays, setKeepReplays] = useState<string[]>([]);

    useEffect(() => {
        if (version) {
            instanceSync.listReplayFolders(version).then(setReplayFolders).catch(() => undefined);
        }
    }, []);

    const choose = async (kind: "folder" | "gdrive") => {
        const target = await instanceSync.pickTarget(kind);
        if (!target) {
            return;
        }
        setStoreTarget(target);
        setInstances(await instanceSync.listInstances(target));
    };

    const done = (result: SyncSetupResult) => resolver({ exitCode: ModalExitCode.COMPLETED, data: result });

    return (
        <div className="w-[32rem] max-w-full text-gray-800 dark:text-gray-200">
            <h1 className="text-3xl uppercase tracking-wide w-full text-center">{t(version ? "modals.instance-sync.setup.title" : "modals.instance-sync.setup.join-title")}</h1>
            <p className="mt-3 text-sm">{t("modals.instance-sync.setup.description")}</p>

            <div className="flex gap-2 items-center mt-3">
                <span className="grow truncate rounded-md bg-light-main-color-1 dark:bg-main-color-1 px-2 py-1 text-sm">{storeTarget ? InstanceSyncService.targetLabel(storeTarget) : t("modals.instance-sync.setup.no-folder")}</span>
                <BsmButton typeColor="primary" className="rounded-md px-3 py-1 shrink-0" withBar={false} text="modals.instance-sync.setup.choose-folder" onClick={() => choose("folder")} />
                <BsmButton typeColor="primary" className="rounded-md px-3 py-1 shrink-0" withBar={false} text="modals.instance-sync.setup.use-drive" onClick={() => choose("gdrive")} />
            </div>

            {storeTarget && (
                <>
                    {version && (
                        <>
                            <h2 className="mt-4 font-bold">{t("modals.instance-sync.setup.create-title")}</h2>
                            <div className="flex gap-2 mt-1">
                                <input className="grow rounded-md bg-light-main-color-1 dark:bg-main-color-1 px-2 py-1" value={name} onChange={e => setName(e.target.value)} />
                                <BsmButton typeColor="primary" className="rounded-md px-3 py-1 shrink-0" withBar={false} text="modals.instance-sync.setup.create" disabled={!name.trim()} onClick={() => done({ action: "create", storeTarget, name: name.trim(), keepReplays })} />
                            </div>
                            {replayFolders.length > 0 && (
                                <>
                                    <p className="mt-2 text-sm font-bold">{t("modals.instance-sync.settings.replays")}</p>
                                    <p className="text-sm opacity-70">{t("modals.instance-sync.settings.replays-help")}</p>
                                    <ReplayFolderChecklist folders={replayFolders} kept={keepReplays} onChange={setKeepReplays} idPrefix="setup-replays" />
                                </>
                            )}
                        </>
                    )}

                    <h2 className="mt-4 font-bold">{t("modals.instance-sync.setup.existing-title")}</h2>
                    {instances.length === 0 && <p className="text-sm opacity-80">{t("modals.instance-sync.setup.no-instances")}</p>}
                    <ul className="max-h-48 overflow-y-auto">
                        {instances.map(instance => (
                            <li key={instance.instanceId} className="flex items-center gap-2 py-1">
                                <span className="grow truncate">{instance.name} <span className="opacity-60 text-sm">({instance.gameVersion})</span></span>
                                {version && <BsmButton typeColor="secondary" className="rounded-md px-2 py-1 text-sm" withBar={false} text="modals.instance-sync.setup.link" onClick={() => done({ action: "link", storeTarget, instanceId: instance.instanceId })} />}
                                <BsmButton typeColor="primary" className="rounded-md px-2 py-1 text-sm" withBar={false} text="modals.instance-sync.setup.pull-new" onClick={() => done({ action: "pull-new", storeTarget, instanceId: instance.instanceId })} />
                            </li>
                        ))}
                    </ul>
                </>
            )}

            <BsmButton typeColor="cancel" className="mt-4 w-full rounded-md text-center transition-all" withBar={false} text="misc.cancel" onClick={() => resolver({ exitCode: ModalExitCode.CANCELED })} />
        </div>
    );
};
