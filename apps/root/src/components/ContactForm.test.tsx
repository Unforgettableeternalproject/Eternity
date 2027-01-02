/* global RequestInit */
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import ContactForm from './ContactForm';

type Options = Record<string, (value?: string) => unknown>;

function fakeTurnstile() {
  let options: Options = {};
  const api = {
    render: vi.fn((_el: HTMLElement, value: Record<string, unknown>) => {
      options = value as unknown as Options;
      return 'widget-1';
    }),
    reset: vi.fn(),
    remove: vi.fn(),
  };
  window.turnstile = api;
  return {
    api,
    emit: (name: string, value?: string) =>
      act(() => void options[name](value)),
  };
}

async function setup(siteKey?: string) {
  const view = render(
    <ContactForm
      locale="zh-tw"
      subjects={['合作']}
      turnstileSiteKey={siteKey}
    />
  );
  await act(async () => {});
  const button = view.container.querySelector<HTMLButtonElement>(
    'button[type="submit"]'
  )!;
  const fill = () => {
    fireEvent.change(view.getByPlaceholderText('你的名字'), {
      target: { value: '訪客' },
    });
    fireEvent.change(view.getByPlaceholderText('you@somewhere.com'), {
      target: { value: 'visitor@example.test' },
    });
    const dom = view.container.querySelector('.ProseMirror') as HTMLElement & {
      editor: { commands: { setContent: (html: string) => void } };
    };
    act(() => dom.editor.commands.setContent('<p>內容</p>'));
  };
  const submit = () =>
    act(async () => {
      fireEvent.submit(view.container.querySelector('form')!);
    });
  return { ...view, button, fill, submit };
}

function stubApi(ok: boolean) {
  const fetchMock = vi.fn(
    async (_input: string, _init: RequestInit) =>
      new Response(JSON.stringify(ok ? {} : { code: 'VERIFICATION_FAILED' }), {
        status: ok ? 200 : 403,
      })
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete window.turnstile;
  document.head.innerHTML = '';
});

describe('ContactForm 人機驗證', () => {
  it('沒有 site key 時不載入腳本，可直接送出且不帶 token', async () => {
    const fetchMock = stubApi(true);
    const form = await setup();
    expect(document.querySelector('script')).toBeNull();
    expect(form.queryByRole('status')).toBeNull();
    expect(form.button.disabled).toBe(false);
    form.fill();
    await form.submit();
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body).not.toHaveProperty('turnstileToken');
  });

  it.each([
    ['成功', true],
    ['失敗', false],
  ])('取得 token 後才能送出，送出%s後 reset', async (_label, ok) => {
    const fetchMock = stubApi(ok);
    const widget = fakeTurnstile();
    const form = await setup('site');
    form.fill();

    expect(form.button.disabled).toBe(true);
    expect(form.getByRole('status').textContent).toContain('完成人機驗證');
    await form.submit();
    expect(fetchMock).not.toHaveBeenCalled();

    widget.emit('callback', 'token-1');
    expect(form.button.disabled).toBe(false);
    await form.submit();

    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.turnstileToken).toBe('token-1');
    expect(widget.api.reset).toHaveBeenCalledWith('widget-1');
    expect(form.button.disabled).toBe(true);
  });

  it('過期、報錯與逾時後不可送出，卸載時移除元件', async () => {
    const widget = fakeTurnstile();
    const form = await setup('site');
    for (const [event, message] of [
      ['expired-callback', '完成人機驗證'],
      ['error-callback', '發生問題'],
      ['timeout-callback', '逾時'],
    ]) {
      widget.emit('callback', 'token-1');
      expect(form.button.disabled).toBe(false);
      widget.emit(event);
      expect(form.button.disabled).toBe(true);
      expect(form.getByRole('status').textContent).toContain(message);
    }
    form.unmount();
    expect(widget.api.remove).toHaveBeenCalledWith('widget-1');
  });

  it('腳本載入完成後以固定參數建立元件', async () => {
    const form = await setup('site');
    const script = document.querySelector('script')!;
    const widget = fakeTurnstile();
    await act(async () => void script.dispatchEvent(new Event('load')));
    expect(widget.api.render).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      expect.objectContaining({
        sitekey: 'site',
        action: 'contact',
        language: 'zh-tw',
      })
    );
    widget.emit('callback', 'token-1');
    expect(form.button.disabled).toBe(false);
  });

  it('嚴格模式重複掛載時只插入一次腳本、只建立一個元件', async () => {
    render(
      <React.StrictMode>
        <ContactForm
          locale="zh-tw"
          subjects={['合作']}
          turnstileSiteKey="site"
        />
      </React.StrictMode>
    );
    expect(document.querySelectorAll('script')).toHaveLength(1);
    const widget = fakeTurnstile();
    await act(
      async () =>
        void document.querySelector('script')!.dispatchEvent(new Event('load'))
    );
    expect(widget.api.render).toHaveBeenCalledTimes(1);
  });

  it('腳本載入完成前卸載時不建立元件', async () => {
    const form = await setup('site');
    const script = document.querySelector('script')!;
    form.unmount();
    const widget = fakeTurnstile();
    await act(async () => void script.dispatchEvent(new Event('load')));
    expect(widget.api.render).not.toHaveBeenCalled();
  });

  it('腳本載入失敗時顯示訊息，重新掛載會重試', async () => {
    const first = await setup('site');
    const script = document.querySelector('script')!;
    expect(script.src).toContain('turnstile/v0/api.js?render=explicit');
    await act(async () => void script.dispatchEvent(new Event('error')));
    expect(first.getByRole('status').textContent).toContain('直接聯絡方式');
    expect(first.button.disabled).toBe(true);
    expect(document.querySelector('script')).toBeNull();
    first.unmount();

    await setup('site');
    expect(document.querySelectorAll('script')).toHaveLength(1);
    await act(
      async () =>
        void document.querySelector('script')!.dispatchEvent(new Event('error'))
    );
  });
});
