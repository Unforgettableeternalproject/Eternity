/**
 * Inspector 的「有聲書」區塊：匯出朗讀稿，上傳、替換、移除本頁的音檔與
 * 對照檔。音檔掛在某個命名版本上，之後的存檔與新版本沿用，直到替換或
 * 移除。上傳只存檔案，指標隨頁面儲存才掛上。
 */

import type { Editor } from '@tiptap/core';
import React, { useEffect, useMemo, useState } from 'react';

import { canonicalizePagePath } from '../../lib/pagePath';
import {
  buildNarrationScript,
  countScriptChars,
  extractScriptUnits,
} from '../../narration/extract';
import {
  findScriptLimitIssues,
  parseNarrationManifest,
} from '../../narration/manifest';

import { Section } from './EditorInspector';
import { downloadBlob } from './exportMarkdown';
import type { VersionList, VersionSummary } from './versions/types';
import { listVersions } from './versions/versionApi';

/** 停止輸入多久後重新計算句數（ms） */
const RECOUNT_DELAY_MS = 400;

/** `metadata.narration` */
export interface NarrationRef {
  audioKey: string;
  manifestKey: string;
  durationMs: number;
  /** 對應版本的內文雜湊，伺服器寫入 */
  contentHash?: string;
  /** 對應的命名版本 */
  version?: { id: number; seq: number };
}

/** 單一音檔上限，與伺服器一致 */
const MAX_AUDIO_BYTES = 90 * 1024 * 1024;

export function formatDuration(ms: number): string {
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

async function putFile<T>(
  url: string,
  contentType: string,
  body: File | string
): Promise<T> {
  const res = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': contentType },
    body,
  });
  const json = (await res.json().catch(() => null)) as {
    ok?: boolean;
    data?: T;
    error?: string;
  } | null;
  if (!res.ok || !json?.ok || !json.data) {
    throw new Error(json?.error || `上傳失敗（${res.status}）`);
  }
  return json.data;
}

/** 先在本機驗證，再依序上傳對照檔與音檔 */
export async function uploadNarration(
  apiBase: string,
  pagePath: string,
  pageId: string,
  audio: File,
  manifestFile: File,
  version: { id: number; seq: number }
): Promise<NarrationRef> {
  if (audio.type !== 'audio/mpeg' && !/\.mp3$/i.test(audio.name)) {
    throw new Error('音檔必須是 mp3');
  }
  if (audio.size > MAX_AUDIO_BYTES) throw new Error('音檔超過大小上限');
  const raw = await manifestFile.text();
  const parsed = parseNarrationManifest(raw);
  if (!parsed.ok) throw new Error(parsed.error);
  if (
    canonicalizePagePath(parsed.manifest.pageId) !==
    canonicalizePagePath(pageId)
  ) {
    throw new Error(
      `對照檔屬於另一頁（${parsed.manifest.pageId}），不是目前這一頁`
    );
  }
  const base = `${apiBase}/api/narration`;
  const manifest = await putFile<{ manifestKey: string; durationMs: number }>(
    `${base}/manifest/${pagePath}`,
    'application/json',
    raw
  );
  const uploaded = await putFile<{ audioKey: string }>(
    `${base}/audio/${pagePath}`,
    'audio/mpeg',
    audio
  );
  return {
    audioKey: uploaded.audioKey,
    manifestKey: manifest.manifestKey,
    durationMs: manifest.durationMs,
    version,
  };
}

const versionLabel = (v: VersionSummary) => `「${v.name}」（#${v.seq}）`;

interface NarrationStatus {
  stale: boolean;
  missing: boolean;
}

