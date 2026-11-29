/**
 * Identity / account-type badges shared by AccountCard and AccountTable.
 * Styled after Naive UI small borderless tags for crisp alignment.
 */

import { type AccountRecord } from '@/lib/db';

const TAG_BASE =
  'inline-flex h-5 items-center rounded px-1.5 text-[11px] font-medium leading-none select-none';

export function AccountBadges({ account }: { account: AccountRecord }) {
  const v = account.verified;
  const isBuilderId =
    !!account.isBuilderId ||
    !!v?.isBuilderId ||
    !!v?.arn?.includes('AWSReservedSSO_') ||
    !!v?.akPrefix?.startsWith('ASIA');
  const isOrg = !!account.isOrg || !!v?.isOrgMember;
  const isIam = !!v && !v.isRoot && v.arn.includes(':user/');
  const isRoot = !!v?.isRoot;

  if (!isBuilderId && !isOrg && !isIam && !isRoot) return null;

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {isBuilderId && (
        <span
          title="新版 BUILDER ID 账号"
          className={`${TAG_BASE} bg-sky-500/15 text-sky-300`}
        >
          BUILDER ID
        </span>
      )}
      {isOrg && (
        <span
          title="组织子号"
          className={`${TAG_BASE} bg-amber-500/15 text-amber-300`}
        >
          ORG
        </span>
      )}
      {isIam && (
        <span
          title="IAM 子用户密钥"
          className={`${TAG_BASE} bg-emerald-500/15 text-emerald-300`}
        >
          IAM
        </span>
      )}
      {isRoot && (
        <span
          title="Root 根账号密钥"
          className={`${TAG_BASE} bg-purple-500/15 text-purple-300`}
        >
          ROOT
        </span>
      )}
    </span>
  );
}
