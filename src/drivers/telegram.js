import { decryptSecret } from '../services/secrets.js';

// Driver do Telegram Bot API. Sem dependencias externas (fetch, FormData e Blob nativos do Node 20).
// Telegram nao tem janela de 24h: windowMs = 0 (texto livre sempre).

const API = 'https://api.telegram.org';
const TIMEOUT_MS = 30000;
const MAX_TEXT = 4096;
const MAX_CAPTION = 1024;

function tokenOf(channel) {
  const enc = channel?.config?.token_enc;
  if (!enc) throw Object.assign(new Error('canal do Telegram sem token do bot'), { status: 400 });
  return decryptSecret(enc);
}

// O token vai na URL da API do Telegram: nunca deixa ele escapar em mensagens de erro.
const scrub = (msg, token) => String(msg).split(token).join('***');

function tgError(res, data, token) {
  const desc = scrub(data?.description || `HTTP ${res.status}`, token);
  const code = data?.error_code || res.status;
  const e = new Error(
    code === 401 || code === 404 ? `Telegram: token invalido ou bot removido (${desc})` : `Telegram: ${desc}`
  );
  e.status = code === 401 || code === 404 || code === 400 ? 400 : code === 429 ? 429 : 502;
  e.code = code;
  if (data?.parameters?.retry_after) e.retryAfter = data.parameters.retry_after;
  return e;
}

// Chamada a um metodo da Bot API. `form` (FormData) para envio de arquivos; senao JSON.
async function call(channel, method, payload, form) {
  const token = tokenOf(channel);
  let res, text;
  try {
    res = await fetch(`${API}/bot${token}/${method}`, {
      method: 'POST',
      headers: form ? undefined : { 'Content-Type': 'application/json' },
      body: form || JSON.stringify(payload || {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    text = await res.text();
  } catch (e) {
    throw Object.assign(new Error('Telegram nao respondeu: ' + scrub(e.message, token)), { status: 502 });
  }
  let data = null;
  try { data = JSON.parse(text); } catch { /* resposta nao-JSON */ }
  if (!res.ok || !data?.ok) throw tgError(res, data, token);
  return data.result;
}

const chunk = (s, n) => {
  const out = [];
  for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n));
  return out.length ? out : [''];
};

const guessKind = (mime) => {
  const m = String(mime || '');
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  return 'document';
};

export const telegramDriver = {
  label: 'Telegram',
  windowMs: 0, // sem janela de resposta
  canSendFreeText: () => true,
  needsMediaUrl: false, // a midia vai como arquivo (multipart), nao por URL

  // jid do Telegram = "<chat_id>@telegram". Aceita o contato/conversa (com jid) ou o proprio jid.
  resolveRecipient(contact) {
    const raw = typeof contact === 'string' ? contact : contact?.jid || contact?.telegram_id || '';
    return String(raw).replace(/@telegram$/, '');
  },

  async sendText(channel, to, text) {
    const parts = chunk(String(text ?? ''), MAX_TEXT); // o Telegram recusa mais de 4096 caracteres
    let last;
    for (const part of parts) last = await call(channel, 'sendMessage', { chat_id: to, text: part });
    return { externalId: String(last.message_id), raw: last };
  },

  // media = { kind?: 'image'|'video'|'audio'|'document', buffer: Buffer, mime, fileName, caption }
  async sendMedia(channel, to, media) {
    const kind = media.kind || media.type || guessKind(media.mime);
    const mime = media.mime || 'application/octet-stream';
    const isVoice = kind === 'audio' && /ogg|opus/i.test(mime); // OGG/Opus aparece como nota de voz
    const [method, field] = {
      image: ['sendPhoto', 'photo'],
      video: ['sendVideo', 'video'],
      audio: isVoice ? ['sendVoice', 'voice'] : ['sendAudio', 'audio'],
      document: ['sendDocument', 'document'],
    }[kind] || ['sendDocument', 'document'];

    const form = new FormData();
    form.append('chat_id', String(to));
    if (media.caption) form.append('caption', String(media.caption).slice(0, MAX_CAPTION));
    form.append(field, new Blob([media.buffer], { type: mime }), media.fileName || 'arquivo');

    const r = await call(channel, method, null, form);
    return { externalId: String(r.message_id), raw: r };
  },

  async testConnection(channel) {
    const r = await call(channel, 'getMe', {});
    return { bot_id: String(r.id), username: r.username || null, first_name: r.first_name || null };
  },

  async setWebhook(channel, url, secretToken) {
    return call(channel, 'setWebhook', {
      url,
      secret_token: secretToken,
      allowed_updates: ['message', 'edited_message'],
    });
  },

  async deleteWebhook(channel) {
    return call(channel, 'deleteWebhook', {});
  },

  // media = { mediaId: file_id, mime?, fileName? } -> { buffer, mime, name }
  async downloadMedia(channel, media) {
    const token = tokenOf(channel);
    const file = await call(channel, 'getFile', { file_id: media.mediaId });
    if (!file?.file_path) {
      throw new Error('Telegram nao liberou o arquivo (bots so baixam arquivos de ate 20 MB)');
    }
    let res;
    try {
      res = await fetch(`${API}/file/bot${token}/${file.file_path}`, { signal: AbortSignal.timeout(60000) });
    } catch (e) {
      throw new Error('Falha ao baixar a midia do Telegram: ' + scrub(e.message, token));
    }
    if (!res.ok) throw new Error(`Falha ao baixar a midia do Telegram (HTTP ${res.status})`);
    const buffer = Buffer.from(await res.arrayBuffer());
    return {
      buffer,
      mime: media.mime || res.headers.get('content-type') || 'application/octet-stream',
      name: media.fileName || file.file_path.split('/').pop(),
    };
  },
};
