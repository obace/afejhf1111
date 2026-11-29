/**
 * Compact launch template bar shared by CreateEc2Modal and CreateLightsailModal.
 * Lets the user load a saved server-side template, save current form values as
 * a template, or delete an existing template.
 */

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BookmarkPlus, Trash2 } from 'lucide-react';
import { templatesApi, type LaunchTemplateDTO } from '@/lib/deployer';
import { toast } from '@/lib/toast';

interface Props {
  kind: 'ec2' | 'lightsail';
  getConfig: () => Record<string, unknown>;
  onApply: (config: Record<string, unknown>) => void;
}

export function LaunchTemplateBar({ kind, getConfig, onApply }: Props) {
  const qc = useQueryClient();
  const [selectedId, setSelectedId] = useState('');
  const [savingOpen, setSavingOpen] = useState(false);
  const [tplName, setTplName] = useState('');

  const q = useQuery({
    queryKey: ['launch-templates', kind],
    queryFn: () => templatesApi.list(kind),
  });
  const templates = q.data?.templates ?? [];

  const saveMu = useMutation({
    mutationFn: (name: string) =>
      templatesApi.save({ kind, name, config: getConfig() }),
    onSuccess: (res) => {
      qc.invalidateQueries({ queryKey: ['launch-templates', kind] });
      setSelectedId(res.template.id);
      setTplName('');
      setSavingOpen(false);
      toast.success(`模板「${res.template.name}」已保存`);
    },
    onError: (e) => toast.error((e as Error).message, { title: '保存模板失败' }),
  });

  const delMu = useMutation({
    mutationFn: (id: string) => templatesApi.remove(id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['launch-templates', kind] });
      setSelectedId('');
      toast.success('模板已删除');
    },
    onError: (e) => toast.error((e as Error).message, { title: '删除失败' }),
  });

  function handleSelect(id: string) {
    setSelectedId(id);
    const tpl: LaunchTemplateDTO | undefined = templates.find((t) => t.id === id);
    if (tpl) {
      onApply(tpl.config);
      toast.info(`已套用模板「${tpl.name}」`);
    }
  }

  return (
    <div className="rounded-lg border border-[var(--color-border-glass)] bg-white/[0.02] p-2.5 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="shrink-0 font-medium text-[var(--color-fg-secondary)]">开机模板:</span>
        <select
          value={selectedId}
          onChange={(e) => handleSelect(e.target.value)}
          className="glass-input h-7 min-w-[140px] flex-1 px-2 text-xs outline-none"
        >
          <option value="" className="bg-[var(--color-bg-deep)]">
            {templates.length === 0 ? '暂无保存的模板' : '选择模板套用…'}
          </option>
          {templates.map((t) => (
            <option key={t.id} value={t.id} className="bg-[var(--color-bg-deep)]">
              {t.name}
            </option>
          ))}
        </select>
        {selectedId && (
          <button
            type="button"
            onClick={() => delMu.mutate(selectedId)}
            disabled={delMu.isPending}
            className="inline-flex h-7 items-center gap-1 rounded px-2 text-[var(--color-status-error)] hover:bg-[var(--color-status-error)]/10"
            title="删除选中模板"
          >
            <Trash2 size={12} />
          </button>
        )}
        <button
          type="button"
          onClick={() => setSavingOpen((o) => !o)}
          className="inline-flex h-7 items-center gap-1 rounded border border-[var(--color-border-glass)] px-2 text-[var(--color-fg-primary)] hover:bg-white/10"
        >
          <BookmarkPlus size={12} />
          存为模板
        </button>
      </div>

      {savingOpen && (
        <div className="mt-2 flex items-center gap-2">
          <input
            type="text"
            value={tplName}
            onChange={(e) => setTplName(e.target.value)}
            placeholder="输入模板名称，例如：日本 ARM 小鸡"
            className="glass-input h-7 flex-1 px-2 text-xs outline-none"
          />
          <button
            type="button"
            disabled={!tplName.trim() || saveMu.isPending}
            onClick={() => saveMu.mutate(tplName.trim())}
            className="h-7 rounded bg-[var(--color-accent-500)] px-2.5 font-medium text-white disabled:opacity-50"
          >
            保存
          </button>
        </div>
      )}
    </div>
  );
}
