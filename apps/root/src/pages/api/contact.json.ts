export const prerender = false;

import type { APIRoute } from 'astro';

import {
  escapeHtml,
  messagePlainText,
  sanitizeMessageHtml,
} from '../../lib/contactMail';
import {
  getTurnstileConfig,
  verifyTurnstile,
  type TurnstileResult,
} from '../../lib/turnstile';
import { TURNSTILE_TOKEN_FIELD } from '../../lib/turnstileShared';

/** 寄件者必須使用寄信服務上已驗證的網域，否則請求會被拒絕 */
const MAIL_FROM =
  'Eternity Contact <noreply@mail.unforgettableeternalproject.com>';

const FIELD_LIMITS = {
  name: 100,
  email: 254,
  subject: 200,
  message: 20000,
} as const;

/** 驗證未通過時的回應；新增驗證結果時型別檢查會要求在此補上 */
const VERIFICATION_ERRORS: Record<
  Exclude<TurnstileResult, 'passed'>,
  { message: string; status: number }
> = {
  VERIFICATION_REQUIRED: { message: 'Verification required', status: 400 },
  VERIFICATION_FAILED: { message: 'Verification failed', status: 403 },
};

function jsonError(code: string, error: string, status: number): Response {
  return new Response(JSON.stringify({ error, code }), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const data: unknown = await request.json().catch(() => null);
    const fields =
      data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
    const name = typeof fields.name === 'string' ? fields.name.trim() : '';
    const email = typeof fields.email === 'string' ? fields.email.trim() : '';
    const subject =
      typeof fields.subject === 'string' ? fields.subject.trim() : '';
    const message =
      typeof fields.message === 'string' ? fields.message.trim() : '';

    // 驗證必填欄位
    if (!name || !email || !subject || !message) {
      return jsonError('MISSING_FIELDS', 'All fields are required', 400);
    }

    if (
      name.length > FIELD_LIMITS.name ||
      email.length > FIELD_LIMITS.email ||
      subject.length > FIELD_LIMITS.subject ||
      message.length > FIELD_LIMITS.message
    ) {
      return jsonError('FIELD_TOO_LONG', 'A field is too long', 400);
    }

    // 長度確認過後才解析訊息內容
    if (!messagePlainText(message)) {
      return jsonError('MISSING_FIELDS', 'All fields are required', 400);
    }

    // 姓名與主旨不可含換行
    if (/[\r\n]/.test(name) || /[\r\n]/.test(subject)) {
      return jsonError('INVALID_FIELD', 'Invalid field', 400);
    }

    // 驗證 email 格式
    // 這個位址會成為回信位址，只接受單一位址的寫法
    const emailRegex = /^[^\s@<>,;:"()]+@[^\s@<>,;:"()]+\.[^\s@<>,;:"()]+$/;
    if (!emailRegex.test(email)) {
      return new Response(
        JSON.stringify({
          error: 'Invalid email format',
          code: 'INVALID_EMAIL',
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // token 只能用一次，所以欄位檢查全部通過後才驗證
    const verification = await verifyTurnstile({
      config: getTurnstileConfig(locals.runtime?.env),
      token: fields[TURNSTILE_TOKEN_FIELD],
      remoteIp: request.headers.get('CF-Connecting-IP'),
      hostname: new URL(request.url).hostname,
    });
    // 只有明確通過才繼續，無法辨識的結果一律視為驗證失敗
    if (verification !== 'passed') {
      const code = Object.hasOwn(VERIFICATION_ERRORS, verification)
        ? verification
        : 'VERIFICATION_FAILED';
      const { message, status } = VERIFICATION_ERRORS[code];
      return jsonError(code, message, status);
    }

    // 開發環境：只記錄，不實際發送
    const isDev = import.meta.env.DEV;
    if (isDev) {
      console.log('📧 [DEV] Email would be sent:');
      console.log(`Subject: ${subject}`);
      console.log(`Message length: ${message.length}`);

      return new Response(
        JSON.stringify({
          success: true,
          message: 'Message sent successfully (dev mode)',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // 使用 Resend API 發送郵件（生產環境）
    // Cloudflare Pages: 私密環境變數通過 locals.runtime.env 訪問
    // 本地開發: 通過 import.meta.env 訪問
    const RESEND_API_KEY =
      (locals.runtime?.env?.RESEND_API_KEY as string | undefined) ||
      (import.meta.env.RESEND_API_KEY as string | undefined);

    if (!RESEND_API_KEY) {
      console.error('❌ RESEND_API_KEY environment variable not set');
      console.error(
        'Runtime env:',
        locals.runtime?.env ? 'available' : 'not available'
      );
      return new Response(
        JSON.stringify({
          error: 'Email service not configured.',
          code: 'SERVICE_NOT_CONFIGURED',
        }),
        { status: 500, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const safe = {
      name: escapeHtml(name),
      email: escapeHtml(email),
      subject: escapeHtml(subject),
      message: sanitizeMessageHtml(message),
    };

    const mailResponse = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: MAIL_FROM,
        to: ['ptyc4076@gmail.com'],
        reply_to: email,
        subject: `[Contact Form] ${subject}`,
        html: `
          <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #334155;">New Contact Form Submission</h2>
            <div style="background: #f8fafc; padding: 20px; border-radius: 8px; margin: 20px 0;">
              <p><strong>Name:</strong> ${safe.name}</p>
              <p><strong>Email:</strong> ${safe.email}</p>
              <p><strong>Subject:</strong> ${safe.subject}</p>
            </div>
            <div style="background: #ffffff; padding: 20px; border-left: 4px solid #3b82f6; margin: 20px 0;">
              <h3 style="margin-top: 0; color: #475569;">Message:</h3>
              <div>${safe.message}</div>
            </div>
            <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 30px 0;">
            <p style="color: #94a3b8; font-size: 14px;">Sent from Eternity Contact Form</p>
          </div>
        `,
      }),
    });

    if (!mailResponse.ok) {
      console.error('❌ Resend error, status:', mailResponse.status);
      return jsonError('SEND_FAILED', 'Failed to send email', 500);
    }

    return new Response(
      JSON.stringify({
        success: true,
        message: 'Message sent successfully',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  } catch (error) {
    console.error('Contact form error:', error);
    return new Response(
      JSON.stringify({
        error: 'Internal server error',
        code: 'INTERNAL_ERROR',
      }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    );
  }
};
