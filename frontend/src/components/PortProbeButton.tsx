/**
 * Compact TCP port probe button (tests port 22 / custom port from the panel host).
 */

import { useState } from 'react';
import { Loader2, Wifi } from 'lucide-react';
import { probeTcp } from '@/lib/deployer';

export function PortProbeButton({ ip, defaultPort = 22 }: { ip: string; defaultPort?: number }) {
  const [probing, setProbing] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; latencyMs: number; error?: string } | null>(null);

  async function run() {
    if (probing) return;
    setProbing(true);
    try {
      const r = await probeTcp(ip, defaultPort);
      setResult({ ok: r.ok, latencyMs: r.latencyMs, error: r.error });
    } catch (e) {
      setResult({ ok: false, latencyMs: 0, error: (e as Error).message });
    } finally {
      setProbing(false);
    }
  }

  return (
    <button
      type="button"
      onClick={run}
      disabled={probing}
      title={
        result
          ? result.ok
            ? `端口 ${defaultPort} 连通 (${result.latencyMs}ms)`
            : `端口 ${defaultPort} 不通: ${result.error}`
          : `检测端口 ${defaultPort} 连通性`
      }
      className={
        result
          ? result.ok
            ? 'inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] tabular-nums text-emerald-400'
            : 'inline-flex items-center gap-0.5 rounded bg-red-500/15 px-1.5 py-0.5 text-[10px] text-red-400'
          : 'inline-flex items-center gap-0.5 rounded bg-white/5 px-1.5 py-0.5 text-[10px] text-[var(--color-fg-muted)] hover:bg-white/10 hover:text-[var(--color-fg-primary)]'
      }
    >
      {probing ? (
        <Loader2 size={10} className="animate-spin" />
      ) : (
        <Wifi size={10} />
      )}
      {result ? (result.ok ? `${result.latencyMs}ms` : '不通') : `:${defaultPort}`}
    </button>
  );
}
