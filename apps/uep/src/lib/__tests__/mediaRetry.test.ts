import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetMediaRetry, retryAudioOnExpiry } from '../mediaRetry';
import { READER_SESSION_KEY, RESTRICTION_STORAGE_KEY } from '../viewerState';

const tokenFor = (name: string) =>
  `${Math.floor(Date.now() / 1000) + 20 * 3600}.${name}`;
const login = (mediaToken: string) =>
  window.localStorage.setItem(
    READER_SESSION_KEY,
    JSON.stringify({ token: 't', mediaToken })
  );

let next: string;
const refresh = vi.fn(async () => login(next));

function player(src: string) {
  const audio = new Audio(src);
  audio.load = vi.fn();
  audio.play = vi.fn(async () => {});
  return audio;
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const fail = async (audio: HTMLAudioElement) => {
  audio.dispatchEvent(new Event('error'));
  await flush();
};

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem(RESTRICTION_STORAGE_KEY, 'on');
  delete window.__uepViewer;
  resetMediaRetry();
  refresh.mockClear();
  next = tokenFor('new');
  window.__uepReaderAuth = {
    refresh,
  } as unknown as typeof window.__uepReaderAuth;
  login(tokenFor('old'));
});

afterEach(() => {
  delete window.__uepReaderAuth;
  window.localStorage.clear();
});

describe('retryAudioOnExpiry', () => {
  const src = '/api/assets/audio/a.mp3';

  it('換新網址重試一次並接回原位置，再失敗才報錯', async () => {
    const audio = player(`${src}?mt=1.x`);
    const onFail = vi.fn();
    const onResume = vi.fn();
    retryAudioOnExpiry(audio, onResume, onFail);
    audio.dispatchEvent(new Event('play'));
    audio.currentTime = 42;
    audio.dispatchEvent(new Event('timeupdate'));
    audio.currentTime = 0;

    await fail(audio);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(audio.getAttribute('src')).toBe(`${src}?mt=${next}`);
    expect(audio.load).toHaveBeenCalled();
    expect(audio.play).toHaveBeenCalled();
    expect(onResume).toHaveBeenCalled();
    expect(onFail).not.toHaveBeenCalled();

    await fail(audio);
    expect(onFail).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);

    audio.dispatchEvent(new Event('loadedmetadata'));
    await fail(audio);
    expect(onFail).toHaveBeenCalledTimes(1);
  });

  it('重新載入後回到原本的位置', async () => {
    const audio = player(`${src}?mt=1.x`);
    retryAudioOnExpiry(audio);
    audio.currentTime = 42;
    audio.dispatchEvent(new Event('timeupdate'));
    audio.currentTime = 0;
    await fail(audio);
    audio.dispatchEvent(new Event('loadedmetadata'));
    expect(audio.currentTime).toBe(42);
  });

  it('手上的 token 已過期（沒有附在網址上）仍會換新重試', async () => {
    login(`${Math.floor(Date.now() / 1000) - 60}.old`);
    const audio = player(src);
    retryAudioOnExpiry(audio);
    await fail(audio);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(audio.getAttribute('src')).toBe(`${src}?mt=${next}`);
  });

  it('限制沒開時不重試', async () => {
    window.localStorage.setItem(RESTRICTION_STORAGE_KEY, 'off');
    delete window.__uepViewer;
    const audio = player(src);
    retryAudioOnExpiry(audio);
    await fail(audio);
    expect(refresh).not.toHaveBeenCalled();
    expect(audio.getAttribute('src')).toBe(src);
  });
});
