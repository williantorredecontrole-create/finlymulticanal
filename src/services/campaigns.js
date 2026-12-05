import { supabase } from '../db.js';
import {
  getOrCreateConversation,
  resolveJid,
  sendMediaMessage,
  sendTemplateMessage,
  sendTextMessage,
} from './messaging.js';
import { downloadMedia } from './media.js';
import { decryptSecret } from './secrets.js';

// Motor de disparos. Roda dentro do proprio servidor: a cada 1 segundo olha as
// campanhas "running" e envia no maximo 1 mensagem por campanha, respeitando:
//  - agendamento (scheduled_at) e data limite (expires_at)
//  - dias da semana (allowed_days: 0 = domingo ... 6 = sabado, horario de Brasilia)
//  - delay aleatorio entre mensagens (min_delay_sec a max_delay_sec)
//  - limite diario (daily_limit)
//  - janela de horario (window_start a window_end, horario de Brasilia)
//  - so contatos com opt-in e que nao pediram para sair
//  - auto-protecao de qualidade na API oficial da Meta (quality_guard)

const TZ = 'America/Sao_Paulo';
// A v21.0 deixa de existir em 21/01/2027: troque pela variavel de ambiente META_GRAPH_VERSION.
const GRAPH_VERSION = process.env.META_GRAPH_VERSION || 'v21.0';
const QUALITY_EVERY = 25; // consulta a qualidade a cada N envios

const nextAt = new Map(); // campanha -> proximo envio permitido (ms)
const failStreak = new Map(); // campanha -> falhas seguidas
const mediaCache = new Map(); // campanha -> { path, buffer } (baixa o anexo uma vez so)
const sinceQualityCheck = new Map(); // campanha -> envios desde a ultima consulta de qualidade
let busy = false;

const rand = (a, b) => a + Math.random() * (b - a);

function delayMs(c) {
  const min = Number(c.min_delay_sec ?? c.min_delay_s ?? 3);
  const max = Math.max(min, Number(c.max_delay_sec ?? c.max_delay_s ?? 8));
  return rand(min, max) * 1000;
}

function brtHour() {
  const h = new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hour12: false, timeZone: TZ }).format(new Date());
  return Number(h) % 24;
}

const brtYmd = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date()); // AAAA-MM-DD

function brtDayStartISO() {
  return new Date(`${brtYmd()}T00:00:00-03:00`).toISOString();
}

const brtWeekday = () => new Date(`${brtYmd()}T12:00:00Z`).getUTCDay(); // 0 = domingo

// Texto da mensagem:
//  {Ola|Oi|Bom dia} -> sorteia uma das opcoes (varia o texto de cada envio)
//  {nome}           -> primeiro nome do contato
// Primeiro nome arrumado ("MARIA SILVA" -> "Maria"). Sem nome: "cliente" (a Meta nao aceita variavel vazia).
export function firstNameOf(name) {
  let first = String(name || '').trim().split(/\s+/)[0] || '';
  if (!first) return 'cliente';
  if (first === first.toUpperCase() || first === first.toLowerCase()) first = first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
  else first = first.charAt(0).toUpperCase() + first.slice(1);
  return first;
}

// Valores das variaveis do modelo ({{1}}, {{2}}...) para um contato.
// spec: ["first_name", "full_name", "text:texto fixo"]
export function buildTemplateParams(spec, contact) {
  return (spec || []).map((p) => {
    if (p === 'first_name') return firstNameOf(contact?.name);
    if (p === 'full_name') return String(contact?.name || '').trim() || 'cliente';
    return String(p).startsWith('text:') ? String(p).slice(5) : String(p);
  });
}

