/**
 * 復原前的遺失素材清單，以及「重新接上」的替代素材挑選。
 * 不改編輯器狀態：選定結果只產生 assetRemap 隨復原請求送出。
 */

import { useEffect, useState } from 'react';

import { assetOrigin } from '../editorHost';
import type { MissingAssetGroup, MissingAssetType } from './assetStatus';

interface PickerItem {
  key: string;
  contentType: string;
  originalName?: string;
}

const TYPE_LABEL: Record<MissingAssetType, string> = {
  image: '圖片',
  audio: '音訊',
  file: '檔案',
};

function toUrl(key: string): string {
  return `${assetOrigin()}/api/assets/${key.split('/').map(encodeURIComponent).join('/')}`;
}

function matchesType(item: PickerItem, type: MissingAssetType): boolean {
  if (type === 'image')
    return (
      item.contentType?.startsWith('image/') || item.key.startsWith('images/')
    );
  if (type === 'audio')
    return (
      item.contentType?.startsWith('audio/') || item.key.startsWith('audio/')
    );
  return item.key.startsWith('files/');
}

const PICKER_PAGE_SIZE = 100;
const TYPE_PREFIX: Record<MissingAssetType, string> = {
  image: 'images/',
  audio: 'audio/',
  file: 'files/',
};

interface PickerPage {
  items: PickerItem[];
  cursor?: string;
  hasMore: boolean;
}

/** 媒體庫 API（`/api/assets`）支援 prefix／limit／cursor，沒有關鍵字搜尋，因此用分頁載入 */
async function fetchPickerPage(
  type: MissingAssetType,
  cursor?: string
): Promise<PickerPage> {
  const qs = new URLSearchParams({
    prefix: TYPE_PREFIX[type],
    limit: String(PICKER_PAGE_SIZE),
  });
  if (cursor) qs.set('cursor', cursor);
  const res = await fetch(`/api/assets?${qs.toString()}`);
  const json = (await res.json()) as {
    ok?: boolean;
    data?: { items?: PickerItem[]; cursor?: string; hasMore?: boolean };
  };
  if (!res.ok || !json.ok) throw new Error('assets');
  return {
    items: (json.data?.items ?? []).filter((i) => matchesType(i, type)),
    cursor: json.data?.cursor,
    hasMore: json.data?.hasMore === true && !!json.data?.cursor,
  };
}

function AssetPickerDialog({
  type,
  onPick,
  onClose,
}: {
  type: MissingAssetType;
  onPick(key: string): void;
  onClose(): void;
}) {
  const [items, setItems] = useState<PickerItem[]>([]);
  const [page, setPage] = useState<{ cursor?: string; hasMore: boolean }>({
    hasMore: false,
  });
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [failed, setFailed] = useState(false);

  const load = (cursor?: string) => {
    setLoading(true);
    setFailed(false);
    fetchPickerPage(type, cursor)
      .then((p) => {
        setItems((prev) => (cursor ? [...prev, ...p.items] : p.items));
        setPage({ cursor: p.cursor, hasMore: p.hasMore });
      })
      .catch(() => setFailed(true))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
    // 只在素材類型改變時重載第一頁
  }, [type]);

  const shown = items.filter((i) =>
    (i.originalName || i.key).toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div
      className="ned-modal-backdrop vh-modal-backdrop--top"
      onClick={onClose}
    >
      <div
        className="ned-modal-card vh-modal vh-picker"
        role="dialog"
        aria-label={`選擇替代${TYPE_LABEL[type]}`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ned-modal-header">
          <h3 className="ned-modal-title">選擇替代{TYPE_LABEL[type]}</h3>
          <input
            className="ned-media-picker-search"
            placeholder="篩選已載入的檔名…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <button type="button" className="ned-btn-ghost" onClick={onClose}>
            關閉
          </button>
        </div>
        <div className="vh-picker-body">
          {failed && <div className="vh-error">媒體庫載入失敗。</div>}
          {!failed && loading && items.length === 0 && (
            <div className="vh-muted">載入中…</div>
          )}
          {!loading && !failed && shown.length === 0 && (
            <div className="vh-muted">
              {items.length === 0
                ? `媒體庫中沒有${TYPE_LABEL[type]}。`
                : page.hasMore
                  ? '已載入的項目中沒有符合的，可載入更多後再找。'
                  : '沒有符合的項目。'}
            </div>
          )}
          <div className="vh-picker-grid">
            {shown.map((item) => (
              <button
                key={item.key}
                type="button"
                className="vh-picker-item"
                onClick={() => onPick(item.key)}
              >
                {type === 'image' ? (
                  <img src={toUrl(item.key)} alt="" loading="lazy" />
                ) : (
                  <span className="vh-picker-icon">
                    {type === 'audio' ? '♪' : '▤'}
                  </span>
                )}
                <span className="vh-picker-name">
                  {item.originalName || item.key.split('/').pop()}
                </span>
              </button>
            ))}
          </div>
          {page.hasMore && (
            <div className="vh-picker-more">
              <button
                type="button"
                className="ned-btn-ghost"
                disabled={loading}
                onClick={() => load(page.cursor)}
              >
                {loading ? '載入中…' : '載入更多'}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

interface Props {
  groups: MissingAssetGroup[];
  selections: Record<string, string | null | undefined>;
  onChange(oldKey: string, newKey: string | null): void;
}

export default function AssetRelinkList({
  groups,
  selections,
  onChange,
}: Props) {
  const [pickingFor, setPickingFor] = useState<MissingAssetGroup | null>(null);

  return (
    <>
      <ul className="vh-missing-list">
        {groups.map((g) => {
          const chosen = selections[g.key];
          return (
            <li key={g.key}>
              <div>
                <strong>{g.description || TYPE_LABEL[g.type]}</strong>
                <code className="vh-key">{g.key}</code>
                {g.deletedAt && (
                  <em className="vh-muted">
                    {' '}
                    已於 {g.deletedAt.slice(0, 10)} 刪除
                  </em>
                )}
              </div>
              <div className="vh-relink-row">
                {chosen ? (
                  <>
                    <span>
                      改接到 <code className="vh-key">{chosen}</code>
                    </span>
                    <button
                      type="button"
                      className="vh-link"
                      onClick={() => onChange(g.key, null)}
                    >
                      清除
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="ned-btn-ghost"
                    onClick={() => setPickingFor(g)}
                  >
                    選擇替代素材
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {pickingFor && (
        <AssetPickerDialog
          type={pickingFor.type}
          onClose={() => setPickingFor(null)}
          onPick={(key) => {
            onChange(pickingFor.key, key);
            setPickingFor(null);
          }}
        />
      )}
    </>
  );
}
