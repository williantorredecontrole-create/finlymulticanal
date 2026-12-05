import express, { Router } from 'express';
import { supabase } from '../db.js';
import { normalizePhone } from '../services/messaging.js';
import { prettyName } from '../services/names.js';
import { MAX_BYTES, defaultName, kindFromMime, mediaPath, uploadMedia } from '../services/media.js';

// Estas rotas sao montadas dentro de /api (ja protegidas pelo login; somente administradores).
const router = Router();

const fail = (res, e, code = 500) => res.status(code).json({ error: e.message || String(e) });
const bad = (res, msg) => res.status(400).json({ error: msg });

const chunk = (arr, n) => {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
};

const clamp = (v, min, max, def) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : def;
};

// Canais que aceitam campanha (Instagram nao permite disparo em massa)
const CAMPAIGN_DRIVERS = ['evolution_baileys', 'meta_cloud', 'telegram'];

// "123456789" ou "123456789@telegram" (grupos tem id negativo). Retorna null se invalido.
const telegramChatId = (v) => /^(-?\d{5,20})(@telegram)?$/i.exec(String(v ?? '').trim())?.[1] || null;

// ---------- contatos ----------

router.get('/contacts/summary', async (_req, res) => {
  try {
    const count = async (build) => {
      const { count: n, error } = await build(supabase.from('contacts').select('id', { count: 'exact', head: true }));
      if (error) throw error;
      return n || 0;
    };
    // Contatos do Instagram nao tem telefone nem chat_id do Telegram e ficam fora das campanhas
    const total = await count((q) => q.or('phone.not.is.null,jid.like.%@telegram'));
    const telegram = await count((q) => q.like('jid', '%@telegram'));
    const optIn = await count((q) => q.eq('opt_in', true).eq('opted_out', false));
    const optedOut = await count((q) => q.eq('opted_out', true));
    res.json({ total, telegram, opt_in: optIn, opted_out: optedOut });
  } catch (e) {
    fail(res, e);
  }
});

// { contacts: [{name, phone | chat_id}], opt_in: true/false, tag: "texto", channel_id?: "uuid" }
// Com canal Telegram (ou valor terminado em "@telegram") o identificador e o chat_id.
router.post('/contacts/import', async (req, res) => {
  try {
    const { contacts = [], opt_in = false, tag = '', channel_id = null } = req.body || {};
    if (!Array.isArray(contacts) || !contacts.length) return bad(res, 'envie a lista "contacts"');
    if (contacts.length > 5000) return bad(res, 'maximo de 5000 contatos por importacao');

    let telegramImport = false;
    if (channel_id) {
      const { data: ch, error } = await supabase.from('channels').select('driver').eq('id', channel_id).maybeSingle();
      if (error) throw error;
      if (!ch) return bad(res, 'canal nao encontrado');
      telegramImport = ch.driver === 'telegram';
    }

    // chave: telefone (WhatsApp) ou "chatId@telegram"
    const map = new Map();
    let invalid = 0;
    for (const c of contacts) {
      const raw = String(c?.chat_id ?? c?.phone ?? '').trim();
      const isTelegram = telegramImport || /@telegram$/i.test(raw);
      let key;
      let ids;
      if (isTelegram) {
        const chatId = telegramChatId(raw);
        if (!chatId) {
          invalid++;
          continue;
        }
        key = `${chatId}@telegram`;
        ids = { jid: key, phone: null };
      } else {
        const phone = normalizePhone(c?.phone);
        if (phone.length < 12 || phone.length > 15) {
          invalid++;
          continue;
        }
        key = phone;
        ids = { phone };
      }
      if (!map.has(key)) map.set(key, { ...ids, name: prettyName(c?.name).slice(0, 100) || null });
    }

    const keys = [...map.keys()];
    const existing = new Map();
    const lookups = [
      ['phone', keys.filter((k) => !k.endsWith('@telegram'))],
      ['jid', keys.filter((k) => k.endsWith('@telegram'))],
    ];
    for (const [column, values] of lookups) {
      for (const part of chunk(values, 200)) {
        const { data, error } = await supabase
          .from('contacts')
          .select('id,phone,jid,name,tags,opt_in,opted_out')
          .in(column, part);
        if (error) throw error;
        for (const r of data) existing.set(r[column], r);
      }
    }

    const now = new Date().toISOString();
    const cleanTag = String(tag || '').trim().toLowerCase().slice(0, 40);
    const toInsert = [];
    let updated = 0;

    for (const [key, c] of map) {
      const ex = existing.get(key);
      if (!ex) {
        toInsert.push({
          ...c,
          opt_in: !!opt_in,
          opt_in_at: opt_in ? now : null,
          tags: cleanTag ? [cleanTag] : [],
        });
        continue;
      }
      // Quem pediu para sair nunca volta a receber por importacao
      const patch = {};
      if (!ex.name && c.name) patch.name = c.name;
      if (opt_in && !ex.opt_in && !ex.opted_out) {
        patch.opt_in = true;
        patch.opt_in_at = now;
      }
      if (cleanTag && !(ex.tags || []).includes(cleanTag)) patch.tags = [...(ex.tags || []), cleanTag];
      if (Object.keys(patch).length) {
        const { error } = await supabase.from('contacts').update(patch).eq('id', ex.id);
        if (error) throw error;
        updated++;
      }
    }

    // Lotes separados: linhas de WhatsApp e de Telegram tem colunas diferentes
    for (const group of [toInsert.filter((r) => !r.jid), toInsert.filter((r) => r.jid)]) {
      for (const part of chunk(group, 500)) {
        const { error } = await supabase.from('contacts').insert(part);
        if (error) throw error;
      }
    }

    const optedOutIgnored = [...existing.values()].filter((e) => e.opted_out).length;
    res.json({
      ok: true,
      total: keys.length,
      inserted: toInsert.length,
      updated,
      invalid,
      opted_out_ignored: optedOutIgnored,
    });
  } catch (e) {
    fail(res, e);
  }
});