export function renderMessage(template, contact) {
  let t = String(template || '');
  t = t.replace(/\{([^{}|]+(?:\|[^{}]+)+)\}/g, (_m, opts) => {
    const list = opts.split('|');
    return list[Math.floor(Math.random() * list.length)];
  });
  let first = String(contact?.name || '').trim().split(/\s+/)[0] || '';
  // Planilhas costumam vir em MAIUSCULAS (ou minusculas): arruma para "Maria". Nomes ja bem escritos ficam como estao.
  if (first && (first === first.toUpperCase() || first === first.toLowerCase())) {
    first = first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
  } else if (first) {
    first = first.charAt(0).toUpperCase() + first.slice(1);
  }
  t = t.replace(/\{nome\}/gi, first);
  return t.replace(/[ \t]{2,}/g, ' ').replace(/ ([,.!?])/g, '$1').trim();
}

// ---------- auto-protecao de qualidade (Meta) ----------

// Onde o canal guarda o ID do numero e o token. CONFIRA com o seu messaging.js.
function metaCredentials(channel) {
  const cfg = channel.config || {};
  const cred = channel.credentials || {};
  let decrypted = null;
  const enc = cfg.token_enc || cred.token_enc;
  if (enc) {
    try {
      decrypted = decryptSecret(enc);
    } catch (e) {
      console.error('Falha ao decifrar o token do canal:', e.message);
    }
  }
  return {
    phoneNumberId: cfg.phone_number_id || cfg.phoneNumberId || cred.phone_number_id || cred.phoneNumberId || channel.phone_number_id,
    token:
      decrypted ||
      cfg.access_token || cfg.accessToken || cfg.token ||
      cred.access_token || cred.accessToken || cred.token ||
      process.env.META_ACCESS_TOKEN || process.env.META_TOKEN || process.env.WHATSAPP_TOKEN,
  };
}

