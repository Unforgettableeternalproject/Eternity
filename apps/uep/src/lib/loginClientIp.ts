/* global TextEncoder, crypto */
const IPV4_PATTERN =
  /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;

/** 只簽合法的 IPv4／IPv6 位址 */
function isIpAddress(ip: string): boolean {
  if (IPV4_PATTERN.test(ip)) return true;
  if (!ip.includes(':') || !/^[0-9a-f:.]+(%[\w.-]+)?$/i.test(ip)) return false;
  try {
    new URL(`http://[${ip.split('%')[0]}]`);
    return true;
  } catch {
    return false;
  }
}

/**
 * 後台登入由 Pages 伺服器端呼叫 content-api，Worker 看到的來源是 Pages 而非訪客。
 * 這裡附上訪客 IP 並以共用的 JWT_SECRET 簽章，讓登入節流能按實際來源計數。
 * 驗證端在 `workers/content-api/src/uep-throttle.ts` 的 `adminClientIp`。
 */
export async function loginClientIpHeaders(
  ip: string | null,
  secret: string | undefined,
  now = Math.floor(Date.now() / 1000)
): Promise<Record<string, string>> {
  if (!ip || !secret || !isIpAddress(ip)) return {};

  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign(
    'HMAC',
    key,
    encoder.encode(`login-ip:${now}:${ip}`)
  );

  return {
    'X-Eternity-Client-IP': ip,
    'X-Eternity-Client-IP-Time': String(now),
    'X-Eternity-Client-IP-Signature': Array.from(new Uint8Array(signature))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(''),
  };
}
