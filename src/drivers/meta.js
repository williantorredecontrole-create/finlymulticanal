import { decryptSecret } from '../services/secrets.js';
import { jidDigits } from '../services/phone.js';

// Driver "WhatsApp oficial" (WhatsApp Business Platform / Cloud API da Meta).
// Regra da Meta: texto livre so ate 24 h depois da ultima mensagem do cliente; fora disso, so modelo aprovado.

const WINDOW_MS = 24 * 60 * 60 * 1000;
const graphBase = () => (process.env.META_GRAPH_URL || 'https://graph.facebook.com').replace(/\/+$/, '');
const versionOf = (channel) => channel.config?.graph_version || process.env.META_GRAPH_VERSION || 'v24.0';

// Codigos de erro da Meta explicados em portugues
const FRIENDLY = {
  190: 'token de acesso invalido ou expirado',
  100: 'a Meta recusou um dado enviado (confira os campos)',
  131026: 'mensagem nao entregavel (o numero pode nao ter WhatsApp)',
  131047: 'fora da janela de 24 h: so e possivel enviar um modelo aprovado',
  131048: 'limite de mensagens indesejadas atingido',
  131049: 'a Meta nao entregou (limite de mensagens de marketing para este contato)',
  131051: 'tipo de mensagem nao suportado',
  131052: 'nao foi possivel baixar a midia enviada pelo cliente',
  131053: 'midia recusada (formato ou tamanho nao aceito)',
  131056: 'muitas mensagens para o mesmo contato em pouco tempo',
  132000: 'quantidade de variaveis diferente da do modelo',
  132001: 'modelo nao encontrado (nome ou idioma errado)',
  132005: 'texto do modelo ficou grande demais',
  132007: 'modelo recusado pela politica da Meta',
  132012: 'formato de variavel incorreto',
  132015: 'modelo pausado por baixa qualidade',
  132016: 'modelo desativado',
  133010: 'numero de telefone nao registrado na API oficial',
  130429: 'limite de envios por segundo atingido',
  131030: 'numero de destino nao esta na lista permitida (modo de teste)',
};

export function describeMetaError(e = {}) {
  const base = FRIENDLY[e.code] || e.error_data?.details || e.message || e.title || 'erro desconhecido';
  return e.code ? `${base} (codigo ${e.code})` : base;
}

function metaError(status, data) {
  const e = data?.error || {};
  return Object.assign(new Error(`Meta: ${describeMetaError(e)}`), { status: 400, code: e.code, upstream: status });
}

function creds(channel) {
  const c = channel.config || {};
  if (!c.phone_number_id || !c.token_enc) throw Object.assign(new Error('canal oficial sem Phone Number ID ou token'), { status: 400 });
  return { token: decryptSecret(c.token_enc), phoneNumberId: c.phone_number_id, wabaId: c.waba_id };
}

async function parse(res) {
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok) throw metaError(res.status, data);
  return data;
}

async function graph(channel, path, { method = 'GET', body, form } = {}) {
  const { token } = creds(channel);
  const headers = { Authorization: `Bearer ${token}` };
  let payload;
  if (form) payload = form;
  else if (body) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const url = `${graphBase()}/${versionOf(channel)}/${String(path).replace(/^\/+/, '')}`;
  return parse(await fetch(url, { method, headers, body: payload }));
}

const messageId = (data) => data?.messages?.[0]?.id || null;

// ---------- modelos (templates) ----------

