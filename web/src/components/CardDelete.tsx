import { useConfirmAction } from "../components/WorkspaceTheme";
import { useState } from 'react';
import { useToast } from '../hooks';

export function CardDelete({ name, detail, remove }: { name: string; detail: string; remove: () => Promise<void> }) {
  const confirmAction = useConfirmAction();
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  async function submit() {
    if (!await confirmAction(`删除「${name}」？\n${detail}`)) return;
    setBusy(true);
    try { await remove(); toast('已删除', 'ok'); }
    catch (e) { toast((e as Error).message, 'fail'); }
    finally { setBusy(false); }
  }
  return <button type="button" className="btn small danger card-delete" disabled={busy} aria-label={`删除${name}`} onClick={() => void submit()}>删除</button>;
}
