/**
 * Root virtual MFA setup / reset modal.
 *
 * Uses Root AK/SK in memory only (never persisted to accounts.json or
 * localStorage) to inspect current Root MFA bindings and either create a new
 * virtual MFA device (no MFA bound yet, AK/SK only) or deactivate existing ones
 * using the current 6-digit MFA code and bind a new one.
 * QR codes are rendered locally via `qrcode` so the Base32 seed never leaves
 * the browser except to the user's own Lambda backend.
 */

import { useEffect, useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import QRCode from 'qrcode';
import {
  AlertCircle,
  Check,
  Copy,
  Eye,
  EyeOff,
  Info,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { Modal } from './ui/Modal';
import { Button } from './ui/Button';
import { Input } from './ui/Input';
import {
  api,
  ApiError,
  type RootMfaSetupData,
  type RootMfaStatusData,
} from '@/lib/api';
import { getAccountCredentials, type AccountCredentials } from '@/lib/vault';
import { toast } from '@/lib/toast';

interface Props {
  open: boolean;
  onClose: () => void;
  accountId: string;
  accountAlias: string;
  isRootAccount: boolean;
}

export function RootMfaModal({
  open,
  onClose,
  accountId,
  accountAlias,
  isRootAccount,
}: Props) {
  const [useCardCreds, setUseCardCreds] = useState(isRootAccount);
  const [accessKey, setAccessKey] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [mfaCode, setMfaCode] = useState('');

  const [statusData, setStatusData] = useState<RootMfaStatusData | null>(null);
  const [setupResult, setSetupResult] = useState<RootMfaSetupData | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<'seed' | 'uri' | null>(null);

  // Zero-persistence: wipe all sensitive inputs and seeds whenever modal opens/closes.
  useEffect(() => {
    setUseCardCreds(isRootAccount);
    setAccessKey('');
    setSecretKey('');
    setShowSecret(false);
    setMfaCode('');
    setStatusData(null);
    setSetupResult(null);
    setQrDataUrl(null);
    setError(null);
    setCopiedField(null);
  }, [open, accountId, isRootAccount]);

  async function resolveRootCreds(): Promise<AccountCredentials> {
    if (useCardCreds && isRootAccount) {
      return getAccountCredentials(accountId);
    }
    const ak = accessKey.trim();
    const sk = secretKey.trim();
    if (!ak || !sk) {
      throw new Error('请填写 Root 账号的 Access Key 和 Secret Key');
    }
    if (!ak.startsWith('AKIA') && !ak.startsWith('ASIA')) {
      throw new Error('Access Key 格式不正确（应以 AKIA 开头）');
    }
    return { accessKey: ak, secretKey: sk };
  }

  const statusMut = useMutation({
    mutationFn: async () => {
      const creds = await resolveRootCreds();
      return api.iamRootMfaStatus(creds);
    },
    onSuccess: (data) => {
      setStatusData(data);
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
      const creds = await resolveRootCreds();
      const code = mfaCode.trim().replace(/\s+/g, '');
      if (code && !/^\d{6}$/.test(code)) {
        throw new Error('当前 MFA 验证码格式应为 6 位数字');
      }
      return api.iamRootMfaSetup(creds, true, code || undefined);
    },
    onSuccess: async (data) => {
      setSetupResult(data);
      setMfaCode('');
      setStatusData({
        account_id: data.account_id,
        arn: `arn:aws:iam::${data.account_id}:root`,
        has_mfa: true,
        devices: [
          {
            serial_number: data.serial_number,
            enable_date: new Date().toISOString(),
            is_virtual: true,
          },
        ],
      });
      setError(null);
      try {
        const url = await QRCode.toDataURL(data.otpauth_uri, {
          width: 200,
          margin: 2,
          errorCorrectionLevel: 'M',
        });
        setQrDataUrl(url);
      } catch {
        setQrDataUrl(null);
      }
      toast.success(data.had_existing_mfa ? 'Root MFA 已重置' : 'Root MFA 已创建');
    },
    onError: (err) => {
      setError(
        err instanceof ApiError
          ? err.message
          : (err as Error).message || '设置 / 重置 MFA 失败',
      );
    },
  });

  async function handleCopy(text: string, field: 'seed' | 'uri') {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      setTimeout(() => setCopiedField(null), 1500);
      toast.success('已复制到剪贴板', { duration: 1500 });
    } catch {
      toast.error('剪贴板不可用，请手动复制');
    }
  }

  const busy = statusMut.isPending || setupMut.isPending;

  const actionLabel = setupMut.isPending
    ? statusData?.has_mfa
      ? '重置中…'
      : '创建中…'
    : setupResult
      ? '重新重置 MFA'
      : statusData
        ? statusData.has_mfa
          ? '重置 MFA'
          : '新建 MFA'
        : '新建 / 重置 MFA';

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Root 虚拟 MFA 管理"
      description={accountAlias}
      size="md"
    >
      <div className="space-y-3.5">
        <div className="flex items-start gap-2 rounded-lg bg-white/[0.03] p-3 text-xs text-[var(--color-fg-secondary)]">
          <Info size={14} className="mt-0.5 shrink-0 text-[var(--color-accent-400)]" />
          <div className="space-y-1 leading-relaxed">
            <p>
              通过 AWS <strong className="text-[var(--color-fg-primary)]">Root 账号的 AK / SK</strong> 直接调用 IAM API：无 MFA 时可免验证直接新建并激活；若账号已绑定 MFA，需填入当前 6 位 MFA 验证码解绑旧设备后再绑定新设备。
            </p>
            <p className="text-[var(--color-fg-muted)]">
              输入的 Root AK/SK、验证码与生成的密钥仅在本次请求内存中流转，绝不写入本地配置或浏览器缓存。
            </p>
          </div>
        </div>

        {isRootAccount && (
          <div className="flex items-center gap-2 rounded-lg border border-[var(--color-border-glass)] bg-white/[0.02] p-1 text-xs">
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setUseCardCreds(true);
                setError(null);
              }}
              className={`flex-1 rounded-md px-2.5 py-1.5 font-medium transition ${
                useCardCreds
                  ? 'bg-[var(--color-accent-500)]/20 text-[var(--color-accent-300)]'
                  : 'text-[var(--color-fg-secondary)] hover:text-[var(--color-fg-primary)]'
              }`}
            >
              使用当前卡片 Root 密钥
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setUseCardCreds(false);
                setError(null);
              }}
              className={`flex-1 rounded-md px-2.5 py-1.5 font-medium transition ${
                !useCardCreds
                  ? 'bg-[var(--color-accent-500)]/20 text-[var(--color-accent-300)]'
                  : 'text-[var(--color-fg-secondary)] hover:text-[var(--color-fg-primary)]'
              }`}
            >
              手动输入 Root 密钥
            </button>
          </div>
        )}

        {(!isRootAccount || !useCardCreds) && (
          <div className="space-y-2.5">
            <Input
              label="Root Access Key"
              name="root_ak"
              value={accessKey}
              onChange={(e) => setAccessKey(e.target.value)}
              placeholder="AKIA..."
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              leadingIcon={<KeyRound size={14} />}
            />
            <Input
              label="Root Secret Key"
              name="root_sk"
              type={showSecret ? 'text' : 'password'}
              value={secretKey}
              onChange={(e) => setSecretKey(e.target.value)}
              placeholder="输入 Root 账号 Secret Access Key"
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              trailingSlot={
                <button
                  type="button"
                  onClick={() => setShowSecret((v) => !v)}
                  className="text-[var(--color-fg-muted)] hover:text-[var(--color-fg-primary)]"
                  aria-label={showSecret ? '隐藏 Secret Key' : '显示 Secret Key'}
                >
                  {showSecret ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              }
            />
          </div>
        )}

        <Input
          label="当前 MFA 验证码 (仅重置已有 MFA 时需要)"
          name="current_mfa_code"
          value={mfaCode}
          onChange={(e) => setMfaCode(e.target.value)}
          placeholder="无 MFA 留空即可；已有 MFA 请填 6 位数字"
          inputMode="numeric"
          maxLength={6}
          autoComplete="one-time-code"
          disabled={busy}
          leadingIcon={<ShieldCheck size={14} />}
        />

        {error && (
          <div className="flex items-start gap-2 rounded-lg border border-[var(--color-status-error)]/40 bg-[var(--color-status-error)]/10 p-3 text-xs text-[var(--color-status-error)]">
            <AlertCircle size={14} className="mt-0.5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {statusData && !setupResult && (
          <div className="space-y-2 rounded-lg border border-[var(--color-border-glass)] bg-white/[0.02] p-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-[var(--color-fg-muted)]">
                账号 ID: <span className="font-mono text-[var(--color-fg-primary)]">{statusData.account_id}</span>
              </span>
              <span
                className={
                  statusData.has_mfa
                    ? 'rounded bg-amber-500/15 px-1.5 py-0.5 font-medium text-amber-300'
                    : 'rounded bg-emerald-500/15 px-1.5 py-0.5 font-medium text-emerald-300'
                }
              >
                {statusData.has_mfa
                  ? `已绑定 ${statusData.devices.length} 个 MFA（重置需验证码）`
                  : '未绑定 MFA（可直接新建）'}
              </span>
            </div>
            {statusData.devices.length > 0 && (
              <ul className="space-y-1 pt-1 font-mono text-[11px] text-[var(--color-fg-secondary)]">
                {statusData.devices.map((d) => (
                  <li key={d.serial_number} className="break-all">
                    • {d.serial_number} ({d.is_virtual ? '虚拟 MFA' : '硬件 / Passkey'})
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {setupResult && (
          <div className="space-y-3 rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-3.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-medium text-emerald-300">
                <ShieldCheck size={15} />
                <span>
                  {setupResult.had_existing_mfa
                    ? `已重置 Root 虚拟 MFA（已解绑 ${setupResult.replaced_serials.length} 个旧设备）`
                    : '已新建并激活 Root 虚拟 MFA'}
                </span>
              </div>
              <span className="font-mono text-[11px] text-[var(--color-fg-muted)]">
                {setupResult.account_id}
              </span>
            </div>

            {qrDataUrl && (
              <div className="flex justify-center py-1">
                <div className="rounded-lg bg-white p-2 shadow-sm">
                  <img
                    src={qrDataUrl}
                    alt="AWS Root MFA QR Code"
                    className="size-44"
                  />
                </div>
              </div>
            )}

            <div className="space-y-2">
              <div>
                <div className="mb-1 flex items-center justify-between text-[11px] text-[var(--color-fg-muted)]">
                  <span>Base32 密钥种子（可手动导入验证器）</span>
                  <button
                    type="button"
                    onClick={() => handleCopy(setupResult.secret_seed, 'seed')}
                    className="inline-flex items-center gap-1 text-[var(--color-accent-300)] hover:underline"
                  >
                    {copiedField === 'seed' ? <Check size={12} /> : <Copy size={12} />}
                    {copiedField === 'seed' ? '已复制' : '复制密钥'}
                  </button>
                </div>
                <div className="break-all rounded bg-[var(--color-bg-base)] px-2.5 py-2 font-mono text-xs text-[var(--color-fg-primary)] select-all">
                  {setupResult.secret_seed}
                </div>
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between text-[11px] text-[var(--color-fg-muted)]">
                  <span>设备 SerialNumber</span>
                </div>
                <div className="break-all rounded bg-[var(--color-bg-base)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--color-fg-secondary)] select-all">
                  {setupResult.serial_number}
                </div>
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between text-[11px] text-[var(--color-fg-muted)]">
                  <span>otpauth URI</span>
                  <button
                    type="button"
                    onClick={() => handleCopy(setupResult.otpauth_uri, 'uri')}
                    className="inline-flex items-center gap-1 text-[var(--color-accent-300)] hover:underline"
                  >
                    {copiedField === 'uri' ? <Check size={12} /> : <Copy size={12} />}
                    {copiedField === 'uri' ? '已复制' : '复制 URI'}
                  </button>
                </div>
                <div className="break-all rounded bg-[var(--color-bg-base)] px-2.5 py-1.5 font-mono text-[10px] leading-relaxed text-[var(--color-fg-muted)] select-all">
                  {setupResult.otpauth_uri}
                </div>
              </div>
            </div>

            {setupResult.skipped_non_virtual.length > 0 && (
              <p className="text-[11px] text-amber-300">
                注：以下硬件/Passkey MFA 设备已解绑，但未调用虚拟设备删除：{setupResult.skipped_non_virtual.join(', ')}
              </p>
            )}

            <p className="text-[11px] text-amber-300/90">
              重要提示：密钥仅在当前页面内存中显示，关闭弹窗后将立即清除，请先扫码或复制保存到 1Password / Bitwarden / Google Authenticator。
            </p>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <Button type="button" variant="ghost" size="sm" onClick={onClose} disabled={busy}>
            关闭
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => statusMut.mutate()}
            loading={statusMut.isPending}
            disabled={busy}
            leadingIcon={!statusMut.isPending ? <RefreshCw size={13} /> : undefined}
          >
            检测 MFA 状态
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={() => setupMut.mutate()}
            loading={setupMut.isPending}
            disabled={busy}
            leadingIcon={
              setupMut.isPending ? (
                <Loader2 size={13} className="animate-spin" />
              ) : (
                <ShieldCheck size={13} />
              )
            }
          >
            {actionLabel}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
