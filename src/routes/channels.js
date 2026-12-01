import crypto from 'node:crypto';
import { Router } from 'express';
import { supabase } from '../db.js';
import * as evolution from '../adapters/evolution.js';
import { metaDriver, parseTemplate } from '../drivers/meta.js';
import { DRIVER_LABELS } from '../drivers/index.js';
import { encryptSecret } from '../services/secrets.js';
import { requireAdmin } from '../services/auth.js';
import { forgetMetaChannelCache } from './meta.js';

// Conexoes: numeros do WhatsApp (QR Code ou API oficial da Meta). Montado dentro de /api (ja autenticado).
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

async function getChannel(id) {
  const { data, error } = await supabase.from('channels').select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  return data;
}

async function setStatus(channel, status, detail = null) {
  if (channel.status === status && (channel.status_detail || null) === detail) return channel;
  const patch = { status, status_detail: detail, updated_at: new Date().toISOString() };
  await supabase.from('channels').update(patch).eq('id', channel.id);
  return { ...channel, ...patch };
}

async function requireEvolution(req, res) {
  const channel = await getChannel(req.params.id);
  if (!channel) { res.status(404).json({ error: 'canal nao encontrado' }); return null; }
  if (channel.driver !== 'evolution_baileys') { bad(res, 'esta acao vale so para numeros conectados por QR Code'); return null; }
  return channel;
}

async function requireMeta(req, res) {
  const channel = await getChannel(req.params.id);
  if (!channel) { res.status(404).json({ error: 'canal nao encontrado' }); return null; }
  if (channel.driver !== 'meta_cloud') { bad(res, 'esta acao vale so para o WhatsApp oficial (Meta)'); return null; }
  return channel;
}

// ---------- lista ----------

// Qualquer atendente: so o necessario para avisar "numero desconectado"
router.get('/channels/status', async (_req, res) => {
  try {
    const { data, error } = await supabase.from('channels').select('id,name,instance_name,driver,status').order('created_at');
    if (error) throw error;
    res.json(data.map(({ instance_name, ...c }) => ({ ...c, name: c.name || instance_name || 'Número sem nome' })));
  } catch (e) {
    fail(res, e);
  }
});

