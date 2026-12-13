/**
 * 復原確認。只在版本含遺失素材時使用（否則走 UepDialog.confirm）。
 * 三個選項：復原並重新接上（送 assetRemap）、仍然復原（保留原 key）、取消。
 */

import { useState } from 'react';

import AssetRelinkList from './AssetRelinkList';
import { buildAssetRemap, type MissingAssetGroup } from './assetStatus';
import type { VersionSummary } from './types';

interface Props {
  version: VersionSummary;
  missing: MissingAssetGroup[];
  busy: boolean;
  /** 復原請求失敗時的可讀訊息（例如 409） */
  error: string | null;
  onCancel(): void;
  onConfirm(assetRemap: Record<string, string>): void;
}

export default function RestoreDialog({
  version,
  missing,
  busy,
  error,
  onCancel,
  onConfirm,
}: Props) {
  const [selections, setSelections] = useState<Record<string, string | null>>(
    {}
  );
  const remap = buildAssetRemap(selections);
  const hasRemap = Object.keys(remap).length > 0;

  return (
    <div className="ned-modal-backdrop" onClick={busy ? undefined : onCancel}>
      <div
        className="ned-modal-card vh-modal"
        role="dialog"
        aria-label="復原版本"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="ned-modal-header">
          <h3 className="ned-modal-title">復原到版本 #{version.seq}？</h3>
        </div>
        <div className="vh-modal-body">
          <p>
            這個版本引用了 {missing.length}{' '}
            個已不存在的素材。可以替換成現有素材重新接上，
            或保留原路徑（日後以同路徑重新上傳會自動恢復）。
          </p>
          <AssetRelinkList
            groups={missing}
            selections={selections}
            onChange={(oldKey, newKey) =>
              setSelections((s) => ({ ...s, [oldKey]: newKey }))
            }
          />
          {error && (
            <div className="vh-error" role="alert">
              {error}
            </div>
          )}
        </div>
        <div className="vh-modal-foot">
          <button
            type="button"
            className="ned-btn-ghost"
            disabled={busy}
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="button"
            className="ned-btn-ghost"
            disabled={busy}
            onClick={() => onConfirm({})}
          >
            仍然復原
          </button>
          <button
            type="button"
            className="ned-btn-save is-dirty"
            disabled={busy || !hasRemap}
            onClick={() => onConfirm(remap)}
          >
            復原並重新接上
          </button>
        </div>
      </div>
    </div>
  );
}
