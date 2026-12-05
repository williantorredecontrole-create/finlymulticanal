import crypto from 'node:crypto';
import { Router } from 'express';
import { supabase } from '../db.js';
import * as evolution from '../adapters/evolution.js';
import { metaDriver, parseTemplate, describeMetaError } from '../drivers/meta.js';
import { instagramDriver } from '../drivers/instagram.js';
import { telegramDriver } from '../drivers/telegram.js';
import { DRIVER_LABELS } from '../drivers/index.js';
import { encryptSecret } from '../services/secrets.js';
import { requireAdmin } from '../services/auth.js';
import { forgetMetaChannelCache } from './meta.js';

// Conexoes: numeros do WhatsApp (QR Code ou API oficial da Meta) e contas do Instagram Direct. Montado dentro de /api (ja autenticado).
const router = Router();

const fail = (res, e, code) => res.status(code || e.status || 500).json({ error: e.message || String(e) });
const bad = (res, msg) => res.status(400).json({ error: msg });
const publicBase = (req) => (process.env.PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');

const slug = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);

// Nunca devolve segredos (token, app secret): so avisa que existem
function publicChannel(c, req) {
  const cfg = c.config || {};
  return {
    id: c.id,
    name: c.name || c.instance_name || 'Número sem nome',
    type: c.type,
    driver: c.driver,
    driver_label: DRIVER_LABELS[c.driver] || c.driver,
    status: c.status,
    status_detail: c.status_detail || null,
    instance_name: c.instance_name || null,
    updated_at: c.updated_at || null,
    meta:
      c.driver === 'meta_cloud'
        ? {
            phone_number_id: cfg.phone_number_id || null,
            waba_id: cfg.waba_id || null,
            display_phone_number: cfg.display_phone_number || null,
            verified_name: cfg.verified_name || null,
            quality_rating: cfg.quality_rating || null,
            verify_token: cfg.verify_token || null,
            webhook_url: req ? `${publicBase(req)}/webhook/meta` : null,
            token_set: !!cfg.token_enc,
            app_secret_set: !!cfg.app_secret_enc,
            subscribed: !!cfg.subscribed,
          }
        : null,
    instagram:
      c.driver === 'instagram'
        ? {
            ig_business_id: cfg.ig_business_id || null,
            username: cfg.username || null,
            verified_name: cfg.display_name || null,
            verify_token: cfg.verify_token || null,
            webhook_url: req ? `${publicBase(req)}/webhook/meta` : null,
            token_set: !!cfg.token_enc,
            app_secret_set: !!cfg.app_secret_enc,
          }
        : null,
    telegram:
      c.driver === 'telegram'
        ? { bot_id: cfg.bot_id || null, username: cfg.username || null, first_name: cfg.first_name || null, token_set: !!cfg.token_enc }
        : null,
  };
}

// Normaliza o QR Code vindo da Evolution (com ou sem o prefixo data:)
function qrFrom(obj) {
  const b64 = obj?.base64 || obj?.qrcode?.base64;
  if (!b64) return null;
  return {
    image: String(b64).startsWith('data:') ? b64 : `data:image/png;base64,${b64}`,
    pairing_code: obj?.pairingCode || obj?.qrcode?.pairingCode || null,
  };
}

const STATE = { open: 'connected', connecting: 'connecting', close: 'disconnected' };

async function getChannel(id, tenantId) {
  const { data, error } = await supabase.from('channels').select('*').eq('id', id).eq('tenant_id', tenantId).maybeSingle();
  if (error) throw error;
  return data;
}

async function setStatus(tenantId, channel, status, detail = null) {
  if (channel.status === status && (channel.status_detail || null) === detail) return channel;
  const patch = { status, status_detail: detail, updated_at: new Date().toISOString() };
  await supabase.from('channels').update(patch).eq('id', channel.id).eq('tenant_id', tenantId);
  return { ...channel, ...patch };
}

async function requireEvolution(req, res) {
  const channel = await getChannel(req.params.id, req.agent.tenant_id);
  if (!channel) { res.status(404).json({ error: 'canal nao encontrado' }); return null; }
  if (channel.driver !== 'evolution_baileys') { bad(res, 'esta acao vale so para numeros conectados por QR Code'); return null; }
  return channel;
}

async function requireInstagram(req, res) {
  const channel = await getChannel(req.params.id, req.agent.tenant_id);
  if (!channel) { res.status(404).json({ error: 'canal nao encontrado' }); return null; }
  if (channel.driver !== 'instagram') { bad(res, 'esta acao vale so para o Instagram'); return null; }
  return channel;
}

async function requireTelegram(req, res) {
  const channel = await getChannel(req.params.id, req.agent.tenant_id);
  if (!channel) { res.status(404).json({ error: 'canal nao encontrado' }); return null; }
  if (channel.driver !== 'telegram') { bad(res, 'esta acao vale so para o Telegram'); return null; }
  return channel;
}

async function requireMeta(req, res) {
  const channel = await getChannel(req.params.id, req.agent.tenant_id);
  if (!channel) { res.status(404).json({ error: 'canal nao encontrado' }); return null; }
  if (channel.driver !== 'meta_cloud') { bad(res, 'esta acao vale so para o WhatsApp oficial (Meta)'); return null; }
  return channel;
}

