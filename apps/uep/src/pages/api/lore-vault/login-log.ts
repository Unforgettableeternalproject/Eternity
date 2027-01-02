import type { APIRoute } from 'astro';

import {
  handleLoginLog,
  methodNotAllowed,
} from '../../../lib/loreVault/server';

export const prerender = false;

export const POST: APIRoute = (context) => handleLoginLog(context);
export const ALL: APIRoute = () => methodNotAllowed();
