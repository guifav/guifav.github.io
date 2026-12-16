// Finalidades distintas. O segredo legado só verifica descadastros já emitidos.
import { normalizeEmail } from './email.ts';
import { decodeOrigem, encodeOrigem, type Origem } from './origem.ts';
import { MIN_SECRET, TTL_MS } from './token.ts';
import type { Env } from './index.ts';

const encoder = new TextEncoder();
const SAIR = 'curso-sair-v1\nchatgpt-no-dia-a-dia\n';
const ENTRAR = 'curso-entrar-v1\nchatgpt-no-dia-a-dia\n';

async function key(secret: string) {
  if (!secret) throw new Error('assinatura indisponível');
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

async function sign(secret: string, input: string) {
  if (!secret || secret.length < MIN_SECRET) throw new Error('assinatura indisponível');
  const sig = await crypto.subtle.sign('HMAC', await key(secret), encoder.encode(input));
  return Array.from(new Uint8Array(sig), b => b.toString(16).padStart(2, '0')).join('');
}

async function valid(secret: string | undefined, input: string, sig: string) {
  if (!secret || !/^[0-9a-f]{64}$/.test(sig)) return false;
  const bytes = Uint8Array.from(sig.match(/../g)!, b => parseInt(b, 16));
  return crypto.subtle.verify('HMAC', await key(secret), bytes, encoder.encode(input));
}

export async function saidaCurso(email: string, secret: string) {
  return new URLSearchParams({ email, token: 'v1.' + await sign(secret, SAIR + email) }).toString();
}

export async function validarSaida(params: URLSearchParams, env: Pick<Env, 'CONFIRM_SECRET' | 'DRIP_HMAC_SECRET'>) {
  const email = normalizeEmail(params.get('email') || '');
  const token = params.get('token') || '';
  if (!email || params.getAll('email').length !== 1 || params.getAll('token').length !== 1) return null;
  const ok = token.startsWith('v1.')
    ? env.CONFIRM_SECRET?.length >= MIN_SECRET && await valid(env.CONFIRM_SECRET, SAIR + email, token.slice(3))
    : await valid(env.DRIP_HMAC_SECRET, 'unsub:' + email, token);
  return ok ? email : null;
}

export async function entradaCurso(email: string, secret: string, now: number, origem: Origem) {
  const o = encodeOrigem(origem);
  const t = String(now);
  const s = await sign(secret, ENTRAR + [email, t, o].join('\n'));
  return new URLSearchParams({ email, t, o, s }).toString();
}

export async function validarEntrada(params: URLSearchParams, secret: string, now: number) {
  const email = normalizeEmail(params.get('email') || '');
  const o = params.get('o') || '';
  const t = params.get('t') || '';
  const issued = Number(t);
  if (!email || !secret || secret.length < MIN_SECRET || !/^\d{13}$/.test(t) || issued > now || now - issued >= TTL_MS) return null;
  if (!await valid(secret, ENTRAR + [email, t, o].join('\n'), params.get('s') || '')) return null;
  const origem = decodeOrigem(o);
  return origem && { email, issued, origem };
}
