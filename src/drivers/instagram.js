import { decryptSecret } from '../services/secrets.js';

// Driver "Instagram Direct" (Instagram Messaging API da Meta, via Graph API).
// Regra da Meta: so e possivel responder ate 24 h depois da ultima mensagem do cliente (messaging_type RESPONSE).
// Instagram nao aceita legenda em midia, documento nem modelo (template).

const WINDOW_MS = 24 * 60 * 60 * 1000;
const TEXT_MAX_BYTES = 1000; // limite da Meta por mensagem de texto (UTF-8)
const MEDIA_KINDS = ['image', 'video', 'audio'];
const MEDIA_MAX = { image: 8 * 1024 * 1024, video: 25 * 1024 * 1024, audio: 25 * 1024 * 1024 };

const graphBase = () => (process.env.META_GRAPH_URL || 'https://graph.facebook.com').replace(/\/+$/, '');
const versionOf = (channel) => channel.config?.graph_version || process.env.INSTAGRAM_GRAPH_VERSION || 'v21.0';

const FRIENDLY = {
  190: 'token de acesso invalido ou expirado',
  10: 'permissao negada (o app precisa de instagram_manage_messages e a conta precisa liberar acesso as mensagens)',
  200: 'permissao negada (confira as permissoes do aplicativo e do token)',
  100: 'a Meta recusou um dado enviado (confira os campos)',
  551: 'o cliente nao esta disponivel para receber mensagens agora',
  368: 'a conta foi temporariamente bloqueada por violar politicas da Meta',
  4: 'limite de chamadas do aplicativo atingido: tente em alguns minutos',
  17: 'limite de chamadas atingido: tente em alguns minutos',
  32: 'limite de chamadas atingido: tente em alguns minutos',
  613: 'limite de chamadas atingido: tente em alguns minutos',
};
const FRIENDLY_SUB = {
  2534022: 'fora da janela de 24 h: o cliente precisa enviar uma nova mensagem',
  2018001: 'cliente nao encontrado (ele ainda nao conversou com esta conta?)',
};

export function describeInstagramError(e = {}) {
  const base = FRIENDLY_SUB[e.error_subcode] || FRIENDLY[e.code] || e.error_user_msg || e.message || 'erro desconhecido';
  return e.code ? `${base} (codigo ${e.code})` : base;
}

function igError(status, data) {
  const e = data?.error || {};
  const err = Object.assign(new Error(`Instagram: ${describeInstagramError(e)}`), { status: 400, code: e.code, upstream: status });
  if (e.error_subcode === 2534022) Object.assign(err, { status: 409, code: 'window_closed' });
  return err;
}

function creds(channel) {
  const c = channel.config || {};
  if (!c.ig_business_id || !c.token_enc) throw Object.assign(new Error('canal Instagram sem ID da conta ou token'), { status: 400 });
  return { token: decryptSecret(c.token_enc), igId: c.ig_business_id };
}

async function parse(res) {
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) throw igError(res.status, data);
  return data;
}

async function graph(channel, path, { method = 'GET', body, timeout = 25000 } = {}) {
  const { token } = creds(channel);
  const headers = { Authorization: `Bearer ${token}` };
  let payload;
  if (body) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const url = `${graphBase()}/${versionOf(channel)}/${String(path).replace(/^\/+/, '')}`;
  return parse(await fetch(url, { method, headers, body: payload, signal: AbortSignal.timeout(timeout) }));
}

// Quebra um texto em partes de ate 1000 bytes (o Instagram recusa mensagens maiores), cortando em quebra de linha/espaco.
export function splitText(text, max = TEXT_MAX_BYTES) {
  const out = [];
  let rest = String(text || '').trim();
  while (rest) {
    if (Buffer.byteLength(rest) <= max) { out.push(rest); break; }
    // maior pedaco que cabe
    let end = Math.min(rest.length, max);
    while (end > 0 && Buffer.byteLength(rest.slice(0, end)) > max) end--;
    let cut = Math.max(rest.lastIndexOf('\n', end), rest.lastIndexOf(' ', end));
    if (cut < end * 0.5) cut = end; // palavra gigante: corta seco
    const piece = rest.slice(0, cut).trim();
    if (piece) out.push(piece);
    rest = rest.slice(cut).trim();
  }
  return out;
}