// Le um modelo da Meta e diz se o Finly consegue usar (so variaveis numericas no corpo, sem midia no cabecalho,
// sem botao com variavel).
export function parseTemplate(t) {
  const comps = Array.isArray(t.components) ? t.components : [];
  const body = comps.find((c) => c.type === 'BODY');
  const header = comps.find((c) => c.type === 'HEADER');
  const buttons = comps.find((c) => c.type === 'BUTTONS');
  const bodyText = body?.text || '';
  const found = [...bodyText.matchAll(/\{\{\s*([^}\s]+)\s*\}\}/g)].map((m) => m[1]);
  const numeric = found.every((p) => /^\d+$/.test(p)) && t.parameter_format !== 'NAMED';

  let supported = !!body && numeric && t.category !== 'AUTHENTICATION';
  if (header && (header.format !== 'TEXT' || /\{\{/.test(header.text || ''))) supported = false;
  for (const b of buttons?.buttons || []) {
    if (['COPY_CODE', 'OTP', 'MPM', 'CATALOG', 'FLOW', 'SPM'].includes(b.type)) supported = false;
    if (b.type === 'URL' && /\{\{/.test(b.url || '')) supported = false;
  }
  return {
    name: t.name,
    language: t.language,
    category: t.category || null,
    status: t.status || 'UNKNOWN',
    body_text: bodyText,
    params_count: numeric && found.length ? Math.max(...found.map(Number)) : 0,
    header_format: header?.format || null,
    supported,
    components: comps,
  };
}

// "Ola {{1}}, sua parcela de {{2}}" + ["Maria", "R$ 50"] -> texto final
export function renderTemplateBody(bodyText, params = []) {
  return String(bodyText || '').replace(/\{\{\s*(\d+)\s*\}\}/g, (_m, n) => String(params[Number(n) - 1] ?? ''));
}

export const metaDriver = {
  name: 'meta_cloud',
  label: 'WhatsApp oficial (Meta)',

  // Texto livre so dentro de 24 h depois da ultima mensagem do cliente.
  canSendFreeText(_channel, conversation) {
    const t = conversation?.last_inbound_at ? new Date(conversation.last_inbound_at).getTime() : 0;
    return !!t && Date.now() - t < WINDOW_MS;
  },
  windowMs: WINDOW_MS,

  async sendText(channel, to, text) {
    const { phoneNumberId } = creds(channel);
    const data = await graph(channel, `${phoneNumberId}/messages`, {
      method: 'POST',
      body: {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: jidDigits(to),
        type: 'text',
        text: { preview_url: false, body: text },
      },
    });
    return { externalId: messageId(data) };
  },

  async sendMedia(channel, to, { kind, mime, fileName, caption, buffer }) {
    const { phoneNumberId } = creds(channel);
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', mime);
    form.append('file', new Blob([buffer], { type: mime }), fileName || 'arquivo');
    const up = await graph(channel, `${phoneNumberId}/media`, { method: 'POST', form });

    const node = { id: up.id };
    if (caption && kind !== 'audio') node.caption = caption;
    if (kind === 'document') node.filename = fileName || 'arquivo';
    const data = await graph(channel, `${phoneNumberId}/messages`, {
      method: 'POST',
      body: { messaging_product: 'whatsapp', recipient_type: 'individual', to: jidDigits(to), type: kind, [kind]: node },
    });
    return { externalId: messageId(data) };
  },

  async sendTemplate(channel, to, { name, language, params = [] }) {
    const { phoneNumberId } = creds(channel);
    const template = { name, language: { code: language } };
    if (params.length) {
      template.components = [{ type: 'body', parameters: params.map((p) => ({ type: 'text', text: String(p) })) }];
    }
    const data = await graph(channel, `${phoneNumberId}/messages`, {
      method: 'POST',
      body: { messaging_product: 'whatsapp', to: jidDigits(to), type: 'template', template },
    });
    return { externalId: messageId(data) };
  },

  // A Meta nao tem consulta de numero: envia direto. Quem nao tem WhatsApp volta como falha no status da mensagem.
  async resolveRecipient(_channel, phone) {
    return `${phone}@s.whatsapp.net`;
  },

  // Baixa a midia que o cliente enviou: 1) pede a URL; 2) baixa com o token.
  async downloadMedia(channel, mediaId) {
    const { token } = creds(channel);
    const info = await graph(channel, String(mediaId));
    const res = await fetch(info.url, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) throw new Error(`Meta: nao foi possivel baixar a midia (${res.status})`);
    return { buffer: Buffer.from(await res.arrayBuffer()), mime: info.mime_type };
  },

  // ---------- administracao ----------

  async testConnection(channel) {
    const { phoneNumberId } = creds(channel);
    return graph(channel, `${phoneNumberId}?fields=display_phone_number,verified_name,quality_rating,code_verification_status`);
  },

  // Assina o app nos eventos desta conta (necessario para receber mensagens no webhook)
  async subscribeApp(channel) {
    const { wabaId } = creds(channel);
    if (!wabaId) throw Object.assign(new Error('informe o ID da conta do WhatsApp Business (WABA)'), { status: 400 });
    return graph(channel, `${wabaId}/subscribed_apps`, { method: 'POST' });
  },

  async listTemplates(channel) {
    const { token, wabaId } = creds(channel);
    if (!wabaId) throw Object.assign(new Error('informe o ID da conta do WhatsApp Business (WABA)'), { status: 400 });
    const out = [];
    let data = await graph(channel, `${wabaId}/message_templates?limit=100&fields=name,language,status,category,components,parameter_format`);
    for (let page = 0; page < 20; page++) {
      out.push(...(data.data || []));
      const next = data.paging?.next;
      if (!next) break;
      data = await parse(await fetch(next, { headers: { Authorization: `Bearer ${token}` } }));
    }
    return out;
  },
};
