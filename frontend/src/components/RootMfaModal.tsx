/**
 * Root virtual MFA modal bound strictly to the current account card.
 *
 * - Always uses the current card's credentials (never accepts manual AK/SK).
 * - If the card already has a Base32 MFA seed (`mfaSecret`), immediately shows
 *   the live 6-digit TOTP code with a bottom-right "重置 MFA" button that
 *   auto-computes the current 6-digit code to reset MFA and saves the new seed
 *   back to the card.
 * - After creating or resetting MFA, displays ONLY the Base32 seed (plus saves
 *   it into the account card's encrypted MFA field).
 */

import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  AlertCircle,
  Check,
  Copy,
  Loader2,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { Modal } from './ui/Modal';
import { Button } from './ui/Button';
import { Input } from './ui/Input';
import { api, ApiError, type RootMfaStatusData } from '@/lib/api';
import { getAccountCredentials, updateAccount } from '@/lib/vault';
import { generateTotp } from '@/lib/totp';
import { toast } from '@/lib/toast';

interface Props {
  open: boolean;
  onClose: () => void;
  accountId: string;
  accountAlias: string;
}

export function RootMfaModal({
  open,
  onClose,
  accountId,
  accountAlias,
}: Props) {
  const qc = useQueryClient();
  const [loadingCreds, setLoadingCreds] = useState(false);
  const [cardSeed, setCardSeed] = useState<string | null>(null);
  const [newSeed, setNewSeed] = useState<string | null>(null);
  const [manualMfaCode, setManualMfaCode] = useState('');
  const [needsManualCode, setNeedsManualCode] = useState(false);
  const [statusData, setStatusData] = useState<RootMfaStatusData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<'code' | 'seed' | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const activeSeed = newSeed || cardSeed;

  // Load current card's encrypted MFA seed (if configured) on open.
  useEffect(() => {
    if (!open) {
      setLoadingCreds(false);
      setCardSeed(null);
      setNewSeed(null);
      setManualMfaCode('');
      setNeedsManualCode(false);
      setStatusData(null);
      setError(null);
      setCopiedField(null);
      return;
    }
    let cancelled = false;
    setLoadingCreds(true);
    setNewSeed(null);
    setManualMfaCode('');
    setNeedsManualCode(false);
    setStatusData(null);
    setError(null);
    setCopiedField(null);
    void getAccountCredentials(accountId)
      .then((creds) => {
        if (!cancelled) {
          setCardSeed(creds.mfaSecret?.trim() || null);
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setError((e as Error).message || '读取当前卡片凭证失败');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingCreds(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, accountId]);

  // Tick every second while displaying a live 6-digit TOTP code.
  useEffect(() => {
    if (!open || !activeSeed) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [open, activeSeed]);

  const totp = useMemo(() => {
    if (!activeSeed) return null;
    try {
      return generateTotp(activeSeed, nowMs);
    } catch {
      return null;
    }
  }, [activeSeed, nowMs]);

  const statusMut = useMutation({
    mutationFn: async () => {
      const creds = await getAccountCredentials(accountId);
      return api.iamRootMfaStatus(creds);
    },
    onSuccess: (data) => {
      setStatusData(data);
      if (data.has_mfa && !activeSeed) {
        setNeedsManualCode(true);
      }
      setError(null);
    },
    onError: (err) => {
      setError(
        err instanceof ApiError
          ? err.message
          : (err as Error).message || '查询 MFA 状态失败',
      );
    },
  });

  const setupMut = useMutation({
    mutationFn: async () => {
      const creds = await getAccountCredentials(accountId);
      let codeToSend: string | undefined;
      if (activeSeed) {
        // Auto-compute current 6-digit code from stored Base32 seed
        codeToSend = generateTotp(activeSeed, Date.now()).code;
      } else {
        const cleaned = manualMfaCode.trim().replace(/\s+/g, '');
        if (cleaned) {
          if (!/^\d{6}$/.test(cleaned)) {
            throw new Error('当前 MFA 验证码格式应为 6 位数字');
          }
          codeToSend = cleaned;
        }
      }
      return api.iamRootMfaSetup(creds, true, codeToSend);
    },
    onSuccess: async (data) => {
      const seed = data.secret_seed.trim();
      setNewSeed(seed);
      setCardSeed(seed);
      setManualMfaCode('');
      setNeedsManualCode(false);
      setStatusData(null);
      setError(null);
      try {
        await updateAccount(accountId, { mfaSecret: seed });
        await qc.invalidateQueries({ queryKey: ['accounts'] });
      } catch (saveErr) {
        toast.error(
          `MFA 已生效，但写入账号卡片失败: ${(saveErr as Error).message}`,
        );
        return;
      }
      toast.success(
        data.had_existing_mfa
          ? 'Root MFA 已重置并写入卡片'
          : 'Root MFA 已新建并写入卡片',
      );
    },
    onError: (err) => {
      const msg =
        err instanceof ApiError
          ? err.message
          : (err as Error).message || '设置 / 重置 MFA 失败';
      if (!activeSeed && (msg.includes('6 位') || msg.includes('已绑定 MFA'))) {
        setNeedsManualCode(true);
      }
      setError(msg);
    },
  });

  async function handleCopy(text: string, field: 'code' | 'seed') {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      setTimeout(() => setCopiedField(null), 1500);
      toast.success('已复制到剪贴板', { duration: 1500 });
    } catch {
      toast.error('剪贴板不可用，请手动复制');
    }
  }

  const busy = loadingCreds || statusMut.isPending || setupMut.isPending;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="MFA"
      description={accountAlias}
      size="sm"
    >
      <div className="space-y-3.5">
        {loadingCreds && (
          <div className="flex items-center justify-center gap-2 py-6 text-xs text-[var(--color-fg-muted)]">
            <Loader2 size={14} className="animate-spin" />
            <span>正在读取账号信息…</span>
          </div>
        )}

        {/* Saved Base32 seed exists -> immediately display 6-digit TOTP + bottom-right Reset MFA button */}
        {!loadingCreds && activeSeed && totp && (
          <div className="rounded-xl border border-[var(--color-border-glass)] bg-white/[0.03] p-4">
            <div className="flex items-center justify-between text-[11px] text-[var(--color-fg-muted)]">
              <span>当前动态验证码 (TOTP)</span>
              <span>{totp.remainingSeconds}s 后刷新</span>
            </div>

            <div className="mt-2.5 flex items-end justify-between gap-3">
              <button
                type="button"
                onClick={() => handleCopy(totp.code, 'code')}
                title="点击复制 6 位验证码"
                className="group flex items-center gap-2 text-left"
              >
                <span className="font-mono text-3xl font-bold tracking-[0.22em] text-[var(--color-fg-primary)] tabular-nums">
                  {totp.code}
                </span>
                <span className="text-[var(--color-fg-muted)] group-hover:text-[var(--color-accent-300)]">
                  {copiedField === 'code' ? (
                    <Check size={15} className="text-emerald-400" />
                  ) : (
                    <Copy size={14} />
                  )}
                </span>
              </button>

              <Button
                type="button"
                size="sm"
                onClick={() => setupMut.mutate()}
                loading={setupMut.isPending}
                disabled={busy}
                leadingIcon={
                  !setupMut.isPending ? <RefreshCw size={12} /> : undefined
                }
              >
                {setupMut.isPending ? '重置中…' : '重置 MFA'}
              </Button>
            </div>
          </div>
        )}

        {/* Newly created/reset MFA -> display ONLY Base32 secret seed (and it has been saved to the card) */}
        {!loadingCreds && newSeed && (
          <div className="space-y-2 rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-3.5 text-xs">
            <div className="flex items-center justify-between text-[11px] text-emerald-300">
              <span className="font-medium">Base32 密钥种子（已写入账号卡片）</span>
              <button
                type="button"
                onClick={() => handleCopy(newSeed, 'seed')}
                className="inline-flex items-center gap-1 text-[var(--color-accent-300)] hover:underline"
              >
                {copiedField === 'seed' ? <Check size={12} /> : <Copy size={12} />}
                {copiedField === 'seed' ? '已复制' : '复制'}
              </button>
            </div>
            <div className="break-all rounded bg-[var(--color-bg-base)] px-2.5 py-2 font-mono text-xs text-[var(--color-fg-primary)] select-all">
              {newSeed}
            </div>
          </div>
        )}

        {/* No saved Base32 seed yet -> create / reset using current card's Root AK/SK */}
        {!loadingCreds && !activeSeed && (
          <>
            <p className="rounded-lg bg-white/[0.03] p-3 text-xs leading-relaxed text-[var(--color-fg-secondary)]">
              当前卡片尚未填写 MFA 密钥种子。将直接使用当前卡片的 Root 密钥：无 MFA 时自动新建并写入卡片；若已有 MFA，需填入当前 6 位验证码完成重置。
            </p>

            {needsManualCode && (
              <Input
                label="当前 6 位 MFA 验证码"
                name="current_mfa_code"
                value={manualMfaCode}
                onChange={(e) => setManualMfaCode(e.target.value)}
                placeholder="输入当前 6 位数字验证码"
                inputMode="numeric"
                maxLength={6}
                autoComplete="one-time-code"
                disabled={busy}
                leadingIcon={<ShieldCheck size={14} />}
              />
            )}

            {statusData && (
              <div className="flex items-center justify-between rounded-lg border border-[var(--color-border-glass)] bg-white/[0.02] px-3 py-2 text-xs">
                <span className="text-[var(--color-fg-muted)]">
                  账号 <span className="font-mono text-[var(--color-fg-primary)]">{statusData.account_id}</span>
                </span>
                <span
                  className={
                    statusData.has_mfa
                      ? 'rounded bg-amber-500/15 px-1.5 py-0.5 text-amber-300'
                      : 'rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-300'
                  }
                >
                  {statusData.has_mfa
                    ? `已绑定 ${statusData.devices.length} 个 MFA`
                    : '未绑定 MFA'}
                </span>
              </div>
            )}
          </>
        )}

        {error && (
          <div className="flex items-start gap-2 rounded-lg border border-[var(--color-status-error)]/40 bg-[var(--color-status-error)]/10 p-3 text-xs text-[var(--color-status-error)]">
            <AlertCircle size={14} className="mt-0.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            关闭
          </Button>
          {!loadingCreds && !activeSeed && (
            <>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => statusMut.mutate()}
                loading={statusMut.isPending}
                disabled={busy}
                leadingIcon={!statusMut.isPending ? <RefreshCw size={13} /> : undefined}
              >
                检测状态
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => setupMut.mutate()}
                loading={setupMut.isPending}
                disabled={busy}
                leadingIcon={
                  !setupMut.isPending ? <ShieldCheck size={13} /> : undefined
                }
              >
                {setupMut.isPending
                  ? '处理中…'
                  : statusData?.has_mfa || needsManualCode
                    ? '重置 MFA'
                    : '新建 MFA'}
              </Button>
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}
