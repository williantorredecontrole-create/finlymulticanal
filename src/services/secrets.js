import crypto from 'node:crypto';

// Guarda segredos (token da Meta, app secret) criptografados no banco (AES-256-GCM).
// A chave vem de SECRETS_KEY; se nao existir, usa a SUPABASE_SERVICE_ROLE_KEY.
// Dica: defina SECRETS_KEY no Railway (um texto longo qualquer) para a criptografia nao depender da chave do Supabase.
let cachedKey = null;
let cachedFrom = null;

function key() {
  const base = process.env.SECRETS_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!base) throw new Error('defina SECRETS_KEY (ou SUPABASE_SERVICE_ROLE_KEY) para guardar segredos');
  if (!cachedKey || cachedFrom !== base) {
    cachedKey = crypto.scryptSync(base, 'finly-secrets-v1', 32);
    cachedFrom = base;
  }
  return cachedKey;
}

export function encryptSecret(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), enc.toString('base64')].join(':');
}

export function decryptSecret(blob) {
  if (!blob) return '';
  try {
    const [v, iv, tag, enc] = String(blob).split(':');
    if (v !== 'v1') throw new Error('formato desconhecido');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(enc, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw new Error('nao foi possivel ler o token guardado (a chave de criptografia mudou?). Informe o token novamente em Conexoes.');
  }
}

// "EAAG....wxyz" -> "EAAG...wxyz" (para mostrar na tela sem expor)
export function maskSecret(s) {
  const v = String(s || '');
  return v.length <= 10 ? '***' : `${v.slice(0, 4)}...${v.slice(-4)}`;
}
