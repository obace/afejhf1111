/**
 * The dashboard — responsive grid of account cards (1 / 2 / 3 columns) plus
 * the toolbar in Header.
 *
 * Toolbar wiring:
 *   - 添加 / 批量添加 / 分组 → open the corresponding modal
 *   - 删除                 → bulk-delete currently selected cards
 *   - vCPUs               → refresh every card's default-region quota in parallel
 *   - 搜索                 → commits on Enter; filters by alias only
 *
 * Selection is purely visual on each card (no separate bulk bar that
 * pushes the grid). Clicking the card's checkbox toggles selection.
 */

import { useMemo, useRef, useState, type ChangeEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Inbox, Pencil, Trash2, Server, Cloud, Bot } from 'lucide-react';
import { listAccounts, deleteAccount, getAccountCredentials, importAccounts } from '@/lib/vault';
import { type AccountRecord } from '@/lib/db';
import { downloadText, todayStamp } from '@/lib/csv';
import { regionInfo } from '@/lib/regions';
import { accountAge } from '@/lib/format';
import { Header } from '@/components/Header';
import { AccountCard } from '@/components/AccountCard';
import { AccountFormModal } from '@/components/AccountFormModal';
import { BulkAddModal } from '@/components/BulkAddModal';
import { BedrockModal } from '@/components/BedrockModal';
import { AccountBadges } from '@/components/AccountBadges';
import { Flag } from '@/components/ui/Flag';
import { Button } from '@/components/ui/Button';
import { toast } from '@/lib/toast';

