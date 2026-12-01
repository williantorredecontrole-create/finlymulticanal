// Adaptador da Evolution API (WhatsApp via Baileys).
// Outros canais (Meta oficial, Telegram, etc.) terao arquivos parecidos nesta pasta.

const baseUrl = () => (process.env.EVOLUTION_URL || '').replace(/\/+$/, '');
const enc = encodeURIComponent;

// Evolution travada nao pode prender o worker de campanhas: 25 s nas chamadas comuns, 60 s nas de midia.
const timeoutFor = (path) => (/sendMedia|sendWhatsAppAudio|getBase64FromMediaMessage/.test(path) ? 60000 : 25000);

async function call(path, { method = 'POST', body } = {}) {
  const res = await fetch(`${baseUrl()}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      apikey: process.env.EVOLUTION_API_KEY || '',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutFor(path)),
  });

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }

  if (!res.ok) {
    const err = new Error(`Evolution ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// number pode ser telefone (5562999999999) ou JID (5562999999999@s.whatsapp.net)
// delay (ms): tempo de "digitando..." antes de enviar. Nas respostas de atendentes usamos 0 (sem espera).
export async function sendText(instance, number, text, { delay } = {}) {
  const body = { number, text };
  if (delay !== undefined) body.delay = delay;
  const data = await call(`/message/sendText/${enc(instance)}`, { body });
  return { externalId: data?.key?.id || null, raw: data };
}

// Imagem, video ou documento. media = base64 puro.
export async function sendMedia(instance, number, { mediatype, mimetype, fileName, caption, base64 }) {
  const body = { number, mediatype, mimetype, media: base64 };
  if (caption) body.caption = caption;
  // Peculiaridade da Evolution: imagem usa "filename" (minusculo); video e documento usam "fileName".
  if (mediatype === 'image') body.filename = fileName;
  else body.fileName = fileName;
  const data = await call(`/message/sendMedia/${enc(instance)}`, { body });
  return { externalId: data?.key?.id || null, raw: data };
}

// Audio como mensagem de voz. "encoding" converte para o formato do WhatsApp.
export async function sendAudio(instance, number, { mimetype, base64 }) {
  const data = await call(`/message/sendWhatsAppAudio/${enc(instance)}`, {
    body: { number, audio: `data:${mimetype};base64,${base64}`, encoding: true },
  });
  return { externalId: data?.key?.id || null, raw: data };
}

// Baixa a midia de uma mensagem recebida (devolve { base64, mimetype, fileName, ... }).
// 1a tentativa: manda a mensagem completa (nao depende do banco da Evolution e evita um
// erro conhecido com audios); 2a tentativa: so a chave.
export async function getMediaBase64(instance, key, message) {
  const attempts = [];
  if (message) attempts.push({ message: { key, message }, convertToMp4: false });
  attempts.push({ message: { key: { id: key.id } }, convertToMp4: false });

  let lastErr = new Error('Evolution nao devolveu a midia');
  for (const body of attempts) {
    try {
      const r = await call(`/chat/getBase64FromMediaMessage/${enc(instance)}`, { body });
      if (r?.base64) return r;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

// Confirma quais numeros existem no WhatsApp e devolve o endereco (JID) verdadeiro de cada um:
// [{ exists, jid, number }]
export async function checkNumbers(instance, numbers) {
  const data = await call(`/chat/whatsappNumbers/${enc(instance)}`, { body: { numbers } });
  return Array.isArray(data) ? data : [];
}

// ---------- instancias (numeros conectados) ----------

const WEBHOOK_EVENTS = ['QRCODE_UPDATED', 'CONNECTION_UPDATE', 'MESSAGES_UPSERT', 'MESSAGES_UPDATE'];

const webhookBlock = (url) => ({ url, byEvents: false, base64: false, events: WEBHOOK_EVENTS });

// Cria a instancia ja com o webhook apontando para o Finly. Devolve { instance, hash, qrcode }.
export async function createInstance(instance, { webhookUrl } = {}) {
  const body = { instanceName: instance, qrcode: true, integration: 'WHATSAPP-BAILEYS' };
  if (webhookUrl) body.webhook = webhookBlock(webhookUrl);
  return call('/instance/create', { body });
}

// Pede um QR Code novo. Devolve { base64, code, pairingCode } (ou {} se ja estiver conectado).
export async function connectInstance(instance) {
  return call(`/instance/connect/${enc(instance)}`, { method: 'GET' });
}

// "open" (conectado) | "connecting" | "close" (desconectado)
export async function instanceState(instance) {
  const data = await call(`/instance/connectionState/${enc(instance)}`, { method: 'GET' });
  return data?.instance?.state || data?.state || 'close';
}

export const logoutInstance = (instance) => call(`/instance/logout/${enc(instance)}`, { method: 'DELETE' });
export const deleteInstance = (instance) => call(`/instance/delete/${enc(instance)}`, { method: 'DELETE' });

// Evolution v2.3.7 responde 404 em PUT /instance/restart/:instance; versoes antigas so aceitam PUT.
// Tenta POST primeiro e cai para PUT se a rota nao existir (404/405).
export async function restartInstance(instance) {
  const path = `/instance/restart/${enc(instance)}`;
  try {
    return await call(path, { method: 'POST' });
  } catch (e) {
    if (e.status !== 404 && e.status !== 405) throw e;
    return call(path, { method: 'PUT' });
  }
}

// Aponta o webhook da instancia para o Finly (as versoes da Evolution usam rotas diferentes: tenta as duas).
export async function setWebhook(instance, url) {
  const body = { webhook: { enabled: true, ...webhookBlock(url) } };
  try {
    return await call(`/webhook/set/${enc(instance)}`, { body });
  } catch (e) {
    if (e.status !== 404) throw e;
    return call(`/event/webhook/set/${enc(instance)}`, { body });
  }
}

export async function connectionState(instance) {
  return call(`/instance/connectionState/${enc(instance)}`, { method: 'GET' });
}