// ---------- lista ----------

// Qualquer atendente: so o necessario para avisar "numero desconectado"
router.get('/channels/status', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const { data, error } = await supabase.from('channels').select('id,name,instance_name,driver,status').eq('tenant_id', tenantId).order('created_at');
    if (error) throw error;
    res.json(data.map(({ instance_name, ...c }) => ({ ...c, name: c.name || instance_name || 'Número sem nome' })));
  } catch (e) {
    fail(res, e);
  }
});

// Administrador. ?refresh=1 consulta a Evolution e atualiza o estado de cada numero.
router.get('/channels', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const { data, error } = await supabase.from('channels').select('*').eq('tenant_id', tenantId).order('created_at');
    if (error) throw error;
    let list = data;
    if (req.query.refresh) {
      list = await Promise.all(
        data.map(async (c) => {
          if (c.driver !== 'evolution_baileys' || !c.instance_name) return c;
          try {
            const state = await evolution.instanceState(c.instance_name);
            return await setStatus(tenantId, c, STATE[state] || 'disconnected');
          } catch (e) {
            return await setStatus(tenantId, c, 'disconnected', 'Evolution nao respondeu: ' + String(e.message).slice(0, 120));
          }
        })
      );
    }
    res.json(list.map((c) => publicChannel(c, req)));
  } catch (e) {
    fail(res, e);
  }
});

// ---------- numero por QR Code (Evolution) ----------

// Cria OU atualiza o canal da instancia. Nunca gera duas linhas para a mesma instancia:
// procura antes, atualiza se achar, e se outra requisicao/webhook criou no meio do caminho (erro 23505), atualiza essa.
async function upsertQrChannel(tenantId, instance, name) {
  const patch = { tenant_id: tenantId, name, status: 'connecting', status_detail: null, updated_at: new Date().toISOString() };
  const find = () => supabase.from('channels').select('*').eq('tenant_id', tenantId).eq('instance_name', instance).eq('driver', 'evolution_baileys').limit(1).maybeSingle();
  const update = async (id) => {
    const { data, error } = await supabase.from('channels').update(patch).eq('id', id).eq('tenant_id', tenantId).select().single();
    if (error) throw error;
    return data;
  };

  const { data: existing, error: e1 } = await find();
  if (e1) throw e1;
  if (existing) return { row: await update(existing.id), reused: true };

  const { data, error } = await supabase
    .from('channels')
    .insert({ tenant_id: tenantId, name, type: 'whatsapp', driver: 'evolution_baileys', instance_name: instance, status: 'connecting' })
    .select()
    .single();
  if (!error) return { row: data, reused: false };
  if (error.code === '23505' || /duplicate/i.test(error.message)) {
    const { data: again } = await find();
    if (again) return { row: await update(again.id), reused: true };
  }
  throw error;
}

// Nome de instancia unico por empresa no servidor da Evolution. O prefixo vem de um hash do tenant_id inteiro
// (os primeiros caracteres do id podem se repetir entre empresas, ex.: UUIDv7 ou ids sequenciais).
const tenantPrefix = (tenantId) => `wconecta-${crypto.createHash('sha256').update(String(tenantId)).digest('hex').slice(0, 12)}-`;

// Se a empresa ja tem um canal com o nome informado (inclusive numeros antigos, sem prefixo), reaproveita.
async function resolveInstanceName(tenantId, base) {
  const prefix = tenantPrefix(tenantId);
  if (base.startsWith(prefix)) return base;
  const { data, error } = await supabase
    .from('channels')
    .select('id')
    .eq('tenant_id', tenantId)
    .eq('instance_name', base)
    .eq('driver', 'evolution_baileys')
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data ? base : `${prefix}${base}`;
}

const creatingInstances = new Map(); // instancia -> Promise (cliques repetidos esperam a mesma criacao)

router.post('/channels/evolution', requireAdmin, async (req, res) => {
  const name = String(req.body?.name || '').trim().slice(0, 60);
  if (name.length < 2) return bad(res, 'informe um nome para o numero (ex.: Atendimento)');
  const rawInstance = String(req.body?.instance_name || name);
  // um instance_name ja completo (com prefixo) pode passar dos 40 caracteres do slug
  const base = /^wconecta-[a-z0-9_-]{1,53}$/.test(rawInstance) ? rawInstance : slug(rawInstance);
  if (base.length < 2) return bad(res, 'nome da instancia invalido (use letras e numeros)');

  try {
    const tenantId = req.agent.tenant_id;
    const instance = await resolveInstanceName(tenantId, base);
    // Ja ha uma criacao desta instancia em andamento (clique duplo, tela recarregada)? Espera e devolve o mesmo resultado.
    const jobKey = `${tenantId}:${instance}`;
    let job = creatingInstances.get(jobKey);
    if (!job) {
      job = createQrChannel(req, name, instance).finally(() => creatingInstances.delete(jobKey));
      creatingInstances.set(jobKey, job);
    }
    const out = await job;
    res.json({ ok: true, reused: out.reused, channel: publicChannel(out.row, req), qr: out.qr });
  } catch (e) {
    if (e.userError) return bad(res, e.message);
    fail(res, e);
  }
});