// ---------- campanhas ----------

router.get('/campaigns', async (_req, res) => {
  try {
    const { data: camps, error } = await supabase
      .from('campaigns')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(30);
    if (error) throw error;

    const stats = {};
    const ids = camps.map((c) => c.id);
    if (ids.length) {
      const { data: st, error: e2 } = await supabase.from('campaign_stats').select('*').in('campaign_id', ids);
      if (e2) throw e2;
      for (const s of st || []) stats[s.campaign_id] = s;
    }
    const empty = { total: 0, pending: 0, sent: 0, delivered: 0, read: 0, failed: 0, skipped: 0 };
    const { data: teams } = await supabase.from('teams').select('id,name');
    const teamName = new Map((teams || []).map((t) => [t.id, t.name]));
    const { data: chans } = await supabase.from('channels').select('id,name,driver');
    const chanOf = new Map((chans || []).map((c) => [c.id, c]));
    res.json(
      camps.map((c) => ({
        ...c,
        team_name: c.team_id ? teamName.get(c.team_id) || null : null,
        channel_name: chanOf.get(c.channel_id)?.name || null,
        channel_driver: chanOf.get(c.channel_id)?.driver || null,
        stats: stats[c.id] || empty,
      }))
    );
  } catch (e) {
    fail(res, e);
  }
});

