/** 通知項目的勾選與顯示文字 */
import { useState } from 'react';

import type { Candidate, CandidateList, CampaignItem } from './mailApi';
import { flagLabels, LIMITS, selectChanged, type DraftForm } from './mailLogic';

interface Row {
  pageId: string;
  title: string;
  changed: boolean;
  flags: string[];
  available: boolean;
  missing: boolean;
}

const fromCandidate = (c: Candidate): Row => ({
  pageId: c.pageId,
  title: c.title,
  changed: c.changed,
  flags: flagLabels(c.flags),
  available: true,
  missing: false,
});

export default function ItemPicker({
  candidates,
  failed,
  savedItems,
  form,
  unavailable,
  onChange,
}: {
  candidates: CandidateList | null;
  failed: boolean;
  /** 草稿已存的項目；不在候選清單裡的仍要列出 */
  savedItems: CampaignItem[];
  form: DraftForm;
  unavailable: string[];
  onChange: (items: DraftForm['items']) => void;
}) {
  const [notice, setNotice] = useState('');
  const all = candidates
    ? [...candidates.announcements, ...candidates.content]
    : [];
  const listed = new Set(all.map((c) => c.pageId));
  const others = savedItems.filter((item) => !listed.has(item.pageId));
  const groups: Array<{ title: string; rows: Row[] }> = [
    {
      title: '更新公告',
      rows: (candidates?.announcements ?? []).map(fromCandidate),
    },
    {
      title: '有變動的內容',
      rows: (candidates?.content ?? []).map(fromCandidate),
    },
    {
      title: '其他已選項目',
      rows: others.map((item) => ({
        pageId: item.pageId,
        title: item.title ?? item.label,
        changed: false,
        flags: flagLabels(item.flags),
        available: item.available,
        missing: item.title === null,
      })),
    },
  ];

  const toggle = (pageId: string, checked: boolean) =>
    onChange(
      checked
        ? [...form.items, { pageId, label: '' }]
        : form.items.filter((item) => item.pageId !== pageId)
    );

  const setLabel = (pageId: string, label: string) =>
    onChange(
      form.items.map((item) =>
        item.pageId === pageId ? { ...item, label } : item
      )
    );

  const selectAll = () => {
    const { items, added, skipped } = selectChanged(form, all);
    onChange(items);
    setNotice(
      `已加入 ${added} 項${skipped ? `，${skipped} 項帶有標記未勾選` : ''}。`
    );
  };

  return (
    <fieldset className="mail-picker">
      <legend>
        通知項目（已選 {form.items.length}／{LIMITS.items}，信中依勾選順序排列）
      </legend>
      <div className="vis-actions">
        <button
          type="button"
          className="vis-btn"
          disabled={!candidates}
          onClick={selectAll}
        >
          全選上次之後有變動的項目
        </button>
        <span className="vis-muted" role="status">
          {notice}
        </span>
      </div>
      {groups.map(
        (group) =>
          (group.rows.length > 0 || group.title !== '其他已選項目') && (
            <section key={group.title} aria-label={group.title}>
              <h4>{group.title}</h4>
              {group.rows.length === 0 && (
                <p className="vis-muted">
                  {candidates
                    ? '沒有項目。'
                    : failed
                      ? '讀取失敗。'
                      : '讀取中…'}
                </p>
              )}
              <ul className="vis-list">
                {group.rows.map((row) => {
                  const picked = form.items.find(
                    (item) => item.pageId === row.pageId
                  );
                  const tooLong =
                    !!picked && picked.label.length > LIMITS.label;
                  const gone =
                    !row.available || unavailable.includes(row.pageId);
                  return (
                    <li key={row.pageId} className="mail-item">
                      <div className="vis-row-title">
                        <label className="mail-check">
                          <input
                            type="checkbox"
                            checked={!!picked}
                            onChange={(e) =>
                              toggle(row.pageId, e.target.checked)
                            }
                          />
                          {row.title}
                        </label>
                        {row.missing && (
                          <span className="vis-tag mail-tag--warn">
                            頁面已消失
                          </span>
                        )}
                        {row.changed && <span className="vis-tag">有變動</span>}
                        {row.flags.map((flag) => (
                          <span key={flag} className="vis-tag mail-tag--warn">
                            {flag}
                          </span>
                        ))}
                      </div>
                      {row.flags.length > 0 && (
                        <p className="mail-warn">
                          標題可能劇透，收件人點進去可能遇到登入牆或鎖定內容。
                        </p>
                      )}
                      {gone && (
                        <p className="mail-warn">
                          這個頁面已無法寄出，請取消勾選後儲存。
                        </p>
                      )}
                      {picked && (
                        <label className="mail-field">
                          <span>「{row.title}」的顯示文字</span>
                          <input
                            type="text"
                            value={picked.label}
                            placeholder={row.title}
                            aria-invalid={tooLong}
                            aria-describedby={
                              tooLong ? `mail-label-${row.pageId}` : undefined
                            }
                            onChange={(e) =>
                              setLabel(row.pageId, e.target.value)
                            }
                          />
                        </label>
                      )}
                      {picked && tooLong && (
                        <p
                          id={`mail-label-${row.pageId}`}
                          className="mail-warn"
                        >
                          超過 {LIMITS.label} 字（目前 {picked.label.length}）
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          )
      )}
    </fieldset>
  );
}