const failedProfiles = new Map(); // canal:usuario -> ate quando nao tentar de novo

export const instagramDriver = {
  name: 'instagram',
  label: 'Instagram Direct',
  needsMediaUrl: true, // a Meta baixa a midia de um link: o servidor gera um link temporario
  windowMs: WINDOW_MS,
  windowClosedMessage:
    'Janela de 24 h do Instagram encerrada: so e possivel responder ate 24 horas depois da ultima mensagem do cliente. Aguarde ele escrever de novo.',

  canSendFreeText(_channel, conversation) {
    const t = conversation?.last_inbound_at ? new Date(conversation.last_inbound_at).getTime() : 0;
    return !!t && Date.now() - t < WINDOW_MS;
  },

  async sendText(channel, to, text) {
    const parts = splitText(text);
    if (!parts.length) throw Object.assign(new Error('mensagem vazia'), { status: 400 });
    let first = null;
    for (const part of parts) {
      const data = await graph(channel, 'me/messages', {
        method: 'POST',
        body: { recipient: { id: String(to) }, messaging_type: 'RESPONSE', message: { text: part } },
      });
      if (!first) first = data?.message_id || null;
    }
    return { externalId: first };
  },

  async sendMedia(channel, to, { kind, caption, buffer, mediaUrl }) {
    if (!MEDIA_KINDS.includes(kind)) {
      throw Object.assign(new Error('o Instagram so aceita imagem, video e audio (documentos nao sao suportados)'), { status: 400 });
    }
    if (buffer && buffer.length > MEDIA_MAX[kind]) {
      throw Object.assign(new Error(`arquivo grande demais para o Instagram (maximo ${MEDIA_MAX[kind] / 1024 / 1024} MB para ${kind === 'image' ? 'imagem' : kind === 'video' ? 'video' : 'audio'})`), { status: 400 });
    }
    if (!mediaUrl) throw Object.assign(new Error('nao foi possivel gerar o link do arquivo para o Instagram'), { status: 500 });

    const data = await graph(channel, 'me/messages', {
      method: 'POST',
      body: {
        recipient: { id: String(to) },
        messaging_type: 'RESPONSE',
        message: { attachment: { type: kind, payload: { url: mediaUrl } } },
      },
      timeout: 60000,
    });
    // O Instagram nao tem legenda: o texto vai logo depois, como outra mensagem.
    if (caption && kind !== 'audio') {
      try {
        await instagramDriver.sendText(channel, to, caption);
      } catch (e) {
        console.error('Instagram: midia enviada, mas a legenda falhou:', e.message);
      }
    }
    return { externalId: data?.message_id || null };
  },

  async sendTemplate() {
    throw Object.assign(new Error('o Instagram nao usa modelos (templates)'), { status: 400 });
  },

  async resolveRecipient() {
    throw Object.assign(new Error('o Instagram nao envia por numero de telefone'), { status: 400 });
  },

  // Perfil de quem escreveu: { name, username, profilePic }. Falhas ficam 10 min sem nova tentativa.
  async fetchProfile(channel, userId) {
    const key = `${channel.id}:${userId}`;
    if ((failedProfiles.get(key) || 0) > Date.now()) return null;
    try {
      const d = await graph(channel, `${encodeURIComponent(userId)}?fields=name,username,profile_pic`, { timeout: 8000 });
      return { name: d.name || null, username: d.username || null, profilePic: d.profile_pic || null };
    } catch (e) {
      failedProfiles.set(key, Date.now() + 10 * 60 * 1000);
      throw e;
    }
  },

  // Baixa a midia que o cliente enviou (link da CDN da Meta; tenta sem token e depois com token)
  async downloadMedia(channel, url) {
    let res = await fetch(url, { signal: AbortSignal.timeout(60000) });
    if (res.status === 401 || res.status === 403) {
      const { token } = creds(channel);
      res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60000) });
    }
    if (!res.ok) throw new Error(`Instagram: nao foi possivel baixar a midia (${res.status})`);
    return { buffer: Buffer.from(await res.arrayBuffer()), mime: (res.headers.get('content-type') || '').split(';')[0].trim() || null };
  },

  async testConnection(channel) {
    const { igId } = creds(channel);
    return graph(channel, `${encodeURIComponent(igId)}?fields=username,name`);
  },
};
