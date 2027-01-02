import type { APIRoute } from 'astro';

import { handleUnlock, methodNotAllowed } from '../../../lib/loreVault/server';

export const prerender = false;

export const POST: APIRoute = (context) => handleUnlock(context);
export const ALL: APIRoute = () => methodNotAllowed();
