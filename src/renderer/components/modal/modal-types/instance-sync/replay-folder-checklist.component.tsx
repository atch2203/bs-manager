import type { ReplayFolder } from "main/services/instance-sync/instance-scanner";
import { useTranslation } from "renderer/hooks/use-translation.hook";

const formatSize = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(2)} GB` : `${(bytes / 1e6).toFixed(1)} MB`);

/** Tick the replay folders to include (manifest folder paths ending with "/"). */
export function ReplayFolderChecklist({ folders, kept, onChange, idPrefix }: { folders: ReplayFolder[]; kept: string[]; onChange: (kept: string[]) => void; idPrefix: string }) {
    const t = useTranslation();
    if (!folders.length) {
        return <p className="text-sm opacity-70 mt-1">{t("modals.instance-sync.settings.replays-none")}</p>;
    }
    const toggle = (folder: string, keep: boolean) => onChange(keep ? [...kept, folder] : kept.filter(f => f !== folder));
    return (
        <>
            {folders.map(folder => (
                <label key={folder.path} htmlFor={`${idPrefix}-${folder.path}`} className="flex items-start gap-2 mt-1 text-sm cursor-pointer">
                    <input id={`${idPrefix}-${folder.path}`} type="checkbox" className="mt-1" checked={kept.includes(folder.path)} onChange={e => toggle(folder.path, e.target.checked)} />
                    <span>
                        <span className="block font-mono">{folder.path}</span>
                        <span className="block opacity-70">{t("modals.instance-sync.settings.replays-files", { count: String(folder.files), size: formatSize(folder.bytes) })}</span>
                    </span>
                </label>
            ))}
        </>
    );
}