async function createQrChannel(req, name, instance) {
  const tenantId = req.agent.tenant_id;
  // Mesmo identificador de instancia em outro tipo de canal? Nao mistura.
  const { data: other, error: eo } = await supabase.from('channels').select('id,driver').eq('tenant_id', tenantId).eq('instance_name', instance).limit(1).maybeSingle();
  if (eo) throw eo;
  if (other && other.driver !== 'evolution_baileys') {
    throw Object.assign(new Error('ja existe um numero com este nome de instancia'), { userError: true });
  }
  const known = !!other;

  // Ja conectado: nao mexe na Evolution, so atualiza o nome
  let state = null;
  if (known) {
    try { state = await evolution.instanceState(instance); } catch (e) { state = null; }
  }

  let created = null;
  if (state !== 'open') {
    const hook = process.env.WEBHOOK_SECRET
      ? `${publicBase(req)}/webhook/evolution?secret=${encodeURIComponent(process.env.WEBHOOK_SECRET)}`
      : null;
    try {
      created = state ? await evolution.connectInstance(instance) : await evolution.createInstance(instance, { webhookUrl: hook });
    } catch (e) {
      // Instancia ja existe na Evolution (tentativa anterior): pede um QR novo para ela
      if (e.status === 403 || e.status === 409 || /already|existe/i.test(e.message)) {
        try {
          created = await evolution.connectInstance(instance);
        } catch (e2) {
          throw Object.assign(new Error('A Evolution recusou criar o numero: ' + e2.message), { userError: true });
        }
      } else {
        throw Object.assign(new Error('A Evolution recusou criar o numero: ' + e.message), { userError: true });
      }
    }
  }

  const { row, reused } = await upsertQrChannel(tenantId, instance, name);
  if (state === 'open') {
    const connected = await setStatus(tenantId, row, 'connected');
    return { row: connected, reused: true, qr: null };
  }
  return { row, reused, qr: qrFrom(created) };
}

// QR Code novo (o da tela vence em ~1 minuto, entao a tela pede outro). Se ja estiver conectado, avisa.
router.post('/channels/:id/qr', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const channel = await requireEvolution(req, res);
    if (!channel) return;
    const state = await evolution.instanceState(channel.instance_name);
    if (state === 'open') {
      await setStatus(tenantId, channel, 'connected');
      return res.json({ ok: true, connected: true });
    }
    const data = await evolution.connectInstance(channel.instance_name);
    await setStatus(tenantId, channel, 'connecting');
    res.json({ ok: true, connected: false, qr: qrFrom(data) });
  } catch (e) {
    fail(res, e, 502);
  }
});

// Estado atual (a tela consulta enquanto mostra o QR Code)
router.get('/channels/:id/state', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const channel = await getChannel(req.params.id, tenantId);
    if (!channel) return res.status(404).json({ error: 'canal nao encontrado' });
    if (channel.driver !== 'evolution_baileys') return res.json({ status: channel.status });
    const state = await evolution.instanceState(channel.instance_name);
    const updated = await setStatus(tenantId, channel, STATE[state] || 'disconnected');
    res.json({ status: updated.status });
  } catch (e) {
    fail(res, e, 502);
  }
});

router.post('/channels/:id/restart', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const channel = await requireEvolution(req, res);
    if (!channel) return;
    await evolution.restartInstance(channel.instance_name);
    await setStatus(tenantId, channel, 'connecting');
    res.json({ ok: true });
  } catch (e) {
    fail(res, e, 502);
  }
});

router.post('/channels/:id/logout', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const channel = await requireEvolution(req, res);
    if (!channel) return;
    await evolution.logoutInstance(channel.instance_name);
    await setStatus(tenantId, channel, 'disconnected');
    res.json({ ok: true });
  } catch (e) {
    fail(res, e, 502);
  }
});

// Reaponta o webhook da Evolution para este Finly (util para numeros criados fora do Finly)
router.post('/channels/:id/webhook', requireAdmin, async (req, res) => {
  try {
    const channel = await requireEvolution(req, res);
    if (!channel) return;
    if (!process.env.WEBHOOK_SECRET) return bad(res, 'defina WEBHOOK_SECRET no Railway');
    await evolution.setWebhook(channel.instance_name, `${publicBase(req)}/webhook/evolution?secret=${encodeURIComponent(process.env.WEBHOOK_SECRET)}`);
    res.json({ ok: true });
  } catch (e) {
    fail(res, e, 502);
  }
});

// ---------- Conexao em 1 clique da Meta (Facebook Login for Business / Embedded Signup) ----------

const oauthGraphBase = () =>
  `${(process.env.META_GRAPH_URL || 'https://graph.facebook.com').replace(/\/+$/, '')}/${process.env.META_GRAPH_VERSION || 'v24.0'}`;

// GET na Graph API. O token do usuario vai no cabecalho (nao na URL) para nao aparecer em logs.
async function oauthFetch(url, token) {
  const res = await fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(25000) });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  if (!res.ok || data?.error) {
    throw Object.assign(new Error(`Meta: ${describeMetaError(data?.error || {})}`), { status: 400, code: data?.error?.code });
  }
  return data;
}