router.post('/campaigns', async (req, res) => {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    const messageBody = String(b.message_body || '').trim();
    if (!name) return bad(res, 'informe o nome da campanha');

    const minDelay = clamp(b.min_delay_s, 3, 600, 10);
    const maxDelay = Math.max(minDelay, clamp(b.max_delay_s, 3, 1200, 30));
    const dailyLimit = clamp(b.daily_limit, 1, 5000, 150);
    const windowStart = clamp(b.window_start, 0, 23, 8);
    const windowEnd = clamp(b.window_end, 1, 24, 20);
    if (windowEnd <= windowStart) return bad(res, 'o horario final deve ser maior que o inicial');

    const teamId = b.team_id || null;
    if (teamId) {
      const { data: team } = await supabase.from('teams').select('id').eq('id', teamId).maybeSingle();
      if (!team) return bad(res, 'equipe nao encontrada');
    }

    // Canal escolhido (qualquer tipo). Sem escolha: o primeiro numero por QR Code.
    let chQuery = supabase.from('channels').select('*');
    chQuery = b.channel_id ? chQuery.eq('id', b.channel_id) : chQuery.eq('driver', 'evolution_baileys');
    const { data: channel, error: eCh } = await chQuery.order('created_at').limit(1).maybeSingle();
    if (eCh) throw eCh;
    if (!channel) return bad(res, 'nenhum canal encontrado');
    if (!CAMPAIGN_DRIVERS.includes(channel.driver)) {
      return bad(res, 'campanhas funcionam no WhatsApp e no Telegram (o Instagram nao permite disparo em massa)');
    }

    // WhatsApp oficial: a campanha usa um MODELO aprovado pela Meta (texto livre so vale na janela de 24 h)
    let template = null;
    let templateParams = [];
    if (channel.driver === 'meta_cloud') {
      const tn = String(b.template_name || '').trim();
      const tl = String(b.template_language || '').trim();
      if (!tn || !tl) return bad(res, 'no WhatsApp oficial a campanha precisa de um modelo aprovado');
      const { data: t } = await supabase
        .from('message_templates')
        .select('*')
        .eq('channel_id', channel.id)
        .eq('name', tn)
        .eq('language', tl)
        .maybeSingle();
      if (!t || t.status !== 'APPROVED' || !t.supported) return bad(res, 'modelo nao encontrado ou nao aprovado');
      templateParams = Array.isArray(b.template_params) ? b.template_params.map(String) : [];
      if (templateParams.length !== t.params_count) {
        return bad(res, `o modelo tem ${t.params_count} variavel(is): informe o que vai em cada uma`);
      }
      if (!templateParams.every((p) => ['first_name', 'full_name'].includes(p) || /^text:.{1,200}$/.test(p))) {
        return bad(res, 'variavel invalida (use primeiro nome, nome completo ou um texto fixo)');
      }
      template = t;
    } else if (!messageBody) {
      return bad(res, 'informe a mensagem');
    }

    const { data: camp, error } = await supabase
      .from('campaigns')
      .insert({
        name,
        channel_id: channel.id,
        message_body: template ? template.body_text : messageBody,
        ...(template ? { template_name: template.name, template_language: template.language, template_params: templateParams } : {}),
        min_delay_s: minDelay,
        max_delay_s: maxDelay,
        daily_limit: dailyLimit,
        window_start: windowStart,
        window_end: windowEnd,
        team_id: teamId,
        status: 'draft',
      })
      .select()
      .single();
    if (error) throw error;

    // Destinatarios: so contatos com opt-in que nao pediram para sair (e etiqueta, se informada)
    const tag = String(b.tag || '').trim().toLowerCase();
    let from = 0;
    let added = 0;
    for (;;) {
      let q = supabase
        .from('contacts')
        .select('id')
        .eq('opt_in', true)
        .eq('opted_out', false)
        .order('id')
        .range(from, from + 999);
      q = channel.driver === 'telegram' ? q.like('jid', '%@telegram') : q.not('phone', 'is', null);
      if (tag) q = q.contains('tags', [tag]);
      const { data, error: eC } = await q;
      if (eC) throw eC;
      if (!data.length) break;

      const rows = data.map((c) => ({ campaign_id: camp.id, contact_id: c.id }));
      for (const part of chunk(rows, 500)) {
        const { error: eR } = await supabase.from('campaign_recipients').insert(part);
        if (eR) throw eR;
      }
      added += data.length;
      if (data.length < 1000) break;
      from += 1000;
    }

    if (!added) {
      await supabase.from('campaigns').delete().eq('id', camp.id);
      return bad(res, 'nenhum contato com opt-in encontrado' + (tag ? ` para a etiqueta "${tag}"` : ''));
    }
    res.json({ ok: true, campaign: camp, recipients: added });
  } catch (e) {
    fail(res, e);
  }
});

router.get('/campaigns/:id/recipients', async (req, res) => {
  try {
    let q = supabase
      .from('campaign_recipients')
      .select('id,status,error,sent_at,contact:contacts(name,phone,jid)')
      .eq('campaign_id', req.params.id)
      .order('seq')
      .limit(200);
    if (req.query.status) q = q.eq('status', String(req.query.status));
    const { data, error } = await q;
    if (error) throw error;
    res.json(data);
  } catch (e) {
    fail(res, e);
  }
});