export function AccountListPage() {
  const qc = useQueryClient();
  const accountsQ = useQuery({
    queryKey: ['accounts'],
    queryFn: listAccounts,
  });

  const [editing, setEditing] = useState<AccountRecord | undefined>(undefined);
  const [adding, setAdding] = useState(false);
  const [bulkAdding, setBulkAdding] = useState(false);
  const [tableBedrockAcc, setTableBedrockAcc] = useState<AccountRecord | null>(null);
  const [countryFilter, setCountryFilter] = useState<string>('__all__');
  const [sortBy, setSortBy] = useState<string>('added-asc');
  const [viewMode, setViewMode] = useState<'grid' | 'table'>(() => {
    try {
      return localStorage.getItem('aws-panel-view-mode') === 'table' ? 'table' : 'grid';
    } catch {
      return 'grid';
    }
  });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState('');
  const [refreshingQuotas, setRefreshingQuotas] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const removeMu = useMutation({
    mutationFn: deleteAccount,
    onSuccess: () => qc.invalidateQueries({ queryKey: ['accounts'] }),
  });

  const bulkDeleteMu = useMutation({
    mutationFn: async (ids: string[]) => {
      for (const id of ids) await deleteAccount(id);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['accounts'] });
      setSelected(new Set());
    },
  });

  const accounts = accountsQ.data ?? [];

  const countries = useMemo(() => {
    const set = new Set<string>();
    for (const a of accounts) {
      if (a.verified?.countryCode) set.add(a.verified.countryCode);
    }
    return [...set].sort();
  }, [accounts]);

  // Search + country filter + sort
  const q = query.trim().toLowerCase();
  const visible = useMemo(() => {
    const filtered = accounts.filter((a) => {
      if (q && !a.alias.toLowerCase().includes(q)) return false;
      if (countryFilter !== '__all__' && a.verified?.countryCode !== countryFilter) return false;
      return true;
    });

    const vcpuOf = (a: AccountRecord) => a.quota?.usEast1 ?? a.vcpuValue ?? -1;
    const regOf = (a: AccountRecord) =>
      a.verified?.accountCreatedAt ? Date.parse(a.verified.accountCreatedAt) || 0 : 0;

    const list = [...filtered];
    switch (sortBy) {
      case 'added-desc':
        list.sort((a, b) => b.createdAt - a.createdAt);
        break;
      case 'reg-asc':
        list.sort((a, b) => (regOf(a) || Number.MAX_SAFE_INTEGER) - (regOf(b) || Number.MAX_SAFE_INTEGER));
        break;
      case 'reg-desc':
        list.sort((a, b) => regOf(b) - regOf(a));
        break;
      case 'vcpu-desc':
        list.sort((a, b) => vcpuOf(b) - vcpuOf(a));
        break;
      case 'vcpu-asc':
        list.sort((a, b) => vcpuOf(a) - vcpuOf(b));
        break;
      case 'alias-asc':
        list.sort((a, b) => a.alias.localeCompare(b.alias));
        break;
      default:
        break;
    }
    return list;
  }, [accounts, q, countryFilter, sortBy]);

  function toggleSelect(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }



  async function refreshAllQuotas() {
    setRefreshingQuotas(true);
    try {
      // Invalidate every per-card "quota-headline" query — TanStack Query
      // refetches them in parallel and waits for completion.
      await qc.invalidateQueries({ queryKey: ['quota-headline'] });
      await qc.refetchQueries({ queryKey: ['quota-headline'] });
    } finally {
      setRefreshingQuotas(false);
    }
  }

  async function exportSelected() {
    if (selected.size === 0) return;
    setExporting(true);
    try {
      const byId = new Map(accounts.map((a) => [a.id, a] as const));
      const items: Array<Record<string, unknown>> = [];
      for (const id of selected) {
        const acc = byId.get(id);
        if (!acc) continue;
        const creds = await getAccountCredentials(id);
        items.push({
          alias: acc.alias,
          accessKey: creds.accessKey,
          secretKey: creds.secretKey,
          ...(creds.sessionToken ? { sessionToken: creds.sessionToken } : {}),
          defaultRegion: acc.defaultRegion,
          group: acc.group ?? null,
          note: acc.note ?? null,
          color: acc.color ?? null,
          pinnedRegion: acc.pinnedRegion ?? null,
          monitorVcpu: !!acc.monitorVcpu,
          verified: acc.verified ?? null,
          quota: acc.quota ?? null,
        });
      }
      const backup = {
        type: 'aws-panel-accounts-backup',
        version: 1,
        exportedAt: new Date().toISOString(),
        count: items.length,
        accounts: items,
      };
      downloadText(
        `aws-panel-backup-${todayStamp()}-${items.length}.json`,
        JSON.stringify(backup, null, 2),
        'application/json;charset=utf-8',
        false, // JSON must not carry a BOM (would break JSON.parse on import)
      );
      toast.success(`已导出 ${items.length} 个账号`, { title: '导出完成' });
    } catch (e) {
      toast.error((e as Error).message, { title: '导出失败' });
    } finally {
      setExporting(false);
    }
  }

  function triggerImport() {
    fileInputRef.current?.click();
  }

  async function handleImportFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = ''; // allow re-picking the same file later
    if (!file) return;
    setImporting(true);
    try {
      const raw = await file.text();
      const text = raw.replace(/^\uFEFF/, ''); // tolerate a stray BOM
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error('无法解析备份文件(需要导出的 JSON 文件)');
      }
      const items = extractBackupAccounts(parsed);
      if (items.length === 0) throw new Error('备份文件里没有可恢复的账号');
      const { imported, skipped } = await importAccounts(items);
      await qc.invalidateQueries({ queryKey: ['accounts'] });
      if (imported > 0) {
        toast.success(
          `已恢复 ${imported} 个账号${skipped ? `,跳过 ${skipped} 个` : ''}`,
          { title: '导入完成' },
        );
      } else {
        toast.error(`没有导入任何账号(跳过 ${skipped} 个,格式可能不符)`, {
          title: '导入失败',
        });
      }
    } catch (err) {
      toast.error((err as Error).message, { title: '导入失败' });
    } finally {
      setImporting(false);
    }
  }

  return (
    <div className="min-h-screen">
      <Header
        accountCount={accounts.length}
        selectedCount={selected.size}
        bulkDeleting={bulkDeleteMu.isPending}
        exporting={exporting}
        importing={importing}
        refreshingQuotas={refreshingQuotas}

        onAdd={() => setAdding(true)}
        onBulkAdd={() => setBulkAdding(true)}
        onBulkDelete={() => {
          if (selected.size === 0) return;
          bulkDeleteMu.mutate([...selected]);
        }}
        onExport={exportSelected}
        onImport={triggerImport}
        onRefreshAllQuotas={refreshAllQuotas}
        viewMode={viewMode}
        onToggleViewMode={() => {
          setViewMode((prev) => {
            const next = prev === 'grid' ? 'table' : 'grid';
            try { localStorage.setItem('aws-panel-view-mode', next); } catch { /* */ }
            return next;
          });
        }}
        search={query}
        onSearchCommit={setQuery}
      />

      <input
        ref={fileInputRef}
        type="file"
        accept=".json,application/json"
        className="hidden"
        onChange={handleImportFile}
      />

      <main className="mx-auto max-w-7xl px-6 pb-12">
        {accounts.length > 0 && (
          <div className="mb-4 flex flex-wrap items-center justify-end gap-2">
            {countries.length > 0 && (
              <select
                value={countryFilter}
                onChange={(e) => setCountryFilter(e.target.value)}
                className="glass-input h-8 px-2.5 text-xs outline-none"
                aria-label="按国家筛选"
              >
                <option value="__all__" className="bg-[var(--color-bg-deep)]">
                  全部国家
                </option>
                {countries.map((c) => (
                  <option key={c} value={c} className="bg-[var(--color-bg-deep)]">
                    {c}
                  </option>
                ))}
              </select>
            )}

            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value)}
              className="glass-input h-8 px-2.5 text-xs outline-none"
              aria-label="排序方式"
            >
              <option value="added-asc" className="bg-[var(--color-bg-deep)]">
                最早添加
              </option>
              <option value="added-desc" className="bg-[var(--color-bg-deep)]">
                最新添加
              </option>
              <option value="reg-asc" className="bg-[var(--color-bg-deep)]">
                最早注册
              </option>
              <option value="reg-desc" className="bg-[var(--color-bg-deep)]">
                最新注册
              </option>
              <option value="vcpu-desc" className="bg-[var(--color-bg-deep)]">
                vCPU 从高到低
              </option>
              <option value="vcpu-asc" className="bg-[var(--color-bg-deep)]">
                vCPU 从低到高
              </option>
              <option value="alias-asc" className="bg-[var(--color-bg-deep)]">
                别名 A-Z
              </option>
            </select>
          </div>
        )}

        {accountsQ.isLoading ? (
          <SkeletonGrid />
        ) : accounts.length === 0 ? (
          <EmptyState onAdd={() => setAdding(true)} />
        ) : visible.length === 0 ? (
          <p className="mt-16 text-center text-sm text-[var(--color-fg-muted)]">
            没有匹配「{query}」的账号
          </p>
        ) : viewMode === 'table' ? (
          <AccountTable
            accounts={visible}
            selected={selected}
            onToggleSelect={toggleSelect}
            onToggleAll={() => {
              if (visible.every((a) => selected.has(a.id))) {
                setSelected(new Set());
              } else {
                setSelected(new Set(visible.map((a) => a.id)));
              }
            }}
            onEdit={(acc) => setEditing(acc)}
            onDelete={(acc) => removeMu.mutate(acc.id)}
            onOpenBedrock={(acc) => setTableBedrockAcc(acc)}
            onOpenEc2={(acc) =>
              window.open(`/account/${acc.id}/ec2`, '_blank', 'noopener,noreferrer')
            }
            onOpenLightsail={(acc) =>
              window.open(`/account/${acc.id}/lightsail`, '_blank', 'noopener,noreferrer')
            }
          />
        ) : (
          <ul className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
            {visible.map((acc, i) => (
              <li key={acc.id}>
                <AccountCard
                  account={acc}
                  index={i + 1}
                  selected={selected.has(acc.id)}
                  onToggleSelect={() => toggleSelect(acc.id)}
                  onEdit={() => setEditing(acc)}
                  onDelete={() => removeMu.mutate(acc.id)}
                  onOpenEc2={() =>
                    window.open(`/account/${acc.id}/ec2`, '_blank', 'noopener,noreferrer')
                  }
                  onOpenLightsail={() =>
                    window.open(
                      `/account/${acc.id}/lightsail`,
                      '_blank',
                      'noopener,noreferrer',
                    )
                  }
                />
              </li>
            ))}
          </ul>
        )}
      </main>

      <AccountFormModal open={adding} onClose={() => setAdding(false)} />
      <AccountFormModal
        open={!!editing}
        account={editing}
        onClose={() => setEditing(undefined)}
      />
      <BulkAddModal open={bulkAdding} onClose={() => setBulkAdding(false)} />
      {tableBedrockAcc && (
        <BedrockModal
          open={!!tableBedrockAcc}
          onClose={() => setTableBedrockAcc(null)}
          accountId={tableBedrockAcc.id}
          accountAlias={tableBedrockAcc.alias}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Sub-components
// ---------------------------------------------------------------------------

/**
 * Pull a list of importable account objects out of a parsed backup file.
 * Accepts the export shape ({ type, accounts: [...] }), a bare { accounts }
 * object, or a bare array. Only rows with AK/SK/region survive — the daemon
 * re-validates and skips the rest.
 */
function extractBackupAccounts(parsed: unknown): Array<Record<string, unknown>> {
  let arr: unknown;
  if (Array.isArray(parsed)) {
    arr = parsed;
  } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { accounts?: unknown }).accounts)) {
    arr = (parsed as { accounts: unknown[] }).accounts;
  } else {
    return [];
  }
  return (arr as unknown[]).filter(
    (x): x is Record<string, unknown> =>
      !!x &&
      typeof x === 'object' &&
      typeof (x as Record<string, unknown>).accessKey === 'string' &&
      typeof (x as Record<string, unknown>).secretKey === 'string' &&
      typeof (x as Record<string, unknown>).defaultRegion === 'string',
  );
}

