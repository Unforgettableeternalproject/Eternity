/**
 * 內容可見性規則的 Worker 入口。
 *
 * 規則本體在 apps/uep，前端與 Worker 共用同一份，避免兩邊漂移。
 * 原始碼以相對路徑引用：大廳的同步腳本只複製 apps/uep/src 內的相對依賴，
 * 改成 workspace package 或把本體移出該目錄會讓同步出去的複本解析失敗。
 *
 * 這裡只能引用不依賴 DOM、window、React、store 的模組。
 */

export {
  evaluateGate,
  parseGateCondition,
  type GateCondition,
} from '../../../apps/uep/src/progress/gating';
export {
  applyRevisions,
  isEntryUnlocked,
  resolveDossierGroups,
  resolveEffectiveViewForPage,
} from '../../../apps/uep/src/components/concepts/revision';
export {
  createInitialState,
  type ProgressState,
} from '../../../apps/uep/src/progress/types';
export type {
  ConceptsData,
  ConceptsRevision,
  DossierGroup,
} from '../../../apps/uep/src/components/concepts/types';
export { canonicalizePagePath } from '../../../apps/uep/src/lib/pagePath';
export {
  MANIFEST_LIMITS,
  parseNarrationManifest,
} from '../../../apps/uep/src/narration/manifest';
export { isNarratablePage } from '../../../apps/uep/src/narration/pages';