// { team_id: "uuid" | null } muda a equipe que recebe as respostas (nao vale para campanha encerrada)
router.post('/campaigns/:id/team', async (req, res) => {
  try {
    const teamId = req.body?.team_id || null;
    const { data: c } = await supabase.from('campaigns').select('id,status').eq('id', req.params.id).maybeSingle();
    if (!c) return res.status(404).json({ error: 'campanha nao encontrada' });
    if (['done', 'canceled'].includes(c.status)) return bad(res, 'campanha ja encerrada');
    if (teamId) {
      const { data: team } = await supabase.from('teams').select('id').eq('id', teamId).maybeSingle();
      if (!team) return bad(res, 'equipe nao encontrada');
    }
    const { error } = await supabase.from('campaigns').update({ team_id: teamId }).eq('id', c.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

// ---------- anexo da campanha (imagem, video ou documento) ----------

const decodeH = (v) => {
  try {
    return decodeURIComponent(String(v || ''));
  } catch {
    return String(v || '');
  }
};
const rawBody = express.raw({ type: () => true, limit: MAX_BYTES + 1024 });

// Corpo = bytes do arquivo. Cabecalhos: X-File-Type (tipo real) e X-File-Name (encodeURIComponent).
// ATENCAO: estas rotas ficam ANTES de "/campaigns/:id/:action" para nao serem confundidas com ela.
router.post('/campaigns/:id/media', rawBody, async (req, res) => {
  try {
    const { data: c, error } = await supabase
      .from('campaigns')
      .select('id,status,channel_id')
      .eq('id', req.params.id)
      .maybeSingle();
    if (error) throw error;
    if (!c) return res.status(404).json({ error: 'campanha nao encontrada' });
    if (!['draft', 'paused'].includes(c.status)) {
      return bad(res, 'so e possivel trocar o anexo de uma campanha em rascunho ou pausada');
    }
    const { data: ch } = await supabase.from('channels').select('driver').eq('id', c.channel_id).maybeSingle();
    if (ch?.driver === 'meta_cloud') {
      return bad(res, 'no WhatsApp oficial a campanha usa um modelo aprovado; anexos ainda nao sao suportados nesse canal');
    }

    const buffer = req.body;
    if (!Buffer.isBuffer(buffer) || !buffer.length) return bad(res, 'arquivo vazio');
    if (buffer.length > MAX_BYTES) return res.status(413).json({ error: 'arquivo muito grande (maximo 20 MB)' });

    const mime = decodeH(req.get('x-file-type')).split(';')[0].trim().toLowerCase() || 'application/octet-stream';
    const kind = kindFromMime(mime);
    if (kind === 'audio') return bad(res, 'audio nao pode ser anexado a uma campanha. Use imagem, video ou PDF.');

    const name = decodeH(req.get('x-file-name')).trim().slice(0, 120) || defaultName(kind, mime);
    const path = mediaPath(c.channel_id, `campanha-${c.id}`, name);
    await uploadMedia(path, buffer, mime);

    const { error: e2 } = await supabase
      .from('campaigns')
      .update({ media_path: path, media_mime: mime, media_name: name, media_size: buffer.length, note: null })
      .eq('id', c.id);
    if (e2) throw e2;
    res.json({ ok: true, media: { name, mime, size: buffer.length, kind } });
  } catch (e) {
    fail(res, e);
  }
});

router.post('/campaigns/:id/media/remove', async (req, res) => {
  try {
    const { data: c, error } = await supabase.from('campaigns').select('id,status').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!c) return res.status(404).json({ error: 'campanha nao encontrada' });
    if (!['draft', 'paused'].includes(c.status)) return bad(res, 'so e possivel remover o anexo de uma campanha em rascunho ou pausada');
    const { error: e2 } = await supabase
      .from('campaigns')
      .update({ media_path: null, media_mime: null, media_name: null, media_size: null })
      .eq('id', c.id);
    if (e2) throw e2;
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

const TRANSITIONS = {
  start: { from: ['draft', 'paused'], to: 'running' },
  pause: { from: ['running'], to: 'paused' },
  cancel: { from: ['draft', 'running', 'paused'], to: 'canceled' },
};

router.post('/campaigns/:id/:action', async (req, res) => {
  try {
    const t = TRANSITIONS[req.params.action];
    if (!t) return res.status(404).json({ error: 'acao desconhecida' });

    const { data: c, error } = await supabase.from('campaigns').select('id,status').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!c) return res.status(404).json({ error: 'campanha nao encontrada' });
    if (!t.from.includes(c.status)) return bad(res, `nao e possivel esta acao em campanha "${c.status}"`);

    const { error: e2 } = await supabase.from('campaigns').update({ status: t.to, note: null }).eq('id', c.id);
    if (e2) throw e2;
    res.json({ ok: true, status: t.to });
  } catch (e) {
    fail(res, e);
  }
});

export default router;