function oauthGraph(path, { params, token } = {}) {
  const url = new URL(`${oauthGraphBase()}/${String(path).replace(/^\/+/, '')}`);
  for (const [k, v] of Object.entries(params || {})) url.searchParams.set(k, String(v));
  return oauthFetch(url, token);
}

// Passo A: troca o code pelo token; tenta trocar por um de longa duracao (se falhar, usa o curto)
async function exchangeCodeForToken(code, appId, appSecret) {
  const short = await oauthGraph('oauth/access_token', { params: { client_id: appId, client_secret: appSecret, code } });
  const shortToken = short?.access_token;
  if (!shortToken) throw Object.assign(new Error('a Meta nao devolveu o token de acesso: refaca a conexao'), { status: 400 });
  try {
    const long = await oauthGraph('oauth/access_token', {
      params: { grant_type: 'fb_exchange_token', client_id: appId, client_secret: appSecret, fb_exchange_token: shortToken },
    });
    return long?.access_token || shortToken;
  } catch {
    return shortToken;
  }
}

// Cria o canal ou, se a conta ja estava cadastrada, renova o token/dados dela (reconectar nao duplica)
async function saveOauthChannel({ tenantId, driver, type, name, config, idField }) {
  const { data: dup, error: e0 } = await supabase.from('channels').select('*').eq('tenant_id', tenantId).eq('driver', driver).eq(`config->>${idField}`, config[idField]).maybeSingle();
  if (e0) throw e0;
  if (dup) {
    const merged = { ...(dup.config || {}), ...config, verify_token: dup.config?.verify_token || config.verify_token };
    const { data, error } = await supabase
      .from('channels')
      .update({ tenant_id: tenantId, config: merged, status: 'connected', status_detail: null, updated_at: new Date().toISOString() })
      .eq('id', dup.id)
      .eq('tenant_id', tenantId)
      .select()
      .single();
    if (error) throw error;
    return data;
  }
  const { data, error } = await supabase
    .from('channels')
    .insert({ tenant_id: tenantId, name, type, driver, instance_name: null, status: 'connected', config })
    .select()
    .single();
  if (error) throw error;
  return data;
}

// Configuracao publica para a tela montar o botao (nunca devolve o App Secret)
router.get('/channels/meta/oauth-config', requireAdmin, (req, res) => {
  res.json({
    enabled: !!(process.env.META_APP_ID && process.env.META_APP_SECRET),
    app_id: process.env.META_APP_ID || null,
    config_id: process.env.META_CONFIG_ID || null,
    webhook_url: `${publicBase(req)}/webhook/meta`,
  });
});

// Passo B: WhatsApp. Usa waba_id/phone_number_id do evento WA_EMBEDDED_SIGNUP ou descobre pelo token.
async function connectWhatsappOauth({ tenantId, token, appId, appSecret, body, typedName }) {
  let wabaId = String(body.waba_id || '').replace(/\s/g, '');
  let phoneNumberId = String(body.phone_number_id || '').replace(/\s/g, '');
  if (!/^\d{5,25}$/.test(wabaId)) wabaId = '';
  if (!/^\d{5,25}$/.test(phoneNumberId)) phoneNumberId = '';

  if (!wabaId) {
    const dbg = await oauthGraph('debug_token', { params: { input_token: token, access_token: `${appId}|${appSecret}` } });
    const scope = (dbg?.data?.granular_scopes || []).find((s) => s.scope === 'whatsapp_business_management');
    wabaId = scope?.target_ids?.[0] ? String(scope.target_ids[0]) : '';
  }
  if (!wabaId) {
    throw Object.assign(new Error('nao encontrei uma conta do WhatsApp Business nesta autorizacao: conclua o cadastro do numero na janela da Meta ou use a configuracao avancada'), { status: 400 });
  }
  if (!phoneNumberId) {
    const phones = await oauthGraph(`${encodeURIComponent(wabaId)}/phone_numbers`, { token });
    phoneNumberId = phones?.data?.[0]?.id ? String(phones.data[0].id) : '';
  }
  if (!phoneNumberId) {
    throw Object.assign(new Error('a conta do WhatsApp Business ainda nao tem nenhum numero de telefone cadastrado'), { status: 400 });
  }

  const config = {
    phone_number_id: phoneNumberId,
    waba_id: wabaId,
    token_enc: encryptSecret(token),
    app_secret_enc: encryptSecret(appSecret),
    verify_token: crypto.randomBytes(18).toString('hex'),
    subscribed: false,
  };
  const info = await metaDriver.testConnection({ driver: 'meta_cloud', config }); // confere com a Meta antes de guardar
  config.display_phone_number = info.display_phone_number || null;
  config.verified_name = info.verified_name || null;
  config.quality_rating = info.quality_rating || null;

  const name = (typedName.length >= 2 ? typedName : info.verified_name || info.display_phone_number || 'WhatsApp oficial').slice(0, 60);
  let row = await saveOauthChannel({ tenantId, driver: 'meta_cloud', type: 'whatsapp', name, config, idField: 'phone_number_id' });

  // Assina o app nos eventos da conta (sem isso a Meta nao envia as mensagens). Se falhar, o botao "Ativar recebimento" continua disponivel.
  let subscribeError = null;
  try {
    await metaDriver.subscribeApp(row);
    row = { ...row, config: { ...row.config, subscribed: true } };
    await supabase.from('channels').update({ config: row.config }).eq('id', row.id).eq('tenant_id', tenantId);
  } catch (e) {
    subscribeError = e.message;
  }
  return { row, subscribeError };
}

