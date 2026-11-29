/**
 * Bedrock / model quotas + Use Case + Bedrock API Key modal (us-east-1).
 */

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Check, Copy, FileText, KeyRound, Loader2, RefreshCcw } from 'lucide-react';
import { Modal } from './ui/Modal';
import { Button } from './ui/Button';
import { api, type BedrockOpusModel, type BedrockQuotaPair } from '@/lib/api';
import { getAccountCredentials } from '@/lib/vault';
import { toast } from '@/lib/toast';

interface Props {
  open: boolean;
  onClose: () => void;
  accountId: string;
  accountAlias: string;
}

const BEDROCK_REGION = 'us-east-1';

function fmtCount(n: number | null | undefined): string {
  if (n == null) return '-';
  return n.toLocaleString();
}

function fmtPair(label: string, pair: BedrockQuotaPair): string {
  return `${label}: ${fmtCount(pair.applied)} / ${fmtCount(pair.default)}`;
}

export function BedrockModal({ open, onClose, accountId, accountAlias }: Props) {
  const qc = useQueryClient();
  const [tab, setTab] = useState<'quotas' | 'tools'>('quotas');

  // Use Case form state
  const [companyName, setCompanyName] = useState('Acme AI Studio');
  const [companyWebsite, setCompanyWebsite] = useState('https://example.com');
  const [industry, setIndustry] = useState('Technology');
  const [useCases, setUseCases] = useState(
    'Internal AI coding assistant, document summarization, and customer support automation.',
  );

  // API Key state
  const [expireDays, setExpireDays] = useState('30');
  const [createdKey, setCreatedKey] = useState<{
    api_key: string;
    user_name: string;
    expiration: string | null;
  } | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);

  const q = useQuery({
    enabled: open && tab === 'quotas',
    queryKey: ['bedrock-info', accountId, BEDROCK_REGION],
    retry: false,
    staleTime: 0,
    queryFn: async ({ signal }) => {
      const creds = await getAccountCredentials(accountId);
      return api.bedrockInfo(creds, BEDROCK_REGION, signal);
    },
  });

  const ucQ = useQuery({
    enabled: open && tab === 'tools',
    queryKey: ['bedrock-use-case', accountId, BEDROCK_REGION],
    retry: false,
    queryFn: async ({ signal }) => {
      const creds = await getAccountCredentials(accountId);
      return api.bedrockUseCaseGet(creds, BEDROCK_REGION, signal);
    },
  });

  const ucMu = useMutation({
    mutationFn: async () => {
      const creds = await getAccountCredentials(accountId);
      return api.bedrockUseCaseSubmit(
        creds,
        {
          companyName,
          companyWebsite,
          industryOption: industry,
          useCases,
        },
        BEDROCK_REGION,
      );
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['bedrock-use-case', accountId, BEDROCK_REGION] });
      toast.success('Use Case 已提交');
    },
    onError: (e) => toast.error((e as Error).message, { title: '提交 Use Case 失败' }),
  });

  const keyMu = useMutation({
    mutationFn: async () => {
      const creds = await getAccountCredentials(accountId);
      const days = Number(expireDays);
      return api.bedrockApiKeyCreate(creds, {
        expireDays: Number.isFinite(days) && days > 0 ? days : undefined,
      });
    },
    onSuccess: (res) => {
      if (!res.api_key) {
        toast.warning('接口未返回 API Key');
        return;
      }
      setCreatedKey({
        api_key: res.api_key,
        user_name: res.user_name,
        expiration: res.expiration,
      });
      toast.success('Bedrock API Key 已生成，请立即复制保存');
    },
    onError: (e) => toast.error((e as Error).message, { title: '生成 API Key 失败' }),
  });

  const data = q.data;

  const tags = (m: BedrockOpusModel): string[] => {
    const arr: string[] = [fmtPair('TPM', m.tpm)];
    if (m.rpm && (m.rpm.applied != null || m.rpm.default != null)) {
      arr.push(fmtPair('RPM', m.rpm));
    }
    if (m.daily && (m.daily.applied != null || m.daily.default != null)) {
      arr.push(fmtPair('Daily', m.daily));
    }
    return arr;
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Bedrock (${BEDROCK_REGION})`}
      description={accountAlias}
      size="md"
    >
      <div className="space-y-3">
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setTab('quotas')}
            className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
              tab === 'quotas'
                ? 'bg-[var(--color-accent-500)] text-white'
                : 'bg-white/5 text-[var(--color-fg-secondary)] hover:bg-white/10'
            }`}
          >
            模型配额
          </button>
          <button
            type="button"
            onClick={() => setTab('tools')}
            className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
              tab === 'tools'
                ? 'bg-[var(--color-accent-500)] text-white'
                : 'bg-white/5 text-[var(--color-fg-secondary)] hover:bg-white/10'
            }`}
          >
            Use Case & API Key
          </button>
        </div>

        {tab === 'quotas' && (
          <>
            {q.isLoading && (
              <div className="flex items-center justify-center gap-2 py-10 text-sm text-[var(--color-fg-muted)]">
                <Loader2 size={14} className="animate-spin" />
                正在查询 Bedrock 配额…
              </div>
            )}

            {q.isError && (
              <div className="flex items-start gap-2 rounded-md border border-[var(--color-status-error)]/40 bg-[var(--color-status-error)]/10 p-3 text-sm text-[var(--color-status-error)]">
                <AlertCircle size={14} className="mt-0.5 shrink-0" />
                <span>{(q.error as Error).message || '查询失败'}</span>
              </div>
            )}

            {data && (
              <div className="max-h-[55vh] space-y-2.5 overflow-y-auto pr-1">
                {data.claude_opus_models.map((m) => (
                  <div
                    key={m.id}
                    className="space-y-1.5 rounded-md bg-white/[0.02] p-3"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="text-[var(--color-fg-muted)]">•</span>
                        <span className="text-sm font-semibold text-[var(--color-fg-primary)]">
                          {m.name}
                        </span>
                      </div>
                      <span className="font-mono text-[11px] text-[var(--color-fg-muted)]">
                        {m.id}
                      </span>
                    </div>

                    <div className="flex flex-wrap gap-2">
                      {tags(m).map((t) => {
                        const isZero = t.includes(': 0 /');
                        return (
                          <span
                            key={t}
                            className={
                              isZero
                                ? 'rounded bg-amber-500/15 px-2 py-0.5 text-[11px] tabular-nums text-amber-400'
                                : 'rounded bg-emerald-500/15 px-2 py-0.5 text-[11px] tabular-nums text-emerald-400'
                            }
                          >
                            {t}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}

        {tab === 'tools' && (
          <div className="max-h-[58vh] space-y-4 overflow-y-auto pr-1">
            {/* 1. Use Case */}
            <div className="space-y-2.5 rounded-lg border border-[var(--color-border-glass)] bg-white/[0.02] p-3">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--color-fg-primary)]">
                  <FileText size={13} /> 模型使用案例 (Use Case)
                </span>
                {ucQ.isLoading ? (
                  <Loader2 size={12} className="animate-spin text-[var(--color-fg-muted)]" />
                ) : ucQ.data?.submitted ? (
                  <span className="rounded bg-emerald-500/15 px-2 py-0.5 text-[11px] text-emerald-400">
                    已提交
                  </span>
                ) : (
                  <span className="rounded bg-amber-500/15 px-2 py-0.5 text-[11px] text-amber-400">
                    未提交
                  </span>
                )}
              </div>

              {ucQ.isError && (
                <div className="text-xs text-[var(--color-status-error)]">
                  {(ucQ.error as Error).message}
                </div>
              )}

              <div className="grid gap-2 sm:grid-cols-2">
                <input
                  value={companyName}
                  onChange={(e) => setCompanyName(e.target.value)}
                  placeholder="公司名称"
                  className="glass-input h-8 px-2.5 text-xs outline-none"
                />
                <input
                  value={companyWebsite}
                  onChange={(e) => setCompanyWebsite(e.target.value)}
                  placeholder="公司网站 (https://...)"
                  className="glass-input h-8 px-2.5 text-xs outline-none"
                />
              </div>
              <input
                value={industry}
                onChange={(e) => setIndustry(e.target.value)}
                placeholder="行业 (如 Technology)"
                className="glass-input h-8 w-full px-2.5 text-xs outline-none"
              />
              <textarea
                rows={2}
                value={useCases}
                onChange={(e) => setUseCases(e.target.value)}
                placeholder="使用场景描述"
                className="glass-input w-full p-2 text-xs outline-none"
              />
              <Button
                size="sm"
                onClick={() => ucMu.mutate()}
                loading={ucMu.isPending}
              >
                {ucQ.data?.submitted ? '重新提交 Use Case' : '提交 Use Case'}
              </Button>
            </div>

            {/* 2. Bedrock API Key */}
            <div className="space-y-2.5 rounded-lg border border-[var(--color-border-glass)] bg-white/[0.02] p-3">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-[var(--color-fg-primary)]">
                  <KeyRound size={13} /> 生成 Bedrock API Key
                </span>
                <span className="text-[11px] text-[var(--color-fg-muted)]">
                  Root 密钥将自动创建 bedrock-api-user
                </span>
              </div>

              <div className="flex items-center gap-2">
                <input
                  type="number"
                  min={1}
                  max={365}
                  value={expireDays}
                  onChange={(e) => setExpireDays(e.target.value)}
                  placeholder="有效天数 (留空永久)"
                  className="glass-input h-8 w-36 px-2.5 text-xs outline-none"
                />
                <span className="text-xs text-[var(--color-fg-muted)]">天有效期</span>
                <Button
                  size="sm"
                  onClick={() => keyMu.mutate()}
                  loading={keyMu.isPending}
                >
                  生成 API Key
                </Button>
              </div>

              {createdKey && (
                <div className="space-y-1.5 rounded-md border border-emerald-500/30 bg-emerald-500/10 p-2.5 text-xs">
                  <div className="flex items-center justify-between text-[11px] text-emerald-300">
                    <span>IAM 用户: {createdKey.user_name}</span>
                    {createdKey.expiration && (
                      <span>过期: {createdKey.expiration.slice(0, 10)}</span>
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <code className="break-all font-mono text-[11px] text-[var(--color-fg-primary)]">
                      {createdKey.api_key}
                    </code>
                    <button
                      type="button"
                      onClick={() => {
                        navigator.clipboard.writeText(createdKey.api_key);
                        setCopiedKey(true);
                        setTimeout(() => setCopiedKey(false), 1500);
                      }}
                      className="inline-flex shrink-0 items-center gap-1 rounded bg-white/10 px-2 py-1 text-[11px] hover:bg-white/20"
                    >
                      {copiedKey ? <Check size={11} /> : <Copy size={11} />}
                      {copiedKey ? '已复制' : '复制'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        <div className="flex items-center justify-between pt-1">
          {tab === 'quotas' ? (
            <button
              type="button"
              onClick={() => q.refetch()}
              disabled={q.isFetching}
              className="flex items-center gap-1.5 text-xs text-[var(--color-fg-muted)] transition-colors hover:text-[var(--color-fg-primary)] disabled:opacity-50"
              title="手动刷新 Bedrock 配额"
            >
              {q.isFetching ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <RefreshCcw size={12} />
              )}
              <span>刷新</span>
            </button>
          ) : (
            <span />
          )}
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            关闭
          </Button>
        </div>
      </div>
    </Modal>
  );
}
