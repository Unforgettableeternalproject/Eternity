import { render, fireEvent, screen, act } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';

import {
  EmbeddedMediaScope,
  isZoomableImage,
  resolveLightboxImage,
} from '../EmbeddedMedia';
import { PROTECTION_CHANGE_EVENT } from '../../../scripts/content-protection';
import renderHtmlWithUep from '../renderHtmlWithUep';

vi.mock('../../../islands/useDeferredStyle', () => ({
  useDeferredStyle: () => {},
}));

function mount(html: string) {
  const r = render(<EmbeddedMediaScope className="x-prose" html={html} />);
  return r.container.querySelector('.x-prose') as HTMLElement;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('委派排除規則', () => {
  it('一般圖片可放大；連結、data-role、uep-*、entity 內的不可', () => {
    const root = mount(
      `<img id="ok" src="a.png">
       <a href="#"><img id="link" src="b.png"></a>
       <div data-role="audio-player"><img id="role" src="c.png"></div>
       <div class="uep-foo"><img id="uep" src="d.png"></div>
       <span data-entity-key="k"><img id="ent" src="e.png"></span>
       <span data-uep-entity-active><img id="act" src="f.png"></span>`
    );
    const q = (id: string) => root.querySelector(`#${id}`)!;
    expect(isZoomableImage(q('ok'), root)).toBe(true);
    for (const id of ['link', 'role', 'uep', 'ent', 'act']) {
      expect(isZoomableImage(q(id), root)).toBe(false);
      expect(resolveLightboxImage(q(id), root)).toBeNull();
    }
    expect(q('ok').getAttribute('loading')).toBe('lazy');
    expect(q('ok').getAttribute('decoding')).toBe('async');
    expect(q('ok').hasAttribute('data-uep-zoomable')).toBe(true);
    expect(q('link').hasAttribute('data-uep-zoomable')).toBe(false);
  });

  it('容器自身的 uep- 類別不影響判定', () => {
    const r = render(
      <EmbeddedMediaScope className="uep-x" html="<img src='a.png'>" />
    );
    const root = r.container.querySelector('.uep-x')!;
    expect(isZoomableImage(root.querySelector('img')!, root)).toBe(true);
  });
});

describe('lightbox 開關', () => {
  it('點圖開啟，Esc 關閉；點排除節點不開', () => {
    const root = mount(
      `<img id="ok" src="a.png" alt="圖"><a href="#"><img id="link" src="b.png"></a>`
    );
    fireEvent.click(root.querySelector('#link')!);
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(root.querySelector('#ok')!);
    expect(screen.getByRole('dialog')).toBeTruthy();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('點背景關閉、點圖片本身不關閉；有 modifier 鍵不開', () => {
    const root = mount(`<img src="a.png">`);
    fireEvent.click(root.querySelector('img')!, { ctrlKey: true });
    expect(screen.queryByRole('dialog')).toBeNull();

    fireEvent.click(root.querySelector('img')!);
    const dialog = screen.getByRole('dialog');
    fireEvent.click(dialog.querySelector('.uep-lightbox__img')!);
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.click(dialog);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('鍵盤 Enter 開啟；按鈕縮放', () => {
    const root = mount(`<img src="a.png">`);
    fireEvent.keyDown(root.querySelector('img')!, { key: 'Enter' });
    const dialog = screen.getByRole('dialog');
    fireEvent.click(screen.getByLabelText('放大'));
    expect(dialog.querySelector('img')!.style.transform).toContain(
      'scale(1.25)'
    );
    fireEvent.click(screen.getByLabelText('重設'));
    expect(dialog.querySelector('img')!.style.transform).toContain('scale(1)');
    expect(dialog.querySelector('img')!.getAttribute('draggable')).toBe(
      'false'
    );
  });

  it('不吃掉音訊播放器事件', () => {
    const onClick = vi.fn();
    const root = mount(`<img src="a.png">`);
    const btn = document.createElement('button');
    btn.addEventListener('click', onClick);
    root.appendChild(btn);
    fireEvent.click(btn);
    expect(onClick).toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('renderHtmlWithUep 整合', () => {
  it('預設包 scope，media:false 時不包', () => {
    const a = render(<>{renderHtmlWithUep('<img src="a.png">', 'k', 'p')}</>);
    expect(a.container.querySelector('.embedded-media')).not.toBeNull();
    const b = render(
      <>{renderHtmlWithUep('<img src="a.png">', 'k', 'p', { media: false })}</>
    );
    expect(b.container.querySelector('.embedded-media')).toBeNull();
  });
});

describe('音訊播放器：保護失效暫停', () => {
  function setup() {
    const audio = {
      paused: true,
      duration: 10,
      currentTime: 0,
      preload: '',
      src: '',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      pause: vi.fn(function (this: { paused: boolean }) {
        this.paused = true;
      }),
      play: vi.fn(function (this: { paused: boolean }) {
        this.paused = false;
        return Promise.resolve();
      }),
    };
    vi.stubGlobal('Audio', function () {
      return audio;
    });
    const r = render(
      <>
        {renderHtmlWithUep(
          '<div data-role="audio-player" data-src="x.mp3"></div>',
          'a'
        )}
      </>
    );
    return { audio, r };
  }
  const fire = (active: boolean) =>
    act(() => {
      window.dispatchEvent(
        new CustomEvent(PROTECTION_CHANGE_EVENT, { detail: { active } })
      );
    });

  afterEach(() => vi.unstubAllGlobals());

  it('播放中 active:true 暫停，active:false 續播', async () => {
    const { audio, r } = setup();
    await act(async () => {
      fireEvent.click(r.container.querySelector('.iap-play-btn')!);
    });
    expect(audio.paused).toBe(false);
    audio.pause.mockClear();
    fire(true);
    expect(audio.pause).toHaveBeenCalledTimes(1);
    await act(async () => fire(false));
    expect(audio.paused).toBe(false);
  });

  it('原本沒在播的不會被續播', async () => {
    const { audio } = setup();
    fire(true);
    await act(async () => fire(false));
    expect(audio.play).not.toHaveBeenCalled();
  });

  it('使用者手動暫停後不會被續播', async () => {
    const { audio, r } = setup();
    const btn = () => r.container.querySelector('.iap-play-btn')!;
    await act(async () => {
      fireEvent.click(btn());
    });
    fire(true);
    audio.play.mockClear();
    await act(async () => {
      fireEvent.click(btn()); // 使用者自己重新播放再暫停
    });
    await act(async () => {
      fireEvent.click(btn());
    });
    await act(async () => fire(false));
    expect(audio.play).toHaveBeenCalledTimes(1); // 僅那次手動播放
  });
});