// Passo C: Instagram. Acha a primeira Pagina do usuario que tem conta profissional do Instagram.
async function findInstagramPage(token) {
  let data = await oauthGraph('me/accounts', {
    token,
    params: { fields: 'id,name,access_token,instagram_business_account{id,username,name}', limit: 100 },
  });
  for (let i = 0; i < 10; i++) {
    const hit = (data?.data || []).find((p) => p?.instagram_business_account?.id);
    if (hit) return hit;
    if (!data?.paging?.next) break;
    data = await oauthFetch(data.paging.next, token);
  }
  return null;
}

async function connectInstagramOauth({ tenantId, token, appSecret, typedName }) {
  const page = await findInstagramPage(token);
  if (!page) {
    throw Object.assign(new Error('nao encontrei uma conta profissional do Instagram ligada a uma Pagina do Facebook nesta autorizacao: confira a ligacao e marque a Pagina na janela da Meta'), { status: 400 });
  }
  const ig = page.instagram_business_account;
  const igToken = page.access_token || token;

  const config = {
    ig_business_id: String(ig.id),
    token_enc: encryptSecret(igToken),
    app_secret_enc: encryptSecret(appSecret),
    verify_token: crypto.randomBytes(18).toString('hex'),
  };
  const info = await instagramDriver.testConnection({ id: 'novo', driver: 'instagram', config }); // confere com a Meta antes de guardar
  config.username = info.username || ig.username || null;
  config.display_name = info.name || ig.name || null;

  const name = (typedName.length >= 2 ? typedName : config.username ? '@' + cleanHandle(config.username) : page.name || 'Instagram').slice(0, 60);
  return saveOauthChannel({ tenantId, driver: 'instagram', type: 'instagram', name, config, idField: 'ig_business_id' });
}

router.post('/channels/meta/oauth-exchange', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const appId = process.env.META_APP_ID;
    const appSecret = process.env.META_APP_SECRET;
    if (!appId || !appSecret) {
      return bad(res, 'a conexao em 1 clique nao esta configurada no servidor (faltam META_APP_ID e META_APP_SECRET). Use a configuracao avancada (manual).');
    }
    const b = req.body || {};
    const code = String(b.code || '').trim();
    const platform = String(b.platform || '').trim().toLowerCase();
    const typedName = String(b.name || '').trim().slice(0, 60);
    if (!code) return bad(res, 'codigo de autorizacao ausente: refaca a conexao com a Meta');
    if (platform !== 'whatsapp' && platform !== 'instagram') return bad(res, "plataforma invalida (use 'whatsapp' ou 'instagram')");

    const token = await exchangeCodeForToken(code, appId, appSecret);

    if (platform === 'whatsapp') {
      const { row, subscribeError } = await connectWhatsappOauth({ tenantId, token, appId, appSecret, body: b, typedName });
      forgetMetaChannelCache();
      return res.json({ ok: true, channel: publicChannel(row, req), ...(subscribeError ? { subscribe_error: subscribeError } : {}) });
    }

    const row = await connectInstagramOauth({ tenantId, token, appSecret, typedName });
    forgetMetaChannelCache();
    res.json({ ok: true, channel: publicChannel(row, req) });
  } catch (e) {
    fail(res, e);
  }
});

// ---------- WhatsApp oficial (Meta) ----------

router.post('/channels/meta', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 60);
    const phoneNumberId = String(b.phone_number_id || '').replace(/\s/g, '');
    const wabaId = String(b.waba_id || '').replace(/\s/g, '');
    const token = String(b.access_token || '').trim();
    const appSecret = String(b.app_secret || '').trim();

    if (name.length < 2) return bad(res, 'informe um nome para o numero');
    if (!/^\d{5,25}$/.test(phoneNumberId)) return bad(res, 'Phone Number ID invalido (so numeros)');
    if (!/^\d{5,25}$/.test(wabaId)) return bad(res, 'ID da conta do WhatsApp Business (WABA) invalido (so numeros)');
    if (token.length < 20) return bad(res, 'informe o token de acesso (access token)');
    if (appSecret.length < 16) return bad(res, 'informe o App Secret do aplicativo da Meta');

    const { data: dup } = await supabase.from('channels').select('id').eq('tenant_id', tenantId).eq('driver', 'meta_cloud').eq('config->>phone_number_id', phoneNumberId).maybeSingle();
    if (dup) return bad(res, 'este numero (Phone Number ID) ja esta cadastrado');

    // confere com a Meta antes de guardar
    const config = { phone_number_id: phoneNumberId, waba_id: wabaId, token_enc: encryptSecret(token), app_secret_enc: encryptSecret(appSecret), verify_token: crypto.randomBytes(18).toString('hex'), subscribed: false };
    let info;
    try {
      info = await metaDriver.testConnection({ driver: 'meta_cloud', config });
    } catch (e) {
      return bad(res, e.message);
    }
    config.display_phone_number = info.display_phone_number || null;
    config.verified_name = info.verified_name || null;
    config.quality_rating = info.quality_rating || null;

    const { data: row, error } = await supabase
      .from('channels')
      .insert({ tenant_id: tenantId, name, type: 'whatsapp', driver: 'meta_cloud', instance_name: null, status: 'connected', config })
      .select()
      .single();
    if (error) throw error;
    forgetMetaChannelCache();
    res.json({ ok: true, channel: publicChannel(row, req) });
  } catch (e) {
    fail(res, e);
  }
});