// Administrador. ?refresh=1 consulta a Evolution e atualiza o estado de cada numero.
router.get('/channels', requireAdmin, async (req, res) => {
  try {
    const { data, error } = await supabase.from('channels').select('*').order('created_at');
    if (error) throw error;
    let list = data;
    if (req.query.refresh) {
      list = await Promise.all(
        data.map(async (c) => {
          if (c.driver !== 'evolution_baileys' || !c.instance_name) return c;
          try {
            const state = await evolution.instanceState(c.instance_name);
            return await setStatus(c, STATE[state] || 'disconnected');
          } catch (e) {
            return await setStatus(c, 'disconnected', 'Evolution nao respondeu: ' + String(e.message).slice(0, 120));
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

router.post('/channels/evolution', requireAdmin, async (req, res) => {
  try {
    const name = String(req.body?.name || '').trim().slice(0, 60);
    if (name.length < 2) return bad(res, 'informe um nome para o numero (ex.: Atendimento)');
    const instance = slug(req.body?.instance_name || name);
    if (instance.length < 2) return bad(res, 'nome da instancia invalido (use letras e numeros)');

    // Mesmo nome de instancia ja cadastrado? Reaproveita o registro em vez de duplicar (clique duplo, tela recarregada...)
    const { data: existing } = await supabase.from('channels').select('*').eq('instance_name', instance).eq('driver', 'evolution_baileys').maybeSingle();
    const { data: otherDriver } = existing ? { data: null } : await supabase.from('channels').select('id').eq('instance_name', instance).maybeSingle();
    if (otherDriver) return bad(res, 'ja existe um numero com este nome de instancia');

    const hook = process.env.WEBHOOK_SECRET
      ? `${publicBase(req)}/webhook/evolution?secret=${encodeURIComponent(process.env.WEBHOOK_SECRET)}`
      : null;
    let created;
    try {
      created = await evolution.createInstance(instance, { webhookUrl: hook });
    } catch (e) {
      // Instancia ja existe na Evolution (criada por uma tentativa anterior): pede um QR novo para ela
      if (existing && (e.status === 403 || e.status === 409 || /already|existe/i.test(e.message))) {
        try {
          created = await evolution.connectInstance(instance);
        } catch (e2) {
          return bad(res, 'A Evolution recusou criar o numero: ' + e2.message);
        }
      } else {
        return bad(res, 'A Evolution recusou criar o numero: ' + e.message);
      }
    }

    let row;
    if (existing) {
      const patch = { name, status: 'connecting', status_detail: null, updated_at: new Date().toISOString() };
      const { data, error } = await supabase.from('channels').update(patch).eq('id', existing.id).select().single();
      if (error) throw error;
      row = data;
    } else {
      const { data, error } = await supabase
        .from('channels')
        .insert({ name, type: 'whatsapp', driver: 'evolution_baileys', instance_name: instance, status: 'connecting' })
        .select()
        .single();
      if (error) throw error;
      row = data;
    }
    res.json({ ok: true, channel: publicChannel(row, req), qr: qrFrom(created) });
  } catch (e) {
    fail(res, e);
  }
});

// QR Code novo (o da tela vence em ~1 minuto, entao a tela pede outro). Se ja estiver conectado, avisa.
router.post('/channels/:id/qr', requireAdmin, async (req, res) => {
  try {
    const channel = await requireEvolution(req, res);
    if (!channel) return;
    const state = await evolution.instanceState(channel.instance_name);
    if (state === 'open') {
      await setStatus(channel, 'connected');
      return res.json({ ok: true, connected: true });
    }
    const data = await evolution.connectInstance(channel.instance_name);
    await setStatus(channel, 'connecting');
    res.json({ ok: true, connected: false, qr: qrFrom(data) });
  } catch (e) {
    fail(res, e, 502);
  }
});

// Estado atual (a tela consulta enquanto mostra o QR Code)
router.get('/channels/:id/state', requireAdmin, async (req, res) => {
  try {
    const channel = await getChannel(req.params.id);
    if (!channel) return res.status(404).json({ error: 'canal nao encontrado' });
    if (channel.driver !== 'evolution_baileys') return res.json({ status: channel.status });
    const state = await evolution.instanceState(channel.instance_name);
    const updated = await setStatus(channel, STATE[state] || 'disconnected');
    res.json({ status: updated.status });
  } catch (e) {
    fail(res, e, 502);
  }
});

router.post('/channels/:id/restart', requireAdmin, async (req, res) => {
  try {
    const channel = await requireEvolution(req, res);
    if (!channel) return;
    await evolution.restartInstance(channel.instance_name);
    await setStatus(channel, 'connecting');
    res.json({ ok: true });
  } catch (e) {
    fail(res, e, 502);
  }
});

router.post('/channels/:id/logout', requireAdmin, async (req, res) => {
  try {
    const channel = await requireEvolution(req, res);
    if (!channel) return;
    await evolution.logoutInstance(channel.instance_name);
    await setStatus(channel, 'disconnected');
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

// ---------- WhatsApp oficial (Meta) ----------

router.post('/channels/meta', requireAdmin, async (req, res) => {
  try {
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

    const { data: dup } = await supabase.from('channels').select('id').eq('driver', 'meta_cloud').eq('config->>phone_number_id', phoneNumberId).maybeSingle();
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
      .insert({ name, type: 'whatsapp', driver: 'meta_cloud', instance_name: null, status: 'connected', config })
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
    const channel = await requireMeta(req, res);
    if (!channel) return;
    try {
      const info = await metaDriver.testConnection(channel);
      const config = { ...channel.config, display_phone_number: info.display_phone_number || null, verified_name: info.verified_name || null, quality_rating: info.quality_rating || null };
      await supabase.from('channels').update({ config, status: 'connected', status_detail: null, updated_at: new Date().toISOString() }).eq('id', channel.id);
      forgetMetaChannelCache();
      res.json({ ok: true, info: { display_phone_number: config.display_phone_number, verified_name: config.verified_name, quality_rating: config.quality_rating } });
    } catch (e) {
      await setStatus(channel, 'disconnected', e.message.slice(0, 200));
      bad(res, e.message);
    }
  } catch (e) {
    fail(res, e);
  }
});

// Assina o aplicativo nos eventos da conta (sem isso a Meta nao envia as mensagens para o webhook)
router.post('/channels/:id/meta/subscribe', requireAdmin, async (req, res) => {
  try {
    const channel = await requireMeta(req, res);
    if (!channel) return;
    await metaDriver.subscribeApp(channel);
    await supabase.from('channels').update({ config: { ...channel.config, subscribed: true } }).eq('id', channel.id);
    forgetMetaChannelCache();
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

// Troca token / App Secret / WABA (o token da Meta pode expirar ou ser regenerado)
router.post('/channels/:id/meta/credentials', requireAdmin, async (req, res) => {
  try {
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
    await supabase.from('channels').update({ config, updated_at: new Date().toISOString() }).eq('id', channel.id);
    forgetMetaChannelCache();
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

// ---------- modelos (templates) ----------

router.post('/channels/:id/templates/sync', requireAdmin, async (req, res) => {
  try {
    const channel = await requireMeta(req, res);
    if (!channel) return;
    const list = await metaDriver.listTemplates(channel);
    const rows = list.map((t) => ({ ...parseTemplate(t), channel_id: channel.id, synced_at: new Date().toISOString() }));
    for (let i = 0; i < rows.length; i += 200) {
      const { error } = await supabase.from('message_templates').upsert(rows.slice(i, i + 200), { onConflict: 'channel_id,name,language' });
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
      .upsert({ ...parsed, status: 'PENDING', channel_id: channel.id, synced_at: new Date().toISOString() }, { onConflict: 'channel_id,name,language' })
      .select('id,name,language,category,status,body_text,params_count,header_format,supported')
      .single();
    if (error) throw error;
    res.json({ ok: true, template: row });
  } catch (e) {
    fail(res, e);
  }
});

// Atendentes veem so os modelos aprovados que o Finly sabe enviar; administrador pode ver todos (?all=1)
router.get('/channels/:id/templates', async (req, res) => {
  try {
    let q = supabase
      .from('message_templates')
      .select('id,name,language,category,status,body_text,params_count,header_format,supported')
      .eq('channel_id', req.params.id)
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
    const name = String(req.body?.name || '').trim().slice(0, 60);
    if (name.length < 2) return bad(res, 'nome muito curto');
    const channel = await getChannel(req.params.id);
    if (!channel) return res.status(404).json({ error: 'canal nao encontrado' });
    await supabase.from('channels').update({ name, updated_at: new Date().toISOString() }).eq('id', channel.id);
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

// Remover apaga o numero do Finly. Se ele ja tem conversas, nao remove (apagaria o historico): desconecte.
router.post('/channels/:id/delete', requireAdmin, async (req, res) => {
  try {
    const channel = await getChannel(req.params.id);
    if (!channel) return res.status(404).json({ error: 'canal nao encontrado' });
    const { count } = await supabase.from('conversations').select('id', { count: 'exact', head: true }).eq('channel_id', channel.id);
    if (count) return bad(res, `este numero tem ${count} conversa(s). Remover apagaria o historico: use "Desconectar" em vez de remover.`);
    if (channel.driver === 'evolution_baileys' && channel.instance_name) {
      try { await evolution.deleteInstance(channel.instance_name); } catch (e) { console.error('Evolution (remover instancia):', e.message); }
    }
    const { error } = await supabase.from('channels').delete().eq('id', channel.id);
    if (error) throw error;
    forgetMetaChannelCache();
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

export default router;