function AccountTable({
  accounts,
  selected,
  onToggleSelect,
  onToggleAll,
  onEdit,
  onDelete,
  onOpenBedrock,
  onOpenEc2,
  onOpenLightsail,
}: {
  accounts: AccountRecord[];
  selected: Set<string>;
  onToggleSelect: (id: string) => void;
  onToggleAll: () => void;
  onEdit: (acc: AccountRecord) => void;
  onDelete: (acc: AccountRecord) => void;
  onOpenBedrock: (acc: AccountRecord) => void;
  onOpenEc2: (acc: AccountRecord) => void;
  onOpenLightsail: (acc: AccountRecord) => void;
}) {
  const allSelected = accounts.length > 0 && accounts.every((a) => selected.has(a.id));
  return (
    <div className="glass-panel overflow-x-auto">
      <table className="w-full border-collapse text-left text-xs">
        <thead className="border-b border-[var(--color-border-glass)] text-[var(--color-fg-muted)]">
          <tr>
            <th className="w-10 px-3 py-2.5">
              <input
                type="checkbox"
                checked={allSelected}
                onChange={onToggleAll}
                className="accent-[var(--color-accent-500)]"
                aria-label="全选"
              />
            </th>
            <th className="px-2 py-2.5 font-medium">#</th>
            <th className="px-3 py-2.5 font-medium">账号 / ID</th>
            <th className="px-3 py-2.5 font-medium">地区 / 账龄</th>
            <th className="px-3 py-2.5 font-medium">默认区</th>
            <th className="px-3 py-2.5 font-medium">vCPU</th>
            <th className="px-3 py-2.5 font-medium">备注</th>
            <th className="px-3 py-2.5 text-right font-medium">操作</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-[var(--color-border-glass)]/50">
          {accounts.map((acc, idx) => {
            const age = accountAge(acc.verified?.accountCreatedAt);
            const vcpu = acc.quota?.usEast1 ?? acc.vcpuValue;
            return (
              <tr key={acc.id} className="hover:bg-white/[0.02]">
                <td className="px-3 py-2.5">
                  <input
                    type="checkbox"
                    checked={selected.has(acc.id)}
                    onChange={() => onToggleSelect(acc.id)}
                    className="accent-[var(--color-accent-500)]"
                    aria-label={`选择 ${acc.alias}`}
                  />
                </td>
                <td className="px-2 py-2.5 font-mono text-[var(--color-fg-muted)]">{idx + 1}</td>
                <td className="px-3 py-2.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-[var(--color-fg-primary)]">{acc.alias}</span>
                    <AccountBadges account={acc} />
                  </div>
                  {acc.verified && (
                    <div className="font-mono text-[11px] text-[var(--color-fg-muted)]">
                      {acc.verified.accountId} · {acc.verified.akPrefix}…
                    </div>
                  )}
                </td>
                <td className="px-3 py-2.5">
                  <div className="flex items-center gap-1.5">
                    {acc.verified?.countryCode && <Flag code={acc.verified.countryCode} />}
                    <span className="text-[var(--color-fg-secondary)]">{age || '-'}</span>
                  </div>
                </td>
                <td className="px-3 py-2.5 font-mono text-[var(--color-fg-secondary)]">
                  {regionInfo(acc.defaultRegion).code}
                </td>
                <td className="px-3 py-2.5 font-mono tabular-nums text-[var(--color-fg-primary)]">
                  {vcpu != null ? vcpu : '-'}
                </td>
                <td className="max-w-[160px] truncate px-3 py-2.5 text-[var(--color-fg-muted)]">
                  {acc.note || '-'}
                </td>
                <td className="px-3 py-2.5">
                  <div className="flex items-center justify-end gap-1">
                    <Button size="sm" variant="ghost" onClick={() => onOpenEc2(acc)} title="EC2 实例">
                      <Server size={13} />
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => onOpenLightsail(acc)} title="Lightsail 实例">
                      <Cloud size={13} />
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => onOpenBedrock(acc)} title="Bedrock 配额">
                      <Bot size={13} />
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => onEdit(acc)} title="编辑">
                      <Pencil size={13} />
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => onDelete(acc)} title="删除">
                      <Trash2 size={13} />
                    </Button>
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function EmptyState({ onAdd }: { onAdd: () => void }) {
  return (
    <div className="glass-card mx-auto mt-16 flex max-w-md flex-col items-center p-10 text-center">
      <div className="mb-4 grid place-items-center size-12 rounded-2xl bg-[var(--color-accent-500)]/15 text-[var(--color-accent-300)]">
        <Inbox size={22} />
      </div>
      <h2 className="text-lg font-semibold">还没有账号</h2>
      <p className="mt-1 text-sm text-[var(--color-fg-secondary)]">
        添加第一个 AWS 账号,凭证会通过 AWS 校验后加密保存到服务端。
      </p>
      <Button onClick={onAdd} leadingIcon={<Plus size={16} />} className="mt-5">
        添加账号
      </Button>
    </div>
  );
}

function SkeletonGrid() {
  return (
    <ul className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
      {Array.from({ length: 6 }).map((_, i) => (
        <li
          key={i}
          className="h-[150px] animate-pulse rounded-[var(--radius-card)] border border-[var(--color-border-glass)] bg-[var(--color-bg-elev)]"
          style={{ opacity: 1 - i * 0.12 }}
        />
      ))}
    </ul>
  );
}