export function narrationScriptFilename(pageId: string, now: Date): string {
  const safeId = pageId.replace(/[\\/:*?"<>|\s]+/g, '-');
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, '');
  return `narration-script_${safeId}_${stamp}.json`;
}

export default function NarrationSection({
  editor,
  pageId,
  pagePath,
  apiBase,
  saved,
  draft,
  revision,
  onDraftChange,
}: {
  editor: Editor;
  pageId: string;
  /** 儲存用的 `area/slug` */
  pagePath: string;
  apiBase: string;
  saved: NarrationRef | undefined;
  /** 未儲存的變更：null＝移除，undefined＝沒動過 */
  draft: NarrationRef | null | undefined;
  /** 每次儲存成功後遞增 */
  revision: number;
  onDraftChange: (next: NarrationRef | null | undefined) => void;
}) {
  const current = draft === undefined ? saved : (draft ?? undefined);
  const [audioFile, setAudioFile] = useState<File | null>(null);
  const [manifestFile, setManifestFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState<NarrationStatus | null>(null);
  /** 上傳成功後換掉，讓檔案欄位清空 */
  const [inputRound, setInputRound] = useState(0);
  const savedKey = saved?.audioKey;
  /** null＝載入中 */
  const [versionList, setVersionList] = useState<VersionList | null>(null);
  const [versionsFailed, setVersionsFailed] = useState(false);
  const [versionRound, setVersionRound] = useState(0);
  const [chosenId, setChosenId] = useState<number | null>(null);
  /** 上次儲存後內文又改過 */
  const [edited, setEdited] = useState(false);

  useEffect(() => {
    setVersionsFailed(false);
    let cancelled = false;
    listVersions(pagePath, { bodyHash: true })
      .then((list) => {
        if (!cancelled) setVersionList(list);
      })
      .catch(() => {
        if (!cancelled) setVersionsFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [pagePath, revision, versionRound]);

  useEffect(() => {
    setVersionList(null);
    setChosenId(null);
  }, [pagePath]);

  const named = useMemo(
    () =>
      (versionList?.versions ?? [])
        .filter((v) => v.name !== null)
        .sort((a, b) => b.seq - a.seq),
    [versionList]
  );
  const matching = named.find(
    (v) => v.bodyHash && v.bodyHash === versionList?.liveBodyHash
  );
  const target =
    named.find((v) => v.id === chosenId) ?? matching ?? named[0] ?? null;
  const attached = named.find(
    (v) => v.id === current?.version?.id && v.seq === current.version.seq
  );
  const newerExists = !!attached && named.some((v) => v.seq > attached.seq);

  useEffect(() => {
    setStatus(null);
    if (!savedKey) return;
    let cancelled = false;
    fetch(`${apiBase}/api/narration/status/${pagePath}`)
      .then((res) => res.json())
      .then((json: { ok?: boolean; data?: NarrationStatus }) => {
        if (!cancelled && json.ok && json.data) setStatus(json.data);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [apiBase, pagePath, savedKey, revision]);

  const handleUpload = async () => {
    if (!audioFile || !manifestFile || !target) return;
    setError('');
    setUploading(true);
    try {
      onDraftChange(
        await uploadNarration(
          apiBase,
          pagePath,
          pageId,
          audioFile,
          manifestFile,
          { id: target.id, seq: target.seq }
        )
      );
      setAudioFile(null);
      setManifestFile(null);
      setInputRound((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : '上傳失敗');
    } finally {
      setUploading(false);
    }
  };

  const [html, setHtml] = useState(() => editor.getHTML());

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      setEdited(true);
      clearTimeout(timer);
      timer = setTimeout(() => setHtml(editor.getHTML()), RECOUNT_DELAY_MS);
    };
    setHtml(editor.getHTML());
    editor.on('update', schedule);
    return () => {
      clearTimeout(timer);
      editor.off('update', schedule);
    };
  }, [editor]);

  useEffect(() => {
    setEdited(false);
  }, [revision, pagePath]);

  const units = useMemo(() => extractScriptUnits(html), [html]);
  const chars = useMemo(() => countScriptChars(units), [units]);
  const issues = useMemo(() => findScriptLimitIssues(units), [units]);

  const handleExport = () => {
    // 下載當下重新抽句，不沿用延遲更新的計數結果
    const script = buildNarrationScript(
      pageId,
      extractScriptUnits(editor.getHTML())
    );
    downloadBlob(
      new Blob([JSON.stringify(script, null, 2)], {
        type: 'application/json;charset=utf-8',
      }),
      narrationScriptFilename(pageId, new Date())
    );
  };

  return (
    <Section label="有聲書">
      <div className="ned-inspector-info">
        {units.length ? `${units.length} 句 · ${chars} 字` : '沒有可朗讀的內容'}
      </div>
      {issues.length > 0 && (
        <div className="ned-inspector-info" role="alert">
          {issues.map((issue) => (
            <div key={issue}>{issue}</div>
          ))}
          <div>仍可匯出，但合成回來的對照檔會被拒絕。</div>
        </div>
      )}
      <button
        type="button"
        className="ned-btn-ghost"
        onClick={handleExport}
        disabled={units.length === 0}
        title="依目前編輯器內容（含未儲存的變更）產生朗讀稿"
      >
        匯出朗讀稿
      </button>
      {versionList && (
        <div className="ned-inspector-info">
          {matching
            ? `已儲存的內文對應版本${versionLabel(matching)}`
            : '已儲存的內文尚未命名'}
          {edited && '；編輯器裡還有未儲存的修改'}
        </div>
      )}

      <div className="ned-inspector-info">
        {draft === null
          ? '音檔將移除，儲存後生效'
          : draft
            ? `新音檔 ${formatDuration(draft.durationMs)}，儲存後掛上`
            : current
              ? `已掛載音檔 ${formatDuration(current.durationMs)}`
              : '尚未掛載音檔'}
      </div>
      {current && versionList && (
        <div className="ned-inspector-info">
          {attached
            ? `音檔屬於版本${versionLabel(attached)}`
            : '音檔的版本資訊不在此環境（可能來自內容同步）'}
        </div>
      )}
      {draft === undefined && status?.stale && (
        <div className="ned-inspector-info" role="status">
          目前內文與{attached ? `版本「${attached.name}」` : '音檔對應的版本'}
          不同，讀者聽到的是該版本的內容；若移除的是不該公開的段落，請一併移除或替換音檔。
        </div>
      )}
      {draft === undefined && newerExists && (
        <div className="ned-inspector-info" role="status">
          已有更新的命名版本，音檔仍沿用版本「{attached!.name}」
        </div>
      )}
      {draft === undefined && status?.missing && (
        <div className="ned-inspector-info" role="alert">
          找不到音檔或對照檔，請重新上傳
        </div>
      )}
      {versionsFailed && (
        <div className="ned-inspector-info" role="alert">
          版本清單讀取失敗
        </div>
      )}
      {versionList && !matching && (
        <div className="ned-inspector-info">
          目前內文不是任何命名版本的內容。音檔只能掛在命名版本；要掛目前的內容，請先到版本紀錄把它命名。
        </div>
      )}
      <label className="ned-inspector-info">
        目標版本
        <select
          value={target?.id ?? ''}
          disabled={uploading || named.length === 0}
          onChange={(e) => setChosenId(Number(e.target.value))}
        >
          {named.length === 0 && <option value="">沒有命名版本</option>}
          {named.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}（#{v.seq}）
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        className="ned-btn-ghost"
        onClick={() => setVersionRound((n) => n + 1)}
      >
        重新整理版本
      </button>
      <label className="ned-inspector-info">
        音檔（mp3）
        <input
          key={`audio-${inputRound}`}
          type="file"
          accept="audio/mpeg,.mp3"
          disabled={uploading}
          onChange={(e) => setAudioFile(e.target.files?.[0] ?? null)}
        />
      </label>
      <label className="ned-inspector-info">
        對照檔（JSON）
        <input
          key={`manifest-${inputRound}`}
          type="file"
          accept="application/json,.json"
          disabled={uploading}
          onChange={(e) => setManifestFile(e.target.files?.[0] ?? null)}
        />
      </label>
      {error && (
        <div className="ned-inspector-info" role="alert">
          {error}
        </div>
      )}
      <button
        type="button"
        className="ned-btn-ghost"
        onClick={handleUpload}
        disabled={uploading || !audioFile || !manifestFile || !target}
      >
        {uploading ? '上傳中…' : current ? '替換音檔' : '上傳音檔'}
      </button>
      {current && (
        <button
          type="button"
          className="ned-btn-ghost"
          disabled={uploading}
          onClick={() => onDraftChange(saved ? null : undefined)}
        >
          移除音檔
        </button>
      )}
      {draft !== undefined && (
        <button
          type="button"
          className="ned-btn-ghost"
          disabled={uploading}
          onClick={() => onDraftChange(undefined)}
        >
          取消音檔變更
        </button>
      )}
    </Section>
  );
}
