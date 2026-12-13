/**
 * 中央唯讀比較區：依 adapter 產生的 DiffSection 渲染。
 * richtext 區段交給 RichTextDiffView；其餘 entries 以前後值並排。
 */

import { useMemo } from 'react';

import { buildMissingMap } from './assetStatus';
import RichTextDiffView, { RichTextPreview } from './RichTextDiffView';
import type {
  DiffEntry,
  DiffSection,
  PageSnapshot,
  VersionDetail,
  ZoneVersionAdapter,
} from './types';

interface Props {
  detail: VersionDetail;
  /** 比對基準（現況或另一個版本）；null 代表載入中 */
  base: PageSnapshot | null;
  baseLabel: string;
  adapter: ZoneVersionAdapter;
}

function show(v: unknown): string {
  if (v === undefined) return '（無）';
  if (typeof v === 'string') return v === '' ? '（空字串）' : v;
  return JSON.stringify(v);
}

function EntryRow({
  entry,
  missingKeys,
}: {
  entry: DiffEntry;
  missingKeys: Set<string>;
}) {
  if (entry.kind === 'moved') {
    return (
      <div className="vh-entry vh-entry--moved">
        <span className="vh-tag">移動</span> {entry.label}：{entry.from + 1} →{' '}
        {entry.to + 1}
      </div>
    );
  }
  const badge = (v: unknown) =>
    typeof v === 'string' && missingKeys.has(v) ? (
      <span className="vh-missing">素材已失去</span>
    ) : null;
  if (entry.kind === 'changed') {
    return (
      <div className="vh-entry">
        <div className="vh-entry-label">
          <span className="vh-tag">修改</span> {entry.label}
        </div>
        <div className="vh-pair">
          <div className="vh-del">
            <code>{show(entry.before)}</code>
            {badge(entry.before)}
          </div>
          <div className="vh-add">
            <code>{show(entry.after)}</code>
            {badge(entry.after)}
          </div>
        </div>
      </div>
    );
  }
  const added = entry.kind === 'added';
  return (
    <div className={`vh-entry ${added ? 'vh-add' : 'vh-del'}`}>
      <span className="vh-tag">{added ? '新增' : '刪除'}</span> {entry.label}：
      <code>{show(entry.value)}</code>
      {badge(entry.value)}
    </div>
  );
}

export default function VersionCompareView({
  detail,
  base,
  baseLabel,
  adapter,
}: Props) {
  const missing = useMemo(
    () => buildMissingMap(detail.assets),
    [detail.assets]
  );
  const missingKeys = useMemo(() => new Set(missing.keys()), [missing]);

  const sections: DiffSection[] | null = useMemo(
    () => (base ? adapter.diff(detail.snapshot, base) : null),
    [adapter, detail.snapshot, base]
  );

  if (!base || !sections) return <div className="vh-muted">載入比較基準…</div>;

  return (
    <div className="vh-compare">
      <div className="vh-legend">
        <span>
          比較：版本 #{detail.seq} → {baseLabel}
        </span>
        <span className="vh-legend-key">
          <i className="vh-del" /> 該版有、{baseLabel}沒有
          <i className="vh-add" /> {baseLabel}新增
        </span>
      </div>
      {sections.length === 0 && (
        <div className="vh-muted">與{baseLabel}沒有差異。</div>
      )}
      {sections.map((s) => (
        <section key={s.id} className="vh-section">
          <h3 className="vh-section-title">{s.label}</h3>
          {s.richtext ? (
            detail.isCurrent && s.richtext.before === s.richtext.after ? (
              <RichTextPreview html={s.richtext.before} missing={missing} />
            ) : (
              <RichTextDiffView
                before={s.richtext.before}
                after={s.richtext.after}
                missing={missing}
              />
            )
          ) : (
            s.entries.map((e, i) => (
              <EntryRow
                key={`${e.path}-${i}`}
                entry={e}
                missingKeys={missingKeys}
              />
            ))
          )}
        </section>
      ))}
    </div>
  );
}
