/** 後台「公開設定」頁 */
import { useState } from 'react';

import ConceptsPanel from './ConceptsPanel';
import PagesPanel from './PagesPanel';
import PreviewPanel from './PreviewPanel';
import RestrictionPanel from './RestrictionPanel';
import './Visibility.css';

const TABS = [
  { id: 'pages', label: '頁面公開', Panel: PagesPanel },
  { id: 'concepts', label: '看不到的條目', Panel: ConceptsPanel },
  { id: 'preview', label: '訪客預覽', Panel: PreviewPanel },
  { id: 'switch', label: '啟用開關', Panel: RestrictionPanel },
] as const;

export default function VisibilityManager() {
  const [tab, setTab] = useState<string>(() => {
    const wanted = new URLSearchParams(window.location.search).get('tab');
    return TABS.some((t) => t.id === wanted) ? wanted! : TABS[0].id;
  });
  const { Panel } = TABS.find((t) => t.id === tab)!;

  return (
    <div className="vis">
      <div className="vis-tabs" role="tablist">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            className={`vis-tab${tab === t.id ? ' active' : ''}`}
            onClick={() => setTab(t.id)}
          >
            {t.label}
          </button>
        ))}
      </div>
      <Panel />
    </div>
  );
}
