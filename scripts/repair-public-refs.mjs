/**
 * 修復訪客限制的「自動收回公開檔案」機制
 *
 * 依序重跑 migration 0036、0037，重建觸發器、狀態列與起算表（migration 記為
 * 已套用後，再跑一次 migrate 不會補回被移除的物件），並清空公開檔案清單。
 * 修復後要到後台「公開設定」完整重建清單。
 *
 * 使用方式（三擇一）：
 *   node scripts/repair-public-refs.mjs --local
 *   node scripts/repair-public-refs.mjs --test
 *   node scripts/repair-public-refs.mjs --remote    # 正式，需互動輸入確認字串
 *
 * 加 --dry-run 只列出會執行的 wrangler 指令。
 */

import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { ask } from './sync-utils.mjs';

const WORKER_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '../workers/content-api'
);
/** 依編號順序套用：後面的檔案取代前面建立的物件 */
export const MIGRATIONS = [
  'migrations/0036_public_refs_invalidation.sql',
  'migrations/0037_public_refs_entrance_pages.sql',
];
export const CONFIRM_TEXT = 'repair production';

/** 正式 D1 的名稱。以完整名稱比對：測試庫的名稱以它為前綴 */
const PROD_GUARD = new Set(['eternity-content']);

export const TARGETS = {
  local: { label: '本機', database: 'eternity-content', flags: ['--local'] },
  test: {
    label: '測試',
    database: 'eternity-content-test',
    flags: ['--remote', '--env', 'test'],
  },
  remote: { label: '正式', database: 'eternity-content', flags: ['--remote'] },
};

export const TRIGGERS = [
  'pages_public_refs_insert',
  'pages_public_refs_update',
  'pages_public_refs_delete',
  'homepage_public_refs_insert',
  'homepage_public_refs_update',
  'homepage_public_refs_delete',
];

// migration 用 IF NOT EXISTS：同名但掛錯表或內容不對的 trigger 要先移除才會
// 重建。起算表要排在所有 trigger 之後，同樣先移除
const BEFORE_SQL = [
  'DELETE FROM public_asset_refs',
  'DROP TABLE IF EXISTS public_refs_epoch',
  ...TRIGGERS.map((name) => `DROP TRIGGER IF EXISTS ${name}`),
]
  .map((statement) => `${statement};`)
  .join(' ');
const AFTER_SQL = 'DELETE FROM public_asset_refs;';

/** 剛好指定一個目標且沒有不認得的參數，否則回 null */
export function parseTarget(args) {
  // `--` 是套件管理器可能原樣傳進來的分隔符
  const known = [
    '--',
    '--dry-run',
    ...Object.keys(TARGETS).map((k) => `--${k}`),
  ];
  if (args.some((arg) => !known.includes(arg))) return null;
  const keys = Object.keys(TARGETS).filter((key) => args.includes(`--${key}`));
  return keys.length === 1 ? keys[0] : null;
}

/**
 * 依序執行的 wrangler 參數。清單先清再重建：中途失敗時不會留下「觸發器
 * 已經補回、舊紀錄還在」的狀態。
 */
export function buildSteps(key) {
  const { database, flags } = TARGETS[key];
  if (key === 'test' && PROD_GUARD.has(database)) {
    throw new Error(`REFUSED：測試目標指向正式資料庫 ${database}`);
  }
  const base = ['d1', 'execute', database, ...flags];
  return [
    [...base, '--command', BEFORE_SQL],
    ...MIGRATIONS.map((file) => [...base, '--file', file]),
    [...base, '--command', AFTER_SQL],
  ];
}

function wranglerBin() {
  const require = createRequire(join(WORKER_DIR, 'package.json'));
  return join(
    dirname(require.resolve('wrangler/package.json')),
    'bin/wrangler.js'
  );
}

async function main() {
  const args = process.argv.slice(2);
  const key = parseTarget(args);
  if (!key) {
    console.error(
      '\n用法: node scripts/repair-public-refs.mjs --local | --test | --remote [--dry-run]\n'
    );
    process.exit(1);
  }

  const { label, database } = TARGETS[key];
  const steps = buildSteps(key);
  console.log(`\n修復公開檔案收回機制：${label}（${database}）`);

  if (args.includes('--dry-run')) {
    for (const step of steps) console.log(`  wrangler ${step.join(' ')}`);
    return;
  }

  if (key === 'remote') {
    console.log('這會寫入正式資料庫；完成前訪客拿不到公開圖片與音檔。');
    const answer = process.stdin.isTTY
      ? await ask(`輸入「${CONFIRM_TEXT}」繼續：`)
      : '';
    if (answer !== CONFIRM_TEXT) {
      console.error('未確認，沒有執行任何變更。');
      process.exit(1);
    }
  }

  const bin = wranglerBin();
  for (const step of steps) {
    const result = spawnSync(process.execPath, [bin, ...step], {
      cwd: WORKER_DIR,
      stdio: 'inherit',
    });
    if (result.status !== 0) {
      console.error('\n[ERROR] 修復未完成，請排除錯誤後重跑（可重複執行）。');
      process.exit(result.status ?? 1);
    }
  }
  console.log('\n完成。請到後台「公開設定」完整重建公開檔案清單。');
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  await main();
}
