/* eslint-disable no-undef */
/** 管理員 JWT 的伺服器端驗證（與 Worker auth.ts 相同邏輯） */

export interface AdminJwtPayload {
  sub: string;
  role: string;
  display_name: string;
  iat: number;
  exp: number;
  jti: string;
}

function base64urlDecode(str: string): Uint8Array {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(padded);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export async function verifyJwt(
  token: string,
  secret: string
): Promise<AdminJwtPayload | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [header, body, sig] = parts;
  const data = `${header}.${body}`;
  const encoder = new TextEncoder();

  try {
    const key = await crypto.subtle.importKey(
      'raw',
      encoder.encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      new Uint8Array(base64urlDecode(sig)) as unknown as ArrayBuffer,
      encoder.encode(data)
    );
    if (!valid) return null;

    const payload: AdminJwtPayload = JSON.parse(
      new TextDecoder().decode(base64urlDecode(body))
    );

    if (payload.exp && payload.exp < Date.now() / 1000) return null;

    return payload;
  } catch {
    return null;
  }
}
