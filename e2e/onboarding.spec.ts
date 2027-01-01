import { test, expect, type Page } from '@playwright/test';

/**
 * 入站儀式
 *
 * `playwright.config.ts` 預塞了完成標記，這支要用空白的儲存才看得到儀式。
 * 限制開關的回覆一律攔截指定，不依賴本機資料庫的設定。
 */
test.use({ storageState: { cookies: [], origins: [] } });

const DIALOG = '.uep-onboard';
const APPEAR_TIMEOUT = 20_000;

async function answerRestriction(
  page: Page,
  restriction: 'on' | 'off',
  delayMs = 0
) {
  await page.route('**/api/viewer/restriction', async (route) => {
    await new Promise((done) => setTimeout(done, delayMs));
    await route.fulfill({
      headers: { 'access-control-allow-origin': '*' },
      json: { data: { restriction } },
    });
  });
}

test.describe('入站儀式 — 限制關閉', () => {
  test.beforeEach(async ({ page }) => {
    await answerRestriction(page, 'off');
  });

  test('首頁出現；沒選就重整仍出現；選擇後不再出現', async ({ page }) => {
    await page.goto('/');
    const dialog = page.locator(DIALOG);
    await expect(dialog).toBeVisible({ timeout: APPEAR_TIMEOUT });

    await page.reload();
    await expect(dialog).toBeVisible({ timeout: APPEAR_TIMEOUT });

    await dialog.getByRole('button', { name: /探索者/ }).click();
    await expect(dialog).toHaveCount(0);

    await page.reload();
    // 儀式掛在 TopBar 底下，等它的測試 bridge 出現才算判斷過了
    await page.waitForFunction(() => !!window.__uepOnboardingTest);
    await expect(dialog).toHaveCount(0);
  });

  test('沒做選擇時，直接登入捷徑停在登入頁', async ({ page }) => {
    await page.goto('/');
    const dialog = page.locator(DIALOG);
    await expect(dialog).toBeVisible({ timeout: APPEAR_TIMEOUT });

    await dialog.getByRole('link', { name: /直接登入/ }).click();
    await page.waitForURL((url) => url.pathname === '/login');
    await page.waitForTimeout(3000);
    expect(new URL(page.url()).pathname).toBe('/login');
  });

  test('深連結導回首頁後出現', async ({ page }) => {
    await page.goto('/history');
    await page.waitForURL((url) => url.pathname === '/');
    await expect(page.locator(DIALOG)).toBeVisible({
      timeout: APPEAR_TIMEOUT,
    });
  });
});

test.describe('入站儀式 — 限制開啟', () => {
  test('本機記住的「關閉」已過期：深連結仍留在原頁', async ({ page }) => {
    await page.addInitScript(() => {
      if (!localStorage.getItem('uep.viewer.restriction.v1')) {
        localStorage.setItem('uep.viewer.restriction.v1', 'off');
      }
    });
    await answerRestriction(page, 'on', 1500);
    await page.goto('/history');
    await page.waitForFunction(
      () => localStorage.getItem('uep.viewer.restriction.v1') === 'on'
    );
    await page.waitForTimeout(1500);
    expect(new URL(page.url()).pathname).toBe('/history');
    await expect(page.locator(DIALOG)).toHaveCount(0);
  });

  test('深連結留在原頁，不出現儀式', async ({ page }) => {
    // 回覆晚於儀式掛載，掛載當下的限制狀態是未知
    await answerRestriction(page, 'on', 1500);
    await page.goto('/history');
    await page.waitForFunction(
      () =>
        !!window.__uepOnboardingTest &&
        localStorage.getItem('uep.viewer.restriction.v1') === 'on'
    );
    // 導向若會發生，是在查詢回覆之後的下一拍
    await page.waitForTimeout(1500);
    expect(new URL(page.url()).pathname).toBe('/history');
    await expect(page.locator(DIALOG)).toHaveCount(0);
  });
});
