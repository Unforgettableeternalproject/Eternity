/**
 * 版本 adapter 註冊表。
 *
 * 以 editorModeRegistry 的 mode id 為 key；依賴方向單向（versions → editorModeRegistry），
 * 版本功能整個拿掉時 registry 不受影響。未註冊的 mode 用 genericAdapter。
 */

import {
  resolveEditorMode,
  type EditorModeContext,
} from '../editorModeRegistry';
import { genericAdapter } from './adapters/generic';
import { richTextAdapter } from './adapters/richText';
import type { ZoneVersionAdapter } from './types';

const adapters = new Map<string, ZoneVersionAdapter>();

export function registerVersionAdapter(
  modeId: string,
  adapter: ZoneVersionAdapter
): void {
  adapters.set(modeId, adapter);
}

/** TipTap 富文本 mode：History 全部 pageType（zone／page／default 涵蓋 chapter、arc、section）與同 schema 的其他 zone */
const RICH_TEXT_MODES = [
  'zone',
  'homepage',
  'default',
  'echoes.subcategory',
  'visuals.subcategory',
  'visuals.division',
  'storage.extras',
  'storage.clearing',
];
for (const id of RICH_TEXT_MODES) registerVersionAdapter(id, richTextAdapter);

export function getVersionAdapter(modeId: string): ZoneVersionAdapter {
  return adapters.get(modeId) ?? genericAdapter;
}

export function resolveVersionAdapter(
  ctx: EditorModeContext
): ZoneVersionAdapter {
  return getVersionAdapter(resolveEditorMode(ctx).id);
}
