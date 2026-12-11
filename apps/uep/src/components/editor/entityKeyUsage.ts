/**
 * entityKey 引用檢查 — 刪除 Concepts 條目前確認 key 是否仍被使用。
 *
 * 資料來源沿用 Keys 管理頁（KeysManager）的兩支 admin 端點：
 * - `/api/interlink/usage`：定義端（Concepts／Echoes／Visuals 以此 key 宣告的頁面）
 *   與錨點端（History 內以此 key 建立的標記與嵌入）
 * - `/api/flags/audit`：`{entityKey}:{stage}` revision 旗標的授予／要求頁面
 *
 * 兩者查的都是已存檔的資料；本頁自己的定義與旗標授予在刪除後一併消失，
 * 所以以 pageId 排除。
 */

import { API_BASE, apiFetch, getDialog } from './editorHelpers';

/** 訊息內最多列出幾筆引用來源 */
const MAX_LISTED = 5;

export interface EntityKeyRef {
  key: string;
  /** 引用類型，供訊息顯示 */
  source: string;
  title: string;
}

export interface EntityKeyUsage {
  refs: EntityKeyRef[];
  /** 任一端點查詢失敗：引用狀況無法確認 */
  failed: boolean;
}

interface UsageData {
  definitions: { area: string; pageId: string; pageTitle: string }[];
  anchors: {
    pageId: string;
    pageTitle: string;
    anchorKind: string;
    label: string | null;
  }[];
}

interface FlagRef {
  pageId: string;
  pageTitle: string;
}

interface FlagAuditRow {
  name: string;
  grantedBy: FlagRef[];
  requiredBy: FlagRef[];
}

const AREA_LABEL: Record<string, string> = {
  concepts: 'Concepts 其他頁定義',
  echoes: 'Echoes 綁定',
  visuals: 'Visuals 綁定',
};

/** 查詢一批 entityKey 的引用來源；查詢失敗不丟例外，改以 failed 標記 */
export async function findEntityKeyUsage(
  keys: string[],
  pageId?: string
): Promise<EntityKeyUsage> {
  const unique = [...new Set(keys.filter(Boolean))];
  if (unique.length === 0) return { refs: [], failed: false };

  const [usages, audit] = await Promise.all([
    Promise.all(
      unique.map((key) =>
        apiFetch<UsageData>(
          `${API_BASE}/api/interlink/usage?keyType=entity&key=${encodeURIComponent(key)}`
        )
      )
    ),
    apiFetch<{ flags: FlagAuditRow[] }>(`${API_BASE}/api/flags/audit`),
  ]);

  const refs: EntityKeyRef[] = [];
  let failed = !audit.ok || !Array.isArray(audit.data?.flags);

  unique.forEach((key, i) => {
    const res = usages[i];
    if (!res.ok || !res.data) {
      failed = true;
      return;
    }
    for (const def of res.data.definitions ?? []) {
      if (def.area === 'concepts' && def.pageId === pageId) continue;
      refs.push({
        key,
        source: AREA_LABEL[def.area] ?? def.area,
        title: def.pageTitle,
      });
    }
    for (const anchor of res.data.anchors ?? []) {
      refs.push({
        key,
        source: `History ${anchor.anchorKind}`,
        title: anchor.pageTitle,
      });
    }
    for (const flag of audit.data?.flags ?? []) {
      if (!flag.name.startsWith(`${key}:`)) continue;
      for (const ref of flag.requiredBy ?? []) {
        if (ref.pageId === pageId) continue;
        refs.push({
          key,
          source: `旗標 ${flag.name} 要求`,
          title: ref.pageTitle,
        });
      }
      for (const ref of flag.grantedBy ?? []) {
        if (ref.pageId === pageId) continue;
        refs.push({
          key,
          source: `旗標 ${flag.name} 授予`,
          title: ref.pageTitle,
        });
      }
    }
  });

  return { refs, failed };
}

/** 把引用檢查結果組成確認框附加訊息；沒有引用且查詢成功時回傳空字串 */
export function formatEntityKeyUsage(usage: EntityKeyUsage): string {
  const lines: string[] = [];
  if (usage.refs.length > 0) {
    lines.push(
      `\n⚠ 以下 entityKey 仍被引用（共 ${usage.refs.length} 筆），刪除後這些引用會失效：`
    );
    for (const ref of usage.refs.slice(0, MAX_LISTED)) {
      lines.push(`・${ref.key} ← ${ref.source}：${ref.title}`);
    }
    if (usage.refs.length > MAX_LISTED) {
      lines.push(`…另有 ${usage.refs.length - MAX_LISTED} 筆`);
    }
  }
  if (usage.failed) lines.push('\n（無法確認引用，請自行確認後再刪除）');
  return lines.join('\n');
}

/**
 * 刪除確認框：先檢查 keys 的引用，有引用時改為警告版（仍可確定刪除）。
 * 沒有 key 時不發查詢，直接走一般確認。
 */
export async function confirmDeleteWithKeyUsage(opts: {
  message: string;
  title: string;
  confirmText: string;
  keys: string[];
  pageId?: string;
}): Promise<boolean> {
  const keys = opts.keys.filter(Boolean);
  const usage =
    keys.length > 0
      ? await findEntityKeyUsage(keys, opts.pageId)
      : { refs: [], failed: false };
  const warned = usage.refs.length > 0 || usage.failed;
  return getDialog().confirm(opts.message + formatEntityKeyUsage(usage), {
    title: warned ? `${opts.title}（引用警告）` : opts.title,
    confirmText: opts.confirmText,
    cancelText: '取消',
  });
}
