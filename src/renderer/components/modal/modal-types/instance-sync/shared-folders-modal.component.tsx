import { BSVersion } from "shared/bs-version.interface";
import { BsmButton } from "renderer/components/shared/bsm-button.component";
import { useTranslation } from "renderer/hooks/use-translation.hook";
import { ModalComponent, ModalExitCode } from "renderer/services/modale.service";

export interface SharedFoldersData {
    version: BSVersion;
    /** Content folders of this version that are links to shared folders. */
    folders: string[];
    /** Other versions using the same shared folders, and whether they are synced themselves. */
    sharedWith: { label: string; synced: boolean }[];
}

export const SharedFoldersModal: ModalComponent<void, SharedFoldersData> = ({ resolver, options: { data } }) => {
    const t = useTranslation();
    const label = data.version.name ? `${data.version.name} (${data.version.BSVersion})` : data.version.BSVersion;

    return (
        <div className="max-w-md text-gray-800 dark:text-gray-200">
            <h1 className="text-3xl uppercase tracking-wide w-full text-center">{t("modals.instance-sync.shared-folders.title")}</h1>
            <p className="mt-3">{t("modals.instance-sync.shared-folders.description", { version: label })}</p>
            <ul className="mt-2 ml-4 list-disc text-sm">
                {data.folders.map(f => <li key={f} className="font-mono">{f}</li>)}
            </ul>
            {data.sharedWith.length > 0 && (
                <p className="mt-2 text-sm">{t("modals.instance-sync.shared-folders.shared-with", { versions: data.sharedWith.map(v => v.label).join(", ") })}</p>
            )}
            {data.sharedWith.some(v => v.synced) && (
                <p className="mt-2 text-sm">{t("modals.instance-sync.shared-folders.synced-warning", { versions: data.sharedWith.filter(v => v.synced).map(v => v.label).join(", ") })}</p>
            )}
            <p className="mt-2 text-sm opacity-80">{t("modals.instance-sync.shared-folders.backup-note")}</p>
            <div className="grid grid-flow-col grid-cols-2 gap-4 mt-4">
                <BsmButton typeColor="cancel" className="rounded-md text-center transition-all" withBar={false} text="misc.cancel" onClick={() => resolver({ exitCode: ModalExitCode.CANCELED })} />
                <BsmButton typeColor="primary" className="rounded-md text-center transition-all" withBar={false} text="modals.instance-sync.shared-folders.confirm" onClick={() => resolver({ exitCode: ModalExitCode.COMPLETED })} />
            </div>
        </div>
    );
};