router.post('/channels/:id/meta/test', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const channel = await requireMeta(req, res);
    if (!channel) return;
    try {
      const info = await metaDriver.testConnection(channel);
      const config = { ...channel.config, display_phone_number: info.display_phone_number || null, verified_name: info.verified_name || null, quality_rating: info.quality_rating || null };
      await supabase.from('channels').update({ config, status: 'connected', status_detail: null, updated_at: new Date().toISOString() }).eq('id', channel.id).eq('tenant_id', tenantId);
      forgetMetaChannelCache();
      res.json({ ok: true, info: { display_phone_number: config.display_phone_number, verified_name: config.verified_name, quality_rating: config.quality_rating } });
    } catch (e) {
      await setStatus(tenantId, channel, 'disconnected', e.message.slice(0, 200));
      bad(res, e.message);
    }
  } catch (e) {
    fail(res, e);
  }
});

// Assina o aplicativo nos eventos da conta (sem isso a Meta nao envia as mensagens para o webhook)
router.post('/channels/:id/meta/subscribe', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const channel = await requireMeta(req, res);
    if (!channel) return;
    await metaDriver.subscribeApp(channel);
    await supabase.from('channels').update({ config: { ...channel.config, subscribed: true } }).eq('id', channel.id).eq('tenant_id', tenantId);
    forgetMetaChannelCache();
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

// Troca token / App Secret / WABA (o token da Meta pode expirar ou ser regenerado)
router.post('/channels/:id/meta/credentials', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const channel = await requireMeta(req, res);
    if (!channel) return;
    const config = { ...channel.config };
    const { access_token: token, app_secret: secret, waba_id: waba } = req.body || {};
    if (token !== undefined) {
      if (String(token).trim().length < 20) return bad(res, 'token invalido');
      config.token_enc = encryptSecret(String(token).trim());
    }
    if (secret !== undefined) {
      if (String(secret).trim().length < 16) return bad(res, 'App Secret invalido');
      config.app_secret_enc = encryptSecret(String(secret).trim());
    }
    if (waba !== undefined) {
      if (!/^\d{5,25}$/.test(String(waba).trim())) return bad(res, 'WABA invalido');
      config.waba_id = String(waba).trim();
    }
    await supabase.from('channels').update({ config, updated_at: new Date().toISOString() }).eq('id', channel.id).eq('tenant_id', tenantId);
    forgetMetaChannelCache();
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

// ---------- Instagram Direct ----------

const cleanHandle = (v) => String(v || '').trim().replace(/^@+/, '');

router.post('/channels/instagram', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 60);
    const igId = String(b.ig_business_id || '').replace(/\s/g, '');
    const token = String(b.access_token || '').trim();
    const appSecret = String(b.app_secret || '').trim();

    if (name.length < 2) return bad(res, 'informe o nome da conta (ex.: @minhaloja)');
    if (!/^\d{5,25}$/.test(igId)) return bad(res, 'Instagram Business Account ID invalido (so numeros)');
    if (token.length < 20) return bad(res, 'informe o token de acesso (access token)');
    if (appSecret.length < 16) return bad(res, 'informe o App Secret do aplicativo da Meta');

    const { data: dup } = await supabase.from('channels').select('id').eq('tenant_id', tenantId).eq('driver', 'instagram').eq('config->>ig_business_id', igId).maybeSingle();
    if (dup) return bad(res, 'esta conta do Instagram ja esta cadastrada');

    // confere com a Meta antes de guardar (token criptografado desde ja)
    const config = { ig_business_id: igId, token_enc: encryptSecret(token), app_secret_enc: encryptSecret(appSecret), verify_token: crypto.randomBytes(18).toString('hex') };
    let info;
    try {
      info = await instagramDriver.testConnection({ id: 'novo', driver: 'instagram', config });
    } catch (e) {
      return bad(res, e.message);
    }
    config.username = info.username || cleanHandle(name) || null;
    config.display_name = info.name || null;

    const { data: row, error } = await supabase
      .from('channels')
      .insert({ tenant_id: tenantId, name, type: 'instagram', driver: 'instagram', instance_name: null, status: 'connected', config })
      .select()
      .single();
    if (error) {
      if (error.code === '23505') return bad(res, 'esta conta do Instagram ja esta cadastrada');
      throw error;
    }
    forgetMetaChannelCache();
    res.json({ ok: true, channel: publicChannel(row, req) });
  } catch (e) {
    fail(res, e);
  }
});

