import { BSVersion } from "shared/bs-version.interface";
import type { ConflictItem, ConflictReport } from "main/services/instance-sync/conflict-report";
import { BsmButton } from "renderer/components/shared/bsm-button.component";
import { useTranslation } from "renderer/hooks/use-translation.hook";
import { ModalComponent, ModalExitCode } from "renderer/services/modale.service";

export type SyncConflictChoice = "local" | "remote" | "launch";

export interface SyncConflictData {
    version: BSVersion;
    /** Null when the details could not be computed. */
    report: ConflictReport | null;
    /** Offer "Launch without syncing" (pre-launch only). */
    allowLaunch: boolean;
}

function sideText(t: (key: string) => string, change: string | undefined, detail: string | undefined, present: boolean, hasBase: boolean): string {
    if (!hasBase) {
        // No common sync point: only say what each side has
        return present ? `${t("modals.instance-sync.conflict.change.present")}${detail ? ` (${detail})` : ""}` : t("modals.instance-sync.conflict.change.absent");
    }
    if (change) {
        return `${t(`modals.instance-sync.conflict.change.${change}`)}${detail && change !== "removed" ? ` (${detail})` : ""}`;
    }
    return present ? `${t("modals.instance-sync.conflict.change.unchanged")}${detail ? ` (${detail})` : ""}` : t("modals.instance-sync.conflict.change.absent");
}

/** One row: what it is, then what this PC and the sync location each did with it. */
function ItemLine({ item, hasBase }: { item: ConflictItem; hasBase: boolean }) {
    const t = useTranslation();
    return (
        <li className="grid grid-cols-[minmax(0,1fr)_9rem_9rem] gap-2 text-sm py-0.5">
            <span className="truncate" title={item.label}><span className="opacity-60 mr-1">{t(`modals.instance-sync.conflict.kind.${item.kind}`)}</span>{item.label}</span>
            <span className="truncate">{sideText(t, item.local, item.localDetail, item.localDetail !== undefined, hasBase)}</span>
            <span className="truncate">{sideText(t, item.remote, item.remoteDetail, item.remoteDetail !== undefined, hasBase)}</span>
        </li>
    );
}

function Group({ title, items, hasBase }: { title: string; items: ConflictItem[]; hasBase: boolean }) {
    const t = useTranslation();
    if (!items.length) { return null; }
    return (
        <>
            <h2 className="mt-3 font-bold">{title}</h2>
            <ul className="ml-1">
                <li className="grid grid-cols-[minmax(0,1fr)_9rem_9rem] gap-2 text-xs opacity-60">
                    <span />
                    <span>{t("modals.instance-sync.conflict.this-pc")}</span>
                    <span>{t("modals.instance-sync.conflict.synced")}</span>
                </li>
                {items.map(i => <ItemLine key={i.key} item={i} hasBase={hasBase} />)}
            </ul>
        </>
    );
}

export const SyncConflictModal: ModalComponent<SyncConflictChoice, SyncConflictData> = ({ resolver, options: { data } }) => {
    const t = useTranslation();
    const { version, report, allowLaunch } = data;
    const label = version.name ? `${version.name} (${version.BSVersion})` : version.BSVersion;

    const choose = (choice: SyncConflictChoice) => resolver({ exitCode: ModalExitCode.COMPLETED, data: choice });

    return (
        <div className="w-[34rem] max-w-full text-gray-800 dark:text-gray-200">
            <h1 className="text-3xl uppercase tracking-wide w-full text-center">{t("modals.instance-sync.conflict.title")}</h1>
            <p className="mt-3">{t("modals.instance-sync.conflict.description", { version: label })}</p>

            {report?.remoteChangedAt && (
                <p className="mt-2 text-sm opacity-80">
                    {t(report.remoteChangedByThisPc ? "modals.instance-sync.conflict.remote-changed-here" : "modals.instance-sync.conflict.remote-changed-other", { date: new Date(report.remoteChangedAt).toLocaleString() })}
                    {report.localLastSyncedAt && ` ${t("modals.instance-sync.conflict.local-synced", { date: new Date(report.localLastSyncedAt).toLocaleString() })}`}
                </p>
            )}
            {!!report?.conflictCopies?.length && (
                <p className="mt-2 text-sm">{t("modals.instance-sync.conflict.copies", { files: report.conflictCopies.join(", ") })}</p>
            )}
            {report && (
                <div className="mt-2 max-h-64 overflow-y-auto rounded-md bg-light-main-color-1 dark:bg-main-color-1 px-3 pb-2">
                    {!report.hasBase && <p className="pt-2 text-sm opacity-80">{t("modals.instance-sync.conflict.no-base")}</p>}
                    <Group title={t(report.hasBase ? "modals.instance-sync.conflict.both" : "modals.instance-sync.conflict.differs")} items={report.both} hasBase={report.hasBase} />
                    <Group title={t("modals.instance-sync.conflict.local-only")} items={report.localOnly} hasBase={report.hasBase} />
                    <Group title={t("modals.instance-sync.conflict.remote-only")} items={report.remoteOnly} hasBase={report.hasBase} />
                </div>
            )}

            <p className="mt-2 text-sm opacity-80">{t("modals.instance-sync.conflict.backup-note")}</p>
            <div className="grid grid-flow-col grid-cols-2 gap-4 mt-4">
                <BsmButton typeColor="secondary" className="rounded-md text-center transition-all" withBar={false} text="modals.instance-sync.conflict.keep-local" onClick={() => choose("local")} />
                <BsmButton typeColor="primary" className="rounded-md text-center transition-all" withBar={false} text="modals.instance-sync.conflict.keep-remote" onClick={() => choose("remote")} />
            </div>
            {allowLaunch && (
                <BsmButton typeColor="secondary" className="mt-3 w-full rounded-md text-center transition-all" withBar={false} text="modals.instance-sync.conflict.launch-anyway" onClick={() => choose("launch")} />
            )}
            <BsmButton typeColor="cancel" className="mt-3 w-full rounded-md text-center transition-all" withBar={false} text="misc.cancel" onClick={() => resolver({ exitCode: ModalExitCode.CANCELED })} />
        </div>
    );
};
