import { useState } from "react";
import type { LaunchSyncMode } from "main/services/instance-sync/sync-manifest.model";
import { BsmButton } from "renderer/components/shared/bsm-button.component";
import { useTranslation } from "renderer/hooks/use-translation.hook";
import { ModalComponent, ModalExitCode } from "renderer/services/modale.service";

const MODES: LaunchSyncMode[] = ["ask", "auto", "off"];

export const SyncSettingsModal: ModalComponent<LaunchSyncMode, LaunchSyncMode> = ({ resolver, options: { data } }) => {
    const t = useTranslation();
    const [mode, setMode] = useState<LaunchSyncMode>(data ?? "ask");

    return (
        <div className="w-96 max-w-full text-gray-800 dark:text-gray-200">
            <h1 className="text-3xl uppercase tracking-wide w-full text-center">{t("modals.instance-sync.settings.title")}</h1>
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
            <div className="grid grid-flow-col grid-cols-2 gap-4 mt-4">
                <BsmButton typeColor="cancel" className="rounded-md text-center transition-all" withBar={false} text="misc.cancel" onClick={() => resolver({ exitCode: ModalExitCode.CANCELED })} />
                <BsmButton typeColor="primary" className="rounded-md text-center transition-all" withBar={false} text="modals.instance-sync.settings.save" onClick={() => resolver({ exitCode: ModalExitCode.COMPLETED, data: mode })} />
            </div>
        </div>
    );
};