router.post('/channels/:id/instagram/test', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const channel = await requireInstagram(req, res);
    if (!channel) return;
    try {
      const info = await instagramDriver.testConnection(channel);
      const config = { ...channel.config, username: info.username || channel.config.username || null, display_name: info.name || null };
      await supabase.from('channels').update({ config, status: 'connected', status_detail: null, updated_at: new Date().toISOString() }).eq('id', channel.id).eq('tenant_id', tenantId);
      forgetMetaChannelCache();
      res.json({ ok: true, info: { username: config.username, name: config.display_name } });
    } catch (e) {
      await setStatus(tenantId, channel, 'disconnected', e.message.slice(0, 200));
      bad(res, e.message);
    }
  } catch (e) {
    fail(res, e);
  }
});

// Troca token / App Secret (o token da Meta pode expirar ou ser regenerado)
router.post('/channels/:id/instagram/credentials', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const channel = await requireInstagram(req, res);
    if (!channel) return;
    const config = { ...channel.config };
    const { access_token: token, app_secret: secret } = req.body || {};
    if (token !== undefined) {
      if (String(token).trim().length < 20) return bad(res, 'token invalido');
      config.token_enc = encryptSecret(String(token).trim());
    }
    if (secret !== undefined) {
      if (String(secret).trim().length < 16) return bad(res, 'App Secret invalido');
      config.app_secret_enc = encryptSecret(String(secret).trim());
    }
    await supabase.from('channels').update({ config, updated_at: new Date().toISOString() }).eq('id', channel.id).eq('tenant_id', tenantId);
    forgetMetaChannelCache();
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

// ---------- Telegram (Bot API) ----------

const telegramWebhookUrl = (req, channel) => `${publicBase(req)}/webhook/telegram/${channel.id}`;

// Cria o bot: confere o token no Telegram, bloqueia duplicado, guarda o token criptografado e registra o webhook.
router.post('/channels/telegram', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const b = req.body || {};
    const name = String(b.name || '').trim().slice(0, 60);
    const botToken = String(b.bot_token || '').trim();

    if (name.length < 2) return bad(res, 'informe um nome para o bot (ex.: Atendimento Telegram)');
    if (!/^\d{5,20}:[A-Za-z0-9_-]{30,}$/.test(botToken)) return bad(res, 'token do bot invalido: copie-o inteiro do @BotFather (formato 123456:ABC...)');

    // confere com o Telegram antes de guardar
    const config = { token_enc: encryptSecret(botToken) };
    let info;
    try {
      info = await telegramDriver.testConnection({ driver: 'telegram', config });
    } catch (e) {
      return bad(res, e.message);
    }

    const { data: dup, error: e0 } = await supabase.from('channels').select('id').eq('tenant_id', tenantId).eq('driver', 'telegram').eq('config->>bot_id', info.bot_id).maybeSingle();
    if (e0) throw e0;
    if (dup) return bad(res, 'este bot do Telegram ja esta cadastrado');

    config.bot_id = info.bot_id;
    config.username = info.username;
    config.first_name = info.first_name;
    config.webhook_secret = crypto.randomBytes(24).toString('hex');

    const { data: row, error } = await supabase
      .from('channels')
      .insert({ tenant_id: tenantId, name, type: 'telegram', driver: 'telegram', instance_name: null, status: 'connected', config })
      .select()
      .single();
    if (error) {
      if (error.code === '23505') return bad(res, 'este bot do Telegram ja esta cadastrado');
      throw error;
    }

    try {
      await telegramDriver.setWebhook(row, telegramWebhookUrl(req, row), config.webhook_secret);
    } catch (e) {
      await supabase.from('channels').delete().eq('id', row.id).eq('tenant_id', tenantId); // nao deixa um bot sem webhook pela metade
      return bad(res, 'o bot e valido, mas nao consegui registrar o webhook: ' + e.message + ' (confira PUBLIC_URL: precisa ser HTTPS publico)');
    }
    res.json({ ok: true, channel: publicChannel(row, req) });
  } catch (e) {
    fail(res, e);
  }
});

// Testa o token (getMe) e reaponta o webhook para este servidor
router.post('/channels/:id/telegram/test', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const channel = await requireTelegram(req, res);
    if (!channel) return;
    try {
      const info = await telegramDriver.testConnection(channel);
      const config = {
        ...channel.config,
        bot_id: info.bot_id,
        username: info.username || channel.config.username || null,
        first_name: info.first_name || channel.config.first_name || null,
        webhook_secret: channel.config.webhook_secret || crypto.randomBytes(24).toString('hex'),
      };
      await telegramDriver.setWebhook({ ...channel, config }, telegramWebhookUrl(req, channel), config.webhook_secret);
      await supabase.from('channels').update({ config, status: 'connected', status_detail: null, updated_at: new Date().toISOString() }).eq('id', channel.id).eq('tenant_id', tenantId);
      res.json({ ok: true, info: { bot_id: config.bot_id, username: config.username, first_name: config.first_name } });
    } catch (e) {
      await setStatus(tenantId, channel, 'disconnected', e.message.slice(0, 200));
      bad(res, e.message);
    }
  } catch (e) {
    fail(res, e);
  }
});

// ---------- modelos (templates) ----------

