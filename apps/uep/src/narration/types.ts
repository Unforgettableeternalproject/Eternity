/** 朗讀稿與對照檔的資料形狀。JSON 契約說明見同目錄 README.md。 */

/* global Text */

export const NARRATION_SCHEMA = 1;

/** 朗讀稿的一句 */
export interface ScriptUnit {
  /** 句子序號（0 起，連續） */
  i: number;
  /** 所屬區塊序號（0 起，只計有可朗讀文字的區塊） */
  block: number;
  text: string;
  /** U.E.P 對話氣泡的句子才有；合成端可據此決定語氣 */
  role?: 'uep';
}

/** 匯出的朗讀稿檔 */
export interface NarrationScript {
  schema: typeof NARRATION_SCHEMA;
  pageId: string;
  units: ScriptUnit[];
}

/** 對照檔的一句 */
export interface ManifestUnit {
  text: string;
  startMs: number;
  endMs: number;
  block: number;
}

export interface NarrationManifest {
  schema: typeof NARRATION_SCHEMA;
  pageId: string;
  durationMs: number;
  units: ManifestUnit[];
}

/** 一句在畫面上的 Range 邊界；offset 以 UTF-16 code unit 計 */
export interface TextRangeBoundary {
  startNode: Text;
  startOffset: number;
  endNode: Text;
  /** 不含 */
  endOffset: number;
  /** 畫面上的區塊序號（起點所在） */
  block: number;
}

export interface AlignmentResult {
  /** 與輸入句子一一對應；null = 找不到 */
  ranges: (TextRangeBoundary | null)[];
  matched: number;
  total: number;
  /**
   * 對照側：對到的句數／輸入句數；沒有句子時為 0。
   * 反映音檔有多少句子還能標示，不反映畫面上有沒有沒唸到的內容。
   */
  manifestCoverage: number;
  /** 對照側：對到的字數／輸入句子總字數（去空白）；沒有字時為 0 */
  manifestCharCoverage: number;
  /**
   * 畫面側：對到的字數／畫面可朗讀文字總字數（去空白）；沒有字時為 0。
   * 判斷聽完能否計進度時看這個值。
   */
  screenCoverage: number;
}
