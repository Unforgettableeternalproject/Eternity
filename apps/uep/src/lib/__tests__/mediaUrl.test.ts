import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { toPersisted } from '../../audio/audioStore';
import { getApiBase } from '../apiBase';
import {
  assetUrl,
  forgetMediaUrl,
  isMediaTokenStale,
  mediaUrl,
  stripMediaToken,
  withMediaUrls,
} from '../mediaUrl';
import { READER_SESSION_KEY, RESTRICTION_STORAGE_KEY } from '../viewerState';

const token = `${Math.floor(Date.now() / 1000) + 20 * 3600}.sig`;
const login = (mediaToken: string = token) =>
  window.localStorage.setItem(
    READER_SESSION_KEY,
    JSON.stringify({ token: 't', mediaToken })
  );

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem(RESTRICTION_STORAGE_KEY, 'on');
  delete window.__uepViewer;
});
afterEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
});

describe('mediaUrl', () => {
  it('沒有 token 或 token 過期時原樣', () => {
    expect(mediaUrl('/api/assets/a.png')).toBe('/api/assets/a.png');
    login('1.sig');
    expect(mediaUrl('/api/assets/a.png')).toBe('/api/assets/a.png');
  });

  it('只對本站資產附加 mt，保留既有 query 與 hash', () => {
    login();
    expect(mediaUrl('/api/assets/a.png')).toBe(`/api/assets/a.png?mt=${token}`);
    expect(mediaUrl(`${getApiBase()}/api/assets/a.png?v=1#x`)).toBe(
      `${getApiBase()}/api/assets/a.png?v=1&mt=${token}#x`
    );
    expect(mediaUrl('https://elsewhere.test/api/assets/a.png')).toBe(
      'https://elsewhere.test/api/assets/a.png'
    );
    expect(mediaUrl('/uep/art/x.webp')).toBe('/uep/art/x.webp');
  });

  it('舊 token 換成新的，不重複附加', () => {
    login();
    expect(mediaUrl('/api/assets/a.png?mt=1.old')).toBe(
      `/api/assets/a.png?mt=${token}`
    );
  });

  it('assetUrl 逐段編碼', () => {
    expect(assetUrl('images/a b.png')).toBe(
      `${getApiBase()}/api/assets/images/a%20b.png`
    );
  });

  const media =
    '<img src="/api/assets/a.png" srcset="/api/assets/a.png 1x, /api/assets/b.png 2x">' +
    '<video src="/api/assets/v.mp4" poster="/api/assets/p.png"></video>' +
    '<audio><source src="/api/assets/s.mp3"></audio>' +
    '<div style="background: url(&quot;/api/assets/c.png&quot;)"></div>';
  const untouched =
    '<p>範例：src="/api/assets/text.png"</p>' +
    '<a href="/api/assets/b.pdf">下載</a>' +
    '<img src="https://elsewhere.test/api/assets/d.png">';

  it('只改寫載入媒體的屬性', () => {
    login();
    const out = withMediaUrls(media + untouched);
    const dom = new DOMParser().parseFromString(out, 'text/html');
    const attr = (selector: string, name: string) =>
      dom.querySelector(selector)!.getAttribute(name);
    const signed = (file: string) => `/api/assets/${file}?mt=${token}`;
    expect(attr('img', 'src')).toBe(signed('a.png'));
    expect(attr('img', 'srcset')).toBe(
      `${signed('a.png')} 1x, ${signed('b.png')} 2x`
    );
    expect(attr('video', 'src')).toBe(signed('v.mp4'));
    expect(attr('video', 'poster')).toBe(signed('p.png'));
    expect(attr('source', 'src')).toBe(signed('s.mp3'));
    expect(attr('div', 'style')).toContain(signed('c.png'));
    expect(attr('a', 'href')).toBe('/api/assets/b.pdf');
    expect(dom.querySelector('p')!.textContent).toBe(
      '範例：src="/api/assets/text.png"'
    );
    expect(out).toContain('src="https://elsewhere.test/api/assets/d.png"');
  });

  it.each(['off', null])('限制狀態 %s：網址與內文原樣', (state) => {
    if (state) window.localStorage.setItem(RESTRICTION_STORAGE_KEY, state);
    else window.localStorage.removeItem(RESTRICTION_STORAGE_KEY);
    delete window.__uepViewer;
    login();
    expect(mediaUrl('/api/assets/a.png')).toBe('/api/assets/a.png');
    expect(withMediaUrls(media + untouched)).toBe(media + untouched);
  });

  it('token 輪替不換已發出的字串，載入失敗才重發', () => {
    login();
    const url = mediaUrl('/api/assets/r.png');
    const html = withMediaUrls('<img src="/api/assets/r.png">');
    const next = `${Math.floor(Date.now() / 1000) + 23 * 3600}.next`;
    login(next);
    expect(mediaUrl('/api/assets/r.png')).toBe(url);
    expect(withMediaUrls('<img src="/api/assets/r.png">')).toBe(html);
    forgetMediaUrl(url);
    expect(mediaUrl('/api/assets/r.png')).toBe(`/api/assets/r.png?mt=${next}`);
  });

  it('後台不帶 token，改走同源 proxy', () => {
    login();
    window.history.replaceState(null, '', '/admin/editor');
    expect(mediaUrl(`${getApiBase()}/api/assets/a.png?mt=1.x`)).toBe(
      '/api/assets/a.png'
    );
  });

  it('持久化的網址不含 token', () => {
    expect(stripMediaToken('/api/assets/a?mt=1.x')).toBe('/api/assets/a');
    expect(stripMediaToken('/api/assets/a?mt=1.x&v=2')).toBe(
      '/api/assets/a?v=2'
    );
    expect(stripMediaToken('![x](/api/assets/a.png?mt=1.x) 後文')).toBe(
      '![x](/api/assets/a.png) 後文'
    );
    const persisted = toPersisted({
      currentUrl: `/api/assets/a.mp3?mt=${token}`,
      playlist: [{ url: `/api/assets/a.mp3?mt=${token}`, title: 'a' }],
      history: [],
    } as never);
    expect(JSON.stringify(persisted)).not.toContain('mt=');
  });

  it('到期前一小時視為該換新', () => {
    const now = 1_000_000_000_000;
    expect(isMediaTokenStale(`${now / 1000 + 7200}.s`, now)).toBe(false);
    expect(isMediaTokenStale(`${now / 1000 + 600}.s`, now)).toBe(true);
    expect(isMediaTokenStale(undefined, now)).toBe(true);
  });
});