router.post('/channels/:id/templates/sync', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const channel = await requireMeta(req, res);
    if (!channel) return;
    const list = await metaDriver.listTemplates(channel);
    const rows = list.map((t) => ({ ...parseTemplate(t), channel_id: channel.id, tenant_id: tenantId, synced_at: new Date().toISOString() }));
    for (let i = 0; i < rows.length; i += 200) {
      const { error } = await supabase.from('message_templates').upsert(rows.slice(i, i + 200), { onConflict: 'tenant_id,channel_id,name,language' });
      if (error) throw error;
    }
    res.json({
      ok: true,
      total: rows.length,
      approved: rows.filter((r) => r.status === 'APPROVED').length,
      usable: rows.filter((r) => r.status === 'APPROVED' && r.supported).length,
    });
  } catch (e) {
    fail(res, e);
  }
});

// Cria um modelo na Meta direto pelo Finly e ja guarda como PENDING (a Meta analisa; "Sincronizar" atualiza o status)
router.post('/channels/:id/templates', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const channel = await requireMeta(req, res);
    if (!channel) return;
    const b = req.body || {};
    let created;
    try {
      created = await metaDriver.createTemplate(channel, {
        name: b.name,
        category: b.category,
        language: b.language || 'pt_BR',
        bodyText: b.body_text ?? b.bodyText,
        footerText: b.footer_text ?? b.footerText,
        examples: b.examples,
      });
    } catch (e) {
      return fail(res, e, e.status === 400 ? 400 : 502);
    }
    const parsed = parseTemplate({
      name: created.name,
      language: created.language,
      category: created.category,
      status: created.status || 'PENDING',
      components: created.components,
    });
    const { data: row, error } = await supabase
      .from('message_templates')
      .upsert({ ...parsed, status: 'PENDING', channel_id: channel.id, tenant_id: tenantId, synced_at: new Date().toISOString() }, { onConflict: 'tenant_id,channel_id,name,language' })
      .select('id,name,language,category,status,body_text,params_count,header_format,supported')
      .single();
    if (error) throw error;
    res.json({ ok: true, template: row });
  } catch (e) {
    fail(res, e);
  }
});

// Exclui o modelo na Meta e no banco. Se ele ja nao existir na Meta, so remove do banco.
router.post('/channels/:id/templates/:templateId/delete', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const channel = await requireMeta(req, res);
    if (!channel) return;
    const { data: tpl, error: e1 } = await supabase
      .from('message_templates')
      .select('id,name')
      .eq('id', req.params.templateId)
      .eq('channel_id', channel.id)
      .eq('tenant_id', tenantId)
      .maybeSingle();
    if (e1) throw e1;
    if (!tpl) return res.status(404).json({ error: 'modelo nao encontrado' });
    try {
      await metaDriver.deleteTemplate(channel, tpl.name);
    } catch (e) {
      return fail(res, e, e.status === 400 ? 400 : 502);
    }
    const { error: e2 } = await supabase.from('message_templates').delete().eq('id', tpl.id).eq('tenant_id', tenantId);
    if (e2) throw e2;
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

// Atendentes veem so os modelos aprovados que o Finly sabe enviar; administrador pode ver todos (?all=1)
router.get('/channels/:id/templates', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    let q = supabase
      .from('message_templates')
      .select('id,name,language,category,status,body_text,params_count,header_format,supported')
      .eq('channel_id', req.params.id)
      .eq('tenant_id', tenantId)
      .order('name');
    if (!(req.query.all && req.agent.role === 'admin')) q = q.eq('status', 'APPROVED').eq('supported', true);
    const { data, error } = await q;
    if (error) throw error;
    res.json(data);
  } catch (e) {
    fail(res, e);
  }
});

// ---------- renomear e remover ----------

router.post('/channels/:id/update', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const name = String(req.body?.name || '').trim().slice(0, 60);
    if (name.length < 2) return bad(res, 'nome muito curto');
    const channel = await getChannel(req.params.id, tenantId);
    if (!channel) return res.status(404).json({ error: 'canal nao encontrado' });
    await supabase.from('channels').update({ name, updated_at: new Date().toISOString() }).eq('id', channel.id).eq('tenant_id', tenantId);
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

// Remover apaga o numero do Finly. Se ele ja tem conversas, nao remove (apagaria o historico): desconecte.
router.post('/channels/:id/delete', requireAdmin, async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const channel = await getChannel(req.params.id, tenantId);
    if (!channel) return res.status(404).json({ error: 'canal nao encontrado' });
    const { count } = await supabase.from('conversations').select('id', { count: 'exact', head: true }).eq('channel_id', channel.id).eq('tenant_id', tenantId);
    if (count) return bad(res, `este numero tem ${count} conversa(s). Remover apagaria o historico: use "Desconectar" em vez de remover.`);
    if (channel.driver === 'telegram') {
      try { await telegramDriver.deleteWebhook(channel); } catch (e) { console.error('Telegram (remover webhook):', e.message); }
    }
    if (channel.driver === 'evolution_baileys' && channel.instance_name) {
      try { await evolution.deleteInstance(channel.instance_name); } catch (e) { console.error('Evolution (remover instancia):', e.message); }
    }
    const { error } = await supabase.from('channels').delete().eq('id', channel.id).eq('tenant_id', tenantId);
    if (error) throw error;
    forgetMetaChannelCache();
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

export default router;
