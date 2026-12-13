/**
 * 右側抽屜的版本列表：命名版本置頂，其後為未命名版本。
 */

import type { VersionSource, VersionSummary } from './types';

interface Props {
  versions: VersionSummary[];
  selectedId: number | null;
  /** 已載入過詳情的版本是否有遺失素材（seq → 有無） */
  missingById: Record<number, boolean>;
  summaries: Record<number, string>;
  busyId: number | null;
  onSelect(id: number): void;
  onRename(v: VersionSummary): void;
  onUnname(v: VersionSummary): void;
  onSetBase(v: VersionSummary): void;
}

export const SOURCE_LABELS: Record<VersionSource, string> = {
  editor: '編輯器',
  patch: '設定變更',
  sync: '同步',
  restore: '復原',
  'flag-rename': '旗標更名',
  manual: '手動保存',
  'pre-restore': '復原前自動保存',
  baseline: '基準',
};

export function sourceLabel(source: string): string {
  return (SOURCE_LABELS as Record<string, string>)[source] ?? source;
}

export function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function orderVersions(list: VersionSummary[]): {
  named: VersionSummary[];
  unnamed: VersionSummary[];
} {
  const bySeqDesc = (a: VersionSummary, b: VersionSummary) => b.seq - a.seq;
  // Base 永遠置頂，其餘命名版本依 seq 降冪
  const baseFirst = (a: VersionSummary, b: VersionSummary) =>
    Number(b.isBase) - Number(a.isBase) || bySeqDesc(a, b);
  return {
    named: list.filter((v) => v.name).sort(baseFirst),
    unnamed: list.filter((v) => !v.name).sort(bySeqDesc),
  };
}

export default function VersionList({
  versions,
  selectedId,
  missingById,
  summaries,
  busyId,
  onSelect,
  onRename,
  onUnname,
  onSetBase,
}: Props) {
  const { named, unnamed } = orderVersions(versions);

  const renderItem = (v: VersionSummary) => (
    <li key={v.id}>
      <div className={`vh-item${selectedId === v.id ? ' is-selected' : ''}`}>
        <button
          type="button"
          className="vh-item-main"
          onClick={() => onSelect(v.id)}
          aria-pressed={selectedId === v.id}
        >
          <div className="vh-item-top">
            <strong>#{v.seq}</strong>
            {v.isBase && (
              <span className="vh-pill vh-pill--base" title="這一頁的基準版本">
                BASE
              </span>
            )}
            {v.isCurrent && <span className="vh-pill">目前</span>}
            {(missingById[v.id] || v.hasMissingAssets) && (
              <span
                className="vh-warn-dot"
                title="含有已遺失的素材"
                aria-label="含有已遺失的素材"
              />
            )}
            <span className="vh-item-time">
              {formatTime(v.updatedAt || v.createdAt)}
            </span>
          </div>
          {v.name && <div className="vh-item-name">{v.name}</div>}
          <div className="vh-item-meta">
            {sourceLabel(v.source)}
            {v.actor ? ` · ${v.actor}` : ''}
            {v.note ? ` · ${v.note}` : ''}
          </div>
          {summaries[v.id] && (
            <div className="vh-item-summary">{summaries[v.id]}</div>
          )}
        </button>
        <div className="vh-item-actions">
          {v.name ? (
            <>
              <button
                type="button"
                className="vh-link"
                disabled={busyId === v.id}
                onClick={() => onRename(v)}
              >
                改名
              </button>
              {v.isBase ? (
                <span
                  className="vh-link-note"
                  title="要取消命名，請先把其他命名版本設為 Base"
                >
                  Base 不可取消命名
                </span>
              ) : (
                <>
                  <button
                    type="button"
                    className="vh-link"
                    disabled={busyId === v.id}
                    onClick={() => onSetBase(v)}
                  >
                    設為 Base
                  </button>
                  <button
                    type="button"
                    className="vh-link"
                    disabled={busyId === v.id}
                    onClick={() => onUnname(v)}
                  >
                    取消命名
                  </button>
                </>
              )}
            </>
          ) : (
            <button
              type="button"
              className="vh-link"
              disabled={busyId === v.id}
              onClick={() => onRename(v)}
            >
              命名
            </button>
          )}
          {!v.name && (
            <button
              type="button"
              className="vh-link"
              disabled={busyId === v.id}
              onClick={() => onSetBase(v)}
            >
              設為 Base
            </button>
          )}
        </div>
      </div>
    </li>
  );

  return (
    <div className="vh-list">
      {named.length > 0 && (
        <>
          <div className="vh-list-title">已命名（不會被淘汰）</div>
          <ul>{named.map(renderItem)}</ul>
        </>
      )}
      <div className="vh-list-title">最近版本</div>
      {unnamed.length === 0 ? (
        <div className="vh-muted">還沒有未命名的版本。</div>
      ) : (
        <ul>{unnamed.map(renderItem)}</ul>
      )}
    </div>
  );
}