async function fetchQuality(channel) {
  const { phoneNumberId, token } = metaCredentials(channel);
  if (!phoneNumberId || !token) throw new Error('ID do numero ou token da Meta nao encontrado no canal');

  const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${phoneNumberId}?fields=quality_rating,status`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(8000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message || `Meta respondeu ${res.status}`);
  return { rating: String(body.quality_rating || 'UNKNOWN').toUpperCase(), status: body.status || null };
}

async function saveQuality(channelId, quality) {
  // Le de novo antes de gravar para nao apagar outras chaves de config alteradas nesse meio-tempo
  const { data, error } = await supabase.from('channels').select('config').eq('id', channelId).maybeSingle();
  if (error) throw error;
  const config = {
    ...(data?.config || {}),
    quality_rating: quality.rating,
    quality_status: quality.status,
    quality_checked_at: new Date().toISOString(),
  };
  const { error: e2 } = await supabase.from('channels').update({ config }).eq('id', channelId);
  if (e2) throw e2;
}

export function qualityBlockReason(guard, rating) {
  if (guard === 'off') return null;
  const blocked = rating === 'RED' || (guard === 'yellow' && rating === 'YELLOW');
  if (!blocked) return null;
  const nivel = rating === 'RED' ? 'BAIXA (vermelha)' : 'MÉDIA (amarela)';
  return (
    `Campanha pausada automaticamente: a qualidade do número na Meta está ${nivel}. ` +
    'Isso costuma acontecer quando clientes bloqueiam ou denunciam as mensagens. ' +
    'Aguarde a qualidade se recuperar (a Meta avalia os últimos 7 dias), revise o público e o texto do modelo e depois retome o disparo.'
  );
}

// Retorna { reason: motivo do bloqueio ou null, warning: aviso quando nao deu para consultar }
async function checkQuality(c, channel) {
  const guard = c.quality_guard || 'yellow';
  if (channel.driver !== 'meta_cloud' || guard === 'off') return { reason: null, warning: null };

  let quality;
  try {
    quality = await fetchQuality(channel);
  } catch (e) {
    console.error(`Qualidade do numero (campanha ${c.id}):`, e.message);
    // Sem resposta da Meta: vale a ultima leitura, se tiver menos de 24 h
    const checked = Date.parse(channel.config?.quality_checked_at || '');
    const recent = Date.now() - checked < 24 * 3600 * 1000;
    return {
      reason: recent ? qualityBlockReason(guard, channel.config?.quality_rating) : null,
      warning: `Atenção: não foi possível consultar a qualidade na Meta (${e.message}). A auto-proteção não está confirmada.`,
    };
  }
  try {
    await saveQuality(channel.id, quality);
  } catch (e) {
    console.error('Qualidade nao gravada no canal:', e.message);
  }
  return { reason: qualityBlockReason(guard, quality.rating), warning: null };
}

async function pauseCampaign(id, reason) {
  const { error } = await supabase
    .from('campaigns')
    .update({ status: 'paused', pause_reason: reason, note: reason })
    .eq('id', id)
    .eq('status', 'running');
  if (error) console.error(`Campanha ${id} nao foi pausada:`, error.message);
}

// Inicia ou retoma uma campanha. Se a qualidade ja estiver bloqueada, ela fica pausada com o motivo.
export async function startCampaign(campaignId) {
  const { data: c, error } = await supabase.from('campaigns').select('*').eq('id', campaignId).maybeSingle();
  if (error) throw error;
  if (!c) throw Object.assign(new Error('campanha nao encontrada'), { httpStatus: 404 });
  if (c.expires_at && Date.parse(c.expires_at) <= Date.now()) {
    throw Object.assign(new Error('a data limite desta campanha ja passou; duplique para criar uma nova'), { httpStatus: 400 });
  }
  const { data: channel, error: eCh } = await supabase.from('channels').select('*').eq('id', c.channel_id).maybeSingle();
  if (eCh) throw eCh;
  if (!channel) throw Object.assign(new Error('canal nao encontrado'), { httpStatus: 400 });

  const { reason, warning } = await checkQuality(c, channel);
  const patch = reason
    ? { status: 'paused', pause_reason: reason, note: reason }
    : { status: 'running', pause_reason: null, note: warning };

  const { error: e2 } = await supabase
    .from('campaigns')
    .update(patch)
    .eq('id', c.id)
    .in('status', ['draft', 'paused', 'running']);
  if (e2) throw e2;

  nextAt.delete(c.id);
  failStreak.delete(c.id);
  if (reason) sinceQualityCheck.delete(c.id);
  else sinceQualityCheck.set(c.id, 0); // acabou de consultar
  return { status: patch.status, pause_reason: patch.pause_reason, warning };
}

// ---------- envio ----------

async function nextRecipient(campaignId) {
  const { data, error } = await supabase
    .from('campaign_recipients')
    .select('id, contact:contacts(id,name,phone,jid,opt_in,opted_out)')
    .eq('campaign_id', campaignId)
    .eq('status', 'pending')
    .order('seq', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data;
}

async function markRecipient(id, status, error = null) {
  await supabase.from('campaign_recipients').update({ status, error }).eq('id', id);
}

const templateCache = new Map(); // campanha -> modelo

async function campaignTemplate(c) {
  const key = `${c.id}|${c.template_name}|${c.template_language}`;
  const hit = templateCache.get(c.id);
  if (hit && hit.key === key) return hit.template;
  const { data: t } = await supabase
    .from('message_templates')
    .select('*')
    .eq('channel_id', c.channel_id)
    .eq('name', c.template_name)
    .eq('language', c.template_language)
    .maybeSingle();
  if (!t || t.status !== 'APPROVED') throw new Error('modelo nao encontrado ou nao esta aprovado');
  templateCache.set(c.id, { key, template: t });
  return t;
}

async function campaignMedia(c) {
  const hit = mediaCache.get(c.id);
  if (hit && hit.path === c.media_path) return hit;
  const entry = { path: c.media_path, buffer: await downloadMedia(c.media_path) };
  mediaCache.set(c.id, entry);
  return entry;
}

const isTelegramContact = (contact) => /^-?\d+@telegram$/.test(contact?.jid || '');

// Erros do Telegram que sao do destinatario (nao indicam canal com problema)
const TELEGRAM_UNREACHABLE = /bot was blocked|chat not found|user is deactivated|can't initiate conversation/i;

const countSend = (id) => sinceQualityCheck.set(id, (sinceQualityCheck.get(id) || 0) + 1);

async function markSent(recipientId, msgId) {
  // Se a entrega/leitura ja chegou pelo webhook, aproveita o status mais avancado
  const { data: m } = await supabase.from('messages').select('status').eq('id', msgId).maybeSingle();
  const status = ['sent', 'delivered', 'read'].includes(m?.status) ? m.status : 'sent';
  await supabase
    .from('campaign_recipients')
    .update({ status, sent_at: new Date().toISOString(), message_id: msgId, error: null })
    .eq('id', recipientId);
}

async function sendOne(c, channel, recipient, contact, media) {
  const text = renderMessage(c.message_body, contact);
  try {
    if (channel.driver === 'meta_cloud') {
      // WhatsApp oficial: envia o MODELO aprovado (nao ha consulta previa de numero)
      const template = await campaignTemplate(c);
      const conversation = await getOrCreateConversation(channel.id, `${contact.phone}@s.whatsapp.net`, contact.id);
      countSend(c.id);
      const msg = await sendTemplateMessage({
        channel,
        conversation,
        template,
        params: buildTemplateParams(c.template_params, contact),
        campaignId: c.id,
      });
      await markSent(recipient.id, msg.id);
    } else {
      // Telegram: o chat_id ja e o endereco, sem consulta de numero.
      // WhatsApp: confirma o endereco real (com ou sem o nono digito). Sem WhatsApp = ignora.
      const jid = channel.driver === 'telegram' ? contact.jid : await resolveJid(channel, contact.phone);
      if (!jid) {
        await markRecipient(recipient.id, 'skipped', 'sem WhatsApp');
        nextAt.set(c.id, Date.now() + 2000); // so uma consulta a cada 2 s, sem esperar o delay inteiro
        return;
      }
      const conversation = await getOrCreateConversation(channel.id, jid, contact.id);
      // Com anexo, o texto vira a legenda do arquivo.
      // sendText/sendMediaMessage entregam pelo driver do canal (telegramDriver no Telegram) e gravam o historico.
      const msg = media
        ? await sendMediaMessage({
            channel,
            conversation,
            buffer: media.buffer,
            mime: c.media_mime,
            fileName: c.media_name,
            caption: text,
            campaignId: c.id,
            existingPath: c.media_path,
          })
        : await sendTextMessage({ channel, conversation, text, campaignId: c.id });
      await markSent(recipient.id, msg.id);
    }
    failStreak.set(c.id, 0);
  } catch (e) {
    if (channel.driver === 'telegram' && TELEGRAM_UNREACHABLE.test(String(e.message))) {
      await markRecipient(recipient.id, 'skipped', String(e.message).slice(0, 300));
      nextAt.set(c.id, Date.now() + 2000);
      return;
    }
    await markRecipient(recipient.id, 'failed', String(e.message).slice(0, 300));
    const n = (failStreak.get(c.id) || 0) + 1;
    failStreak.set(c.id, n);
    if (n >= 3) {
      await pauseCampaign(
        c.id,
        `Pausada automaticamente: 3 falhas seguidas. Confira se o ${channel.driver === 'telegram' ? 'Telegram' : 'WhatsApp'} esta conectado e inicie de novo.`
      );
      failStreak.set(c.id, 0);
    }
  }
  // Delay aleatorio ate a proxima mensagem
  nextAt.set(c.id, Date.now() + delayMs(c));
}

async function processCampaign(c) {
  if (c.expires_at && Date.parse(c.expires_at) <= Date.now()) {
    const reason = 'Campanha encerrada: a data limite foi atingida. Quem ficou na fila não recebeu.';
    await supabase
      .from('campaigns')
      .update({ status: 'done', pause_reason: reason, note: reason })
      .eq('id', c.id)
      .eq('status', 'running');
    return;
  }
  if (c.scheduled_at && Date.parse(c.scheduled_at) > Date.now()) return; // ainda nao chegou a hora
  if ((nextAt.get(c.id) || 0) > Date.now()) return;

  if (Array.isArray(c.allowed_days) && !c.allowed_days.includes(brtWeekday())) return; // dia nao permitido

  const hour = brtHour();
  if (hour < c.window_start || hour >= c.window_end) return; // fora do horario permitido

  const { count } = await supabase
    .from('campaign_recipients')
    .select('id', { count: 'exact', head: true })
    .eq('campaign_id', c.id)
    .in('status', ['sent', 'delivered', 'read'])
    .gte('sent_at', brtDayStartISO());
  if ((count || 0) >= c.daily_limit) return; // limite do dia atingido; continua amanha

  const { data: channel } = await supabase.from('channels').select('*').eq('id', c.channel_id).maybeSingle();
  if (!channel) {
    await pauseCampaign(c.id, 'Canal nao encontrado.');
    return;
  }

  if (channel.driver === 'instagram') {
    await pauseCampaign(c.id, 'O Instagram nao permite disparo em massa.');
    return;
  }

  let media = null;
  if (c.media_path && channel.driver !== 'meta_cloud') {
    try {
      media = await campaignMedia(c);
    } catch (e) {
      await pauseCampaign(c.id, 'Nao foi possivel carregar o arquivo anexo: ' + e.message);
      return;
    }
  }

  // Contatos ignorados (sem opt-in, descadastrados, sem telefone) nao geram espera
  for (let i = 0; i < 50; i++) {
    const r = await nextRecipient(c.id);
    if (!r) {
      await supabase.from('campaigns').update({ status: 'done', note: null, pause_reason: null }).eq('id', c.id);
      nextAt.delete(c.id);
      return;
    }
    const contact = r.contact;
    const telegram = channel.driver === 'telegram';
    if (!contact || (telegram ? !isTelegramContact(contact) : !contact.phone)) {
      await markRecipient(r.id, 'failed', telegram ? 'sem chat_id do Telegram' : 'sem telefone');
      continue;
    }
    if (contact.opted_out) {
      await markRecipient(r.id, 'skipped', 'descadastrado');
      continue;
    }
    if (!contact.opt_in) {
      await markRecipient(r.id, 'skipped', 'sem opt-in');
      continue;
    }

    // Antes do 1o envio (inclusive apos reiniciar o servidor) e depois a cada 25
    if (channel.driver === 'meta_cloud' && c.quality_guard !== 'off') {
      const since = sinceQualityCheck.get(c.id);
      if (since === undefined || since >= QUALITY_EVERY) {
        const { reason, warning } = await checkQuality(c, channel);
        if (reason) {
          sinceQualityCheck.delete(c.id);
          await pauseCampaign(c.id, reason);
          return;
        }
        sinceQualityCheck.set(c.id, 0);
        await supabase.from('campaigns').update({ note: warning }).eq('id', c.id);
      }
    }

    await sendOne(c, channel, r, contact, media);
    return;
  }
}

export function startCampaignWorker() {
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const { data: running, error } = await supabase.from('campaigns').select('*').eq('status', 'running');
      if (error) throw error;
      for (const c of running || []) {
        try {
          await processCampaign(c);
        } catch (e) {
          console.error(`Campanha ${c.id}:`, e.message);
        }
      }
      // Libera da memoria o anexo de campanhas que nao estao mais rodando
      const ids = new Set((running || []).map((c) => c.id));
      for (const map of [mediaCache, templateCache, nextAt, failStreak, sinceQualityCheck]) {
        for (const id of map.keys()) if (!ids.has(id)) map.delete(id);
      }
    } catch (e) {
      console.error('Worker de campanhas:', e.message);
    } finally {
      busy = false;
    }
  }, 1000);
  console.log('Motor de campanhas ligado.');
}
