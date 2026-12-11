/**
 * VisualsMonoPlayer 與內容保護遮罩的連動
 *
 * 失焦遮蔽升起時獨立的 <audio> 也要中斷；退場時只續播「自己暫停」的那次。
 */
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PROTECTION_CHANGE_EVENT } from '../../../scripts/content-protection';
import { VisualsMonoPlayer } from '../VisualsReader';

class FakeAudio {
  static last: FakeAudio | null = null;
  paused = true;
  preload = '';
  volume = 1;
  src = '';
  duration = 0;
  currentTime = 0;
  play = vi.fn(() => {
    this.paused = false;
    return Promise.resolve();
  });
  pause = vi.fn(() => {
    this.paused = true;
  });
  addEventListener = vi.fn();
  removeEventListener = vi.fn();
  constructor(src: string) {
    this.src = src;
    FakeAudio.last = this;
  }
}

const emit = (active: boolean) =>
  window.dispatchEvent(
    new CustomEvent(PROTECTION_CHANGE_EVENT, { detail: { active } })
  );

describe('VisualsMonoPlayer 內容保護連動', () => {
  beforeEach(() => {
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('requestAnimationFrame', () => 0);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    FakeAudio.last = null;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function mountPlaying() {
    const view = render(<VisualsMonoPlayer audioKey="a/b.mp3" />);
    const a = FakeAudio.last!;
    await act(async () => {
      view.container
        .querySelector<HTMLButtonElement>('button')!
        .click();
    });
    expect(a.paused).toBe(false);
    return { view, a };
  }

  it('播放中：遮罩升起暫停，退場續播', async () => {
    const { a } = await mountPlaying();
    a.play.mockClear();

    await act(async () => emit(true));
    expect(a.pause).toHaveBeenCalled();
    expect(a.paused).toBe(true);

    await act(async () => emit(false));
    expect(a.play).toHaveBeenCalledTimes(1);
  });

  it('本來就沒在播：遮罩升起與退場都不動播放器', async () => {
    render(<VisualsMonoPlayer audioKey="a/b.mp3" />);
    const a = FakeAudio.last!;
    await act(async () => emit(true));
    await act(async () => emit(false));
    expect(a.pause).not.toHaveBeenCalled();
    expect(a.play).not.toHaveBeenCalled();
  });

  it('遮罩期間讀者自行操作過：退場不再替他續播', async () => {
    const { view, a } = await mountPlaying();
    await act(async () => emit(true));
    a.play.mockClear();
    // 讀者在遮罩期間按了播放鈕又暫停
    const btn = view.container.querySelector<HTMLButtonElement>('button')!;
    await act(async () => btn.click());
    await act(async () => btn.click());
    a.play.mockClear();
    await act(async () => emit(false));
    expect(a.play).not.toHaveBeenCalled();
  });

  it('卸載後不再回應事件', async () => {
    const { view, a } = await mountPlaying();
    view.unmount();
    a.pause.mockClear();
    emit(true);
    expect(a.pause).not.toHaveBeenCalled();
  });
});
