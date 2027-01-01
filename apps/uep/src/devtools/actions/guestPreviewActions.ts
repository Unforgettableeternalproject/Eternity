/**
 * 訪客預覽 DevTools actions（只在開發模式註冊）
 */

import { setDevGuestPreview } from '../../lib/devGuestPreview';
import { getRegistry } from '../actionRegistry';
import { GROUPS } from '../groups';

export function registerGuestPreviewActions(): void {
  const toggle = (on: boolean) => () => {
    setDevGuestPreview(on);
    window.location.reload();
  };
  getRegistry().register([
    {
      group: GROUPS.READER,
      id: 'dev:guest-preview-on',
      label: '訪客預覽：開啟（dev）',
      description:
        '讀取端改帶 ?as=guest，照訪客流程呈現；不寫入也不刪除本機紀錄',
      execute: toggle(true),
    },
    {
      group: GROUPS.READER,
      id: 'dev:guest-preview-off',
      label: '訪客預覽：關閉（dev）',
      execute: toggle(false),
    },
  ]);
}
