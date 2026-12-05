import express, { Router } from 'express';
import { supabase } from '../db.js';
import * as messaging from '../services/messaging.js';
import { startCampaign } from '../services/campaigns.js';
import { prettyName } from '../services/names.js';
import { MAX_BYTES, defaultName, kindFromMime, mediaPath, uploadMedia } from '../services/media.js';

// Estas rotas sao montadas dentro de /api (ja protegidas pelo login; somente administradores).
const router = Router();

const fail = (res, e, code = 500) => res.status(code).json({ error: e.message || String(e) });
const bad = (res, msg) => res.status(400).json({ error: msg });

const { normalizePhone } = messaging;
// Usa canonicalPhone do messaging.js se existir; senao fica so a normalizacao (sem derrubar o servidor)
const canonicalPhone = (v) => {
  const n = normalizePhone(v);
  if (!n) return '';
  return String((messaging.canonicalPhone ? messaging.canonicalPhone(n) : n) || '');
};

const isTrue = (v) => v === true || v === 'true' || v === 1 || v === '1';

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

const cleanName = (v) => (String(v ?? '').trim() ? String(prettyName(v) || '').slice(0, 100) || null : null);
const cleanTags = (list) => [
  ...new Set((Array.isArray(list) ? list : String(list || '').split(',')).map((t) => String(t).trim().toLowerCase().slice(0, 40)).filter(Boolean)),
];

// Mesmo celular brasileiro com e sem o nono digito
function phoneVariants(phone) {
  const m9 = /^55(\d{2})9([6-9]\d{7})$/.exec(phone);
  if (m9) return [phone, `55${m9[1]}${m9[2]}`];
  const m8 = /^55(\d{2})([6-9]\d{7})$/.exec(phone);
  if (m8) return [phone, `55${m8[1]}9${m8[2]}`];
  return [phone];
}

// Le todas as linhas de uma consulta (o Supabase devolve no maximo 1000 por vez)
async function fetchAll(build) {
  const all = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build().range(from, from + 999);
    if (error) throw error;
    all.push(...data);
    if (data.length < 1000) return all;
  }
}

// items: [{ phone, chat_id, name }] ou ["numero"] -> Map chave -> { phone, jid, name }
function parseContactItems(items, telegramChannel) {
  const map = new Map();
  let invalid = 0;
  for (const item of items) {
    const c = typeof item === 'object' && item !== null ? item : { phone: item };
    const raw = String(c.chat_id || c.phone || '').trim();
    const isTelegram = telegramChannel || !!c.chat_id || /@telegram$/i.test(raw);
    let key;
    let ids;
    if (isTelegram) {
      const chatId = telegramChatId(raw);
      if (!chatId) {
        invalid++;
        continue;
      }
      key = `${chatId}@telegram`;
      ids = { phone: null, jid: key };
    } else {
      const phone = canonicalPhone(raw);
      if (phone.length < 12 || phone.length > 15) {
        invalid++;
        continue;
      }
      key = phone;
      ids = { phone, jid: null };
    }
    const name = cleanName(c.name);
    if (!map.has(key)) map.set(key, { ...ids, name });
    else if (name && !map.get(key).name) map.get(key).name = name;
  }
  return { map, invalid };
}

// Map chave -> contato ja salvo
async function lookupContacts(keys, tenantId) {
  const columns = 'id,name,phone,jid,tags,opt_in,opted_out';
  const phones = keys.filter((k) => !k.endsWith('@telegram'));
  const jids = keys.filter((k) => k.endsWith('@telegram'));
  const rows = [];
  for (const [column, values] of [['phone', [...new Set(phones.flatMap(phoneVariants))]], ['jid', jids]]) {
    for (const part of chunk(values, 200)) {
      const { data, error } = await supabase.from('contacts').select(columns).eq('tenant_id', tenantId).in(column, part);
      if (error) throw error;
      rows.push(...data);
    }
  }
  const byPhone = new Map(rows.filter((r) => r.phone).map((r) => [r.phone, r]));
  const byJid = new Map(rows.filter((r) => r.jid).map((r) => [r.jid, r]));
  const found = new Map();
  for (const key of keys) {
    if (key.endsWith('@telegram')) {
      if (byJid.has(key)) found.set(key, byJid.get(key));
      continue;
    }
    const matches = phoneVariants(key).map((p) => byPhone.get(p)).filter(Boolean);
    // Com duplicidade, quem pediu para sair tem prioridade; depois quem tem nome
    const best = matches.find((r) => r.opted_out) || matches.find((r) => r.name) || matches[0];
    if (best) found.set(key, best);
  }
  return found;
}

async function isTelegramChannel(channelId, tenantId) {
  if (!channelId) return false;
  const { data, error } = await supabase.from('channels').select('driver').eq('id', channelId).eq('tenant_id', tenantId).maybeSingle();
  if (error) throw error;
  if (!data) throw Object.assign(new Error('canal nao encontrado'), { httpStatus: 400 });
  return data.driver === 'telegram';
}

// ---------- contatos ----------

router.get('/contacts', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const limit = clamp(req.query.limit ?? 100, 1, 1000, 100);
    const offset = clamp(req.query.offset ?? 0, 0, 10_000_000, 0);
    // remove caracteres que quebram o filtro "or" do Supabase
    const q = String(req.query.q || '').replace(/[,()"\\*%:]/g, ' ').trim().slice(0, 80);
    const tag = String(req.query.tag || '').trim().toLowerCase();

    const build = (options) => {
      let query = supabase
        .from('contacts')
        .select(options?.head ? 'id' : 'id,name,phone,jid,tags,opt_in,opted_out', options)
        .eq('tenant_id', tenantId);
      if (q) {
        const parts = [`name.ilike.%${q}%`, `phone.ilike.%${q}%`, `jid.ilike.%${q}%`];
        const digits = q.replace(/\D/g, '');
        if (digits.length >= 4 && digits !== q && /^[\d\s+.-]+$/.test(q)) parts.push(`phone.ilike.%${digits}%`);
        query = query.or(parts.join(','));
      }
      if (tag) query = query.contains('tags', [tag]);
      if (isTrue(req.query.opt_in)) query = query.eq('opted_out', false); // so exclui quem pediu para sair
      return query;
    };

    const { count, error: eCount } = await build({ count: 'exact', head: true });
    if (eCount) throw eCount;
    let items = [];
    if (offset < (count || 0)) {
      const { data, error } = await build()
        .order('name', { ascending: true, nullsFirst: false })
        .order('id')
        .range(offset, offset + limit - 1);
      if (error) throw error;
      items = data;
    }
    res.json({ total: count || 0, items });
  } catch (e) {
    fail(res, e);
  }
});

router.get('/contacts/tags', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const rows = await fetchAll(() => supabase.from('contacts').select('id,tags,opt_in,opted_out').eq('tenant_id', tenantId).order('id'));
    const tags = new Map();
    for (const r of rows) {
      for (const tag of r.tags || []) {
        const t = tags.get(tag) || { tag, eligible: 0, total: 0 };
        t.total++;
        if (!r.opted_out) t.eligible++;
        tags.set(tag, t);
      }
    }
    res.json({ items: [...tags.values()].sort((a, b) => a.tag.localeCompare(b.tag, 'pt-BR')) });
  } catch (e) {
    fail(res, e);
  }
});

// { id?, name, phone, chat_id, tags, opt_in }
router.post('/contacts', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const b = req.body || {};
    const rawPhone = String(b.phone ?? '').trim();
    const rawChat = String(b.chat_id ?? '').trim();

    const phone = rawPhone ? canonicalPhone(rawPhone) : null;
    if (rawPhone && (phone.length < 12 || phone.length > 15)) return bad(res, 'telefone invalido (informe DDD + numero)');
    const chatId = rawChat ? telegramChatId(rawChat) : null;
    if (rawChat && !chatId) return bad(res, 'chat_id do Telegram invalido');
    const jid = chatId ? `${chatId}@telegram` : null;

    let existing = null;
    if (b.id) {
      const { data, error } = await supabase.from('contacts').select('*').eq('id', b.id).eq('tenant_id', tenantId).maybeSingle();
      if (error) throw error;
      if (!data) return res.status(404).json({ error: 'contato nao encontrado' });
      existing = data;
    } else {
      if (!phone && !jid) return bad(res, 'informe o telefone ou o chat_id');
      const found = await lookupContacts([phone, jid].filter(Boolean), tenantId);
      existing = found.get(phone) || found.get(jid) || null;
    }

    const patch = {};
    // Na edicao (com id) o nome vazio apaga; no cadastro sem id, nunca sobrescreve com vazio
    if (b.name !== undefined && (b.id || cleanName(b.name))) patch.name = cleanName(b.name);
    if (phone && (b.id || !existing)) patch.phone = phone;
    if (jid) patch.jid = jid;
    if (b.tags !== undefined) {
      patch.tags = b.id ? cleanTags(b.tags) : cleanTags([...(existing?.tags || []), ...cleanTags(b.tags)]);
    }
    if (b.opt_in !== undefined) {
      const optIn = isTrue(b.opt_in);
      // Quem pediu para sair continua fora (opted_out nao e alterado aqui)
      patch.opt_in = optIn;
      if (optIn && !existing?.opt_in) patch.opt_in_at = new Date().toISOString();
      if (!optIn) patch.opt_in_at = null;
    }

    let query;
    if (existing) {
      if (!Object.keys(patch).length) return res.json({ ok: true, contact: existing, created: false });
      query = supabase.from('contacts').update(patch).eq('id', existing.id).eq('tenant_id', tenantId);
    } else {
      query = supabase.from('contacts').insert({ tags: [], opt_in: true, opt_in_at: new Date().toISOString(), ...patch, tenant_id: tenantId });
    }
    const { data: contact, error } = await query.select().single();
    if (error?.code === '23505') return res.status(409).json({ error: 'ja existe um contato com este telefone ou chat_id' });
    if (error) throw error;
    res.json({ ok: true, contact, created: !existing });
  } catch (e) {
    fail(res, e);
  }
});

// { force?: true } para excluir mesmo quem pediu para sair
router.post('/contacts/:id/delete', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const { data: c, error } = await supabase.from('contacts').select('id,opted_out').eq('id', req.params.id).eq('tenant_id', tenantId).maybeSingle();
    if (error) throw error;
    if (!c) return res.status(404).json({ error: 'contato nao encontrado' });
    // Apagar um descadastrado perde o registro do "SAIR": ele poderia voltar numa importacao
    if (c.opted_out && !isTrue(req.body?.force)) {
      return res.status(409).json({
        error: 'este contato pediu para nao receber mensagens; excluir apaga esse registro. Envie force: true para confirmar',
      });
    }
    const { error: e2 } = await supabase.from('contacts').delete().eq('id', c.id).eq('tenant_id', tenantId);
    if (e2?.code === '23503') {
      return res.status(409).json({ error: 'contato com historico (conversas ou campanhas) nao pode ser excluido' });
    }
    if (e2) throw e2;
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

// { phones: ["61999998888", ...], channel_id? }
router.post('/contacts/resolve-phones', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const { phones, channel_id = null } = req.body || {};
    if (!Array.isArray(phones) || !phones.length) return bad(res, 'envie a lista "phones"');
    if (phones.length > 5000) return bad(res, 'maximo de 5000 numeros por vez');

    const { map, invalid } = parseContactItems(phones, await isTelegramChannel(channel_id, tenantId));
    const existing = await lookupContacts([...map.keys()], tenantId);
    const items = [...map.entries()].map(([key, c]) => {
      const ex = existing.get(key);
      return {
        phone: ex?.phone || c.phone,
        jid: ex?.jid || c.jid,
        name: ex?.name || c.name || null,
        found: !!ex,
        opt_in: ex?.opt_in || false,
        opted_out: ex?.opted_out || false,
      };
    });
    res.json({ items, total: items.length, found_count: items.filter((i) => i.found).length, invalid });
  } catch (e) {
    fail(res, e, e.httpStatus || 500);
  }
});

router.get('/contacts/summary', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const count = async (build) => {
      const { count: n, error } = await build(
        supabase.from('contacts').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId)
      );
      if (error) throw error;
      return n || 0;
    };
    // Contatos do Instagram nao tem telefone nem chat_id do Telegram e ficam fora das campanhas
    const total = await count((q) => q.or('phone.not.is.null,jid.like.%@telegram'));
    const telegram = await count((q) => q.like('jid', '%@telegram'));
    // Publico elegivel = todos que nao pediram para sair (opt-in nao e mais exigido)
    const optIn = await count((q) => q.eq('opted_out', false));
    const optedOut = await count((q) => q.eq('opted_out', true));
    res.json({ total, telegram, opt_in: optIn, opted_out: optedOut });
  } catch (e) {
    fail(res, e);
  }
});

// { contacts: [{name, phone | chat_id}], tag: "texto", channel_id?: "uuid" }  (opt_in e sempre gravado como true)
// Com canal Telegram (ou valor terminado em "@telegram") o identificador e o chat_id.
router.post('/contacts/import', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const { contacts = [], tag = '', channel_id = null } = req.body || {};
    const opt_in = true; // opt-in nao e mais exigido: grava true por padrao para nao barrar envios
    if (!Array.isArray(contacts) || !contacts.length) return bad(res, 'envie a lista "contacts"');
    if (contacts.length > 5000) return bad(res, 'maximo de 5000 contatos por importacao');

    let telegramImport = false;
    if (channel_id) {
      const { data: ch, error } = await supabase.from('channels').select('driver').eq('id', channel_id).eq('tenant_id', tenantId).maybeSingle();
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
          .eq('tenant_id', tenantId)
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
          tenant_id: tenantId,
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
        const { error } = await supabase.from('contacts').update(patch).eq('id', ex.id).eq('tenant_id', tenantId);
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

const QUALITY_GUARDS = ['yellow', 'red', 'off'];

// Datas sem fuso (campo datetime-local) sao horario de Brasilia. null = vazio; undefined = invalida.
function parseDate(v, endOfDay = false) {
  let s = String(v ?? '').trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) s += endOfDay ? 'T23:59:59' : 'T00:00:00';
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(s)) s += '-03:00';
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

async function insertRecipients(campaignId, contactIds) {
  for (const part of chunk(contactIds, 500)) {
    const { error } = await supabase
      .from('campaign_recipients')
      .insert(part.map((id) => ({ campaign_id: campaignId, contact_id: id })));
    if (error) throw error;
  }
}

// Salva a lista colada/CSV na base de contatos e devolve quem pode receber
async function upsertAudienceList(items, { telegram, optIn }, tenantId) {
  const { map, invalid } = parseContactItems(items, telegram);
  // lista de WhatsApp nao aceita chat_id e vice-versa
  let wrongChannel = 0;
  for (const key of map.keys()) {
    if (key.endsWith('@telegram') !== telegram) {
      map.delete(key);
      wrongChannel++;
    }
  }
  const existing = await lookupContacts([...map.keys()], tenantId);
  const now = new Date().toISOString();
  const excluded = { invalid: invalid + wrongChannel, no_opt_in: 0, opted_out: 0 };
  const ids = new Map(); // chave -> id elegivel
  const toInsert = [];

  for (const [key, c] of map) {
    const ex = existing.get(key);
    if (!ex) {
      toInsert.push({
        ...(telegram ? { jid: c.jid, phone: null } : { phone: c.phone }),
        tenant_id: tenantId,
        name: c.name,
        tags: [],
        opt_in: optIn,
        opt_in_at: optIn ? now : null,
      });
      continue;
    }
    const patch = {};
    if (c.name && c.name !== ex.name) patch.name = c.name; // nome vazio nunca apaga o salvo
    if (optIn && !ex.opt_in && !ex.opted_out) {
      patch.opt_in = true;
      patch.opt_in_at = now;
    }
    if (Object.keys(patch).length) {
      const { error } = await supabase.from('contacts').update(patch).eq('id', ex.id).eq('tenant_id', tenantId);
      if (error) throw error;
    }
    if (ex.opted_out) excluded.opted_out++;
    else if (!ex.opt_in && !patch.opt_in) excluded.no_opt_in++;
    else ids.set(key, ex.id);
  }

  for (const part of chunk(toInsert, 500)) {
    const { data, error } = await supabase.from('contacts').insert(part).select('id,phone,jid');
    if (error) throw error;
    if (!optIn) excluded.no_opt_in += data.length;
    else for (const r of data) ids.set(telegram ? r.jid : r.phone, r.id);
  }

  // mantem a ordem em que a lista foi colada
  const ordered = [...map.keys()].map((k) => ids.get(k)).filter(Boolean);
  return { ids: [...new Set(ordered)], excluded };
}

// { mode: 'all' } | { mode: 'tag', tag } | { mode: 'list' | 'csv', items }
async function resolveAudience(audience, channel, tenantId) {
  const telegram = channel.driver === 'telegram';
  if (['list', 'csv'].includes(audience.mode)) {
    return upsertAudienceList(audience.items, { telegram, optIn: true }, tenantId);
  }
  const tag = audience.mode === 'tag' ? String(audience.tag || '').trim().toLowerCase() : '';
  const rows = await fetchAll(() => {
    let q = supabase.from('contacts').select('id').eq('tenant_id', tenantId).eq('opted_out', false).order('id');
    q = telegram ? q.like('jid', '%@telegram') : q.not('phone', 'is', null);
    if (tag) q = q.contains('tags', [tag]);
    return q;
  });
  return { ids: rows.map((r) => r.id), excluded: null };
}

router.get('/campaigns', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const { data: camps, error } = await supabase
      .from('campaigns')
      .select('*')
      .eq('tenant_id', tenantId)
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
    const { data: teams } = await supabase.from('teams').select('id,name').eq('tenant_id', tenantId);
    const teamName = new Map((teams || []).map((t) => [t.id, t.name]));
    const { data: chans } = await supabase.from('channels').select('id,name,driver').eq('tenant_id', tenantId);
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
    const tenantId = req.agent.tenant_id;
    const b = req.body || {};
    const name = String(b.name || '').trim();
    const messageBody = String(b.message_body || '').trim();
    if (!name) return bad(res, 'informe o nome da campanha');

    // Aceita os nomes novos (_sec) e os antigos (_s), que o painel atual ainda envia
    const minDelay = clamp(b.min_delay_sec ?? b.min_delay_s, 3, 600, 3);
    const maxDelay = Math.max(minDelay, clamp(b.max_delay_sec ?? b.max_delay_s, 3, 1200, 8));
    const dailyLimit = clamp(b.daily_limit, 1, 5000, 150);
    const windowStart = clamp(b.window_start, 0, 23, 8);
    const windowEnd = clamp(b.window_end, 1, 24, 20);
    if (windowEnd <= windowStart) return bad(res, 'o horario final deve ser maior que o inicial');

    const scheduledAt = parseDate(b.scheduled_at);
    const expiresAt = parseDate(b.expires_at, true);
    if (scheduledAt === undefined) return bad(res, 'data de agendamento invalida');
    if (expiresAt === undefined) return bad(res, 'data limite invalida');
    if (expiresAt && Date.parse(expiresAt) <= Math.max(Date.now(), Date.parse(scheduledAt || 0) || 0)) {
      return bad(res, 'a data limite deve ser no futuro e depois do agendamento');
    }

    const allowedDays = b.allowed_days === undefined || b.allowed_days === null
      ? [0, 1, 2, 3, 4, 5, 6]
      : Array.isArray(b.allowed_days)
        ? [...new Set(b.allowed_days.filter((d) => d !== '' && d !== null).map(Number))].sort()
        : [];
    if (!allowedDays.length || !allowedDays.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
      return bad(res, 'escolha ao menos um dia da semana (0 = domingo ... 6 = sabado)');
    }

    const qualityGuard = b.quality_guard || 'yellow';
    if (!QUALITY_GUARDS.includes(qualityGuard)) return bad(res, 'quality_guard invalido (yellow, red ou off)');

    // Sem "audience" (painel antigo): etiqueta, se informada, ou todos
    const audience = b.audience || (String(b.tag || '').trim() ? { mode: 'tag', tag: b.tag } : { mode: 'all' });
    if (!['all', 'tag', 'list', 'csv'].includes(audience.mode)) return bad(res, 'publico invalido');
    if (audience.mode === 'tag' && !String(audience.tag || '').trim()) return bad(res, 'informe a etiqueta');
    if (['list', 'csv'].includes(audience.mode)) {
      if (!Array.isArray(audience.items) || !audience.items.length) return bad(res, 'a lista de contatos esta vazia');
      if (audience.items.length > 5000) return bad(res, 'maximo de 5000 contatos por lista');
    }

    const teamId = b.team_id || null;
    if (teamId) {
      const { data: team } = await supabase.from('teams').select('id').eq('id', teamId).eq('tenant_id', tenantId).maybeSingle();
      if (!team) return bad(res, 'equipe nao encontrada');
    }

    // Canal escolhido (qualquer tipo). Sem escolha: o primeiro numero por QR Code.
    let chQuery = supabase.from('channels').select('*').eq('tenant_id', tenantId);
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
        .eq('tenant_id', tenantId)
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
        tenant_id: tenantId,
        channel_id: channel.id,
        message_body: template ? template.body_text : messageBody,
        ...(template ? { template_name: template.name, template_language: template.language, template_params: templateParams } : {}),
        min_delay_s: minDelay,
        max_delay_s: maxDelay,
        min_delay_sec: minDelay,
        max_delay_sec: maxDelay,
        scheduled_at: scheduledAt,
        expires_at: expiresAt,
        allowed_days: allowedDays,
        enable_bot: isTrue(b.enable_bot),
        quality_guard: qualityGuard,
        created_by: req.agent?.id || null,
        daily_limit: dailyLimit,
        window_start: windowStart,
        window_end: windowEnd,
        team_id: teamId,
        status: 'draft',
      })
      .select()
      .single();
    if (error) throw error;

    // Destinatarios: todos os contatos que nao pediram para sair (opted_out = false)
    let recipients;
    let excluded;
    try {
      const result = await resolveAudience(audience, channel, tenantId);
      excluded = result.excluded;
      recipients = result.ids.length;
      if (recipients) await insertRecipients(camp.id, result.ids);
    } catch (e) {
      await supabase.from('campaigns').delete().eq('id', camp.id).eq('tenant_id', tenantId); // nao deixa campanha pela metade
      throw e;
    }

    if (!recipients) {
      await supabase.from('campaigns').delete().eq('id', camp.id).eq('tenant_id', tenantId);
      const detail = excluded
        ? ` (descadastrados: ${excluded.opted_out}, invalidos: ${excluded.invalid})`
        : audience.mode === 'tag' ? ` para a etiqueta "${audience.tag}"` : '';
      return bad(res, 'nenhum contato encontrado' + detail);
    }

    // API oficial inicia sozinha. QR Code e Telegram ficam em rascunho (para anexar arquivo), salvo start: true.
    const autoStart = b.start !== undefined ? isTrue(b.start) : channel.driver === 'meta_cloud';
    let started = { status: 'draft', pause_reason: null, warning: null };
    if (autoStart) {
      try {
        started = await startCampaign(camp.id);
      } catch (e) {
        started.warning = `campanha criada, mas nao iniciada: ${e.message}`;
      }
    }

    res.json({
      ok: true,
      campaign: { ...camp, status: started.status, pause_reason: started.pause_reason },
      recipients,
      excluded,
      status: started.status,
      pause_reason: started.pause_reason,
      warning: started.warning,
    });
  } catch (e) {
    fail(res, e);
  }
});

// ---------- relatorio e duplicacao ----------

// Cada etapa inclui as seguintes (quem leu tambem foi enviado e entregue)
function stagesOf(r) {
  const replied = !!r.replied_at;
  const read = replied || !!r.read_at || r.status === 'read';
  const delivered = read || !!r.delivered_at || r.status === 'delivered';
  const sent = delivered || r.status === 'sent';
  return {
    queued: r.status === 'pending',
    sent,
    delivered,
    read,
    replied,
    failed: !replied && r.status === 'failed',
    skipped: r.status === 'skipped',
  };
}

const currentState = (s) => ['replied', 'read', 'delivered', 'sent', 'failed', 'skipped'].find((k) => s[k]) || 'queued';
const REPORT_STATUSES = ['queued', 'sent', 'delivered', 'read', 'replied', 'failed', 'skipped'];

router.get('/campaigns/:id/report', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const status = String(req.query.status || '');
    if (status && !REPORT_STATUSES.includes(status)) return bad(res, 'status invalido');

    const { data: c, error } = await supabase.from('campaigns').select('*').eq('id', req.params.id).eq('tenant_id', tenantId).maybeSingle();
    if (error) throw error;
    if (!c) return res.status(404).json({ error: 'campanha nao encontrada' });

    const one = async (table, columns, id) => {
      if (!id) return null;
      const { data, error: e } = await supabase.from(table).select(columns).eq('id', id).eq('tenant_id', tenantId).maybeSingle();
      if (e) throw e;
      return data;
    };
    const [channel, team, creator, rows] = await Promise.all([
      one('channels', 'name,driver,config', c.channel_id),
      one('teams', 'name', c.team_id),
      one('agents', 'name', c.created_by),
      fetchAll(() =>
        supabase
          .from('campaign_recipients')
          .select('id,status,error,sent_at,delivered_at,read_at,replied_at,contact:contacts(id,name,phone,jid)')
          .eq('campaign_id', c.id)
          .order('seq')
      ),
    ]);

    const funnel = { total: rows.length, sent: 0, delivered: 0, read: 0, replied: 0, failed: 0, queued: 0, skipped: 0 };
    const all = rows.map((r) => {
      const stages = stagesOf(r);
      for (const key of REPORT_STATUSES) if (stages[key]) funnel[key]++;
      return { row: { ...r, state: currentState(stages) }, stages };
    });
    funnel.engagement_pct = funnel.sent ? Math.round((funnel.replied / funnel.sent) * 1000) / 10 : 0;

    const q = String(req.query.q || '').trim().toLowerCase();
    const digits = /^[\d\s()+-]+$/.test(q) ? q.replace(/\D/g, '') : '';
    const filtered = all.filter(({ row, stages }) => {
      if (status && !stages[status]) return false;
      if (!q) return true;
      const ct = row.contact || {};
      return (
        String(ct.name || '').toLowerCase().includes(q) ||
        String(ct.phone || ct.jid || '').toLowerCase().includes(q) ||
        (!!digits && String(ct.phone || ct.jid || '').includes(digits))
      );
    });
    const limit = clamp(req.query.limit ?? 200, 1, 1000, 200);
    const offset = clamp(req.query.offset ?? 0, 0, 10_000_000, 0);

    res.json({
      campaign: {
        ...c,
        channel_name: channel?.name || null,
        channel_driver: channel?.driver || null,
        quality_rating: channel?.config?.quality_rating || null,
        team_name: team?.name || null,
        created_by_name: creator?.name || null,
      },
      funnel,
      audience_preview: rows.slice(0, 60).map((r) => r.contact).filter(Boolean),
      recipients: filtered.slice(offset, offset + limit).map((x) => x.row),
      filtered_total: filtered.length,
    });
  } catch (e) {
    fail(res, e);
  }
});

const COPY_FIELDS = [
  'channel_id', 'message_body', 'template_name', 'template_language', 'template_params', 'team_id',
  'min_delay_s', 'max_delay_s', 'min_delay_sec', 'max_delay_sec', 'daily_limit', 'window_start', 'window_end',
  'allowed_days', 'enable_bot', 'quality_guard', 'media_path', 'media_mime', 'media_name', 'media_size',
];

router.post('/campaigns/:id/duplicate', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const { data: c, error } = await supabase.from('campaigns').select('*').eq('id', req.params.id).eq('tenant_id', tenantId).maybeSingle();
    if (error) throw error;
    if (!c) return res.status(404).json({ error: 'campanha nao encontrada' });

    const copy = { name: `${c.name} (cópia)`, tenant_id: tenantId, status: 'draft', created_by: req.agent?.id || null };
    for (const f of COPY_FIELDS) if (c[f] !== null && c[f] !== undefined) copy[f] = c[f];
    // Datas que ja passaram nao sao copiadas (a copia venceria ou dispararia na hora)
    for (const f of ['scheduled_at', 'expires_at']) if (c[f] && Date.parse(c[f]) > Date.now()) copy[f] = c[f];

    const rows = await fetchAll(() =>
      supabase.from('campaign_recipients').select('contact_id').eq('campaign_id', c.id).order('seq')
    );
    const { data: camp, error: e2 } = await supabase.from('campaigns').insert(copy).select().single();
    if (e2) throw e2;
    const ids = rows.map((r) => r.contact_id).filter(Boolean);
    try {
      await insertRecipients(camp.id, ids);
    } catch (e) {
      await supabase.from('campaigns').delete().eq('id', camp.id).eq('tenant_id', tenantId);
      throw e;
    }
    res.json({ ok: true, campaign: camp, recipients: ids.length });
  } catch (e) {
    fail(res, e);
  }
});

router.get('/campaigns/:id/recipients', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const { data: camp, error: eCamp } = await supabase
      .from('campaigns')
      .select('id')
      .eq('id', req.params.id)
      .eq('tenant_id', tenantId)
      .maybeSingle();
    if (eCamp) throw eCamp;
    if (!camp) return res.status(404).json({ error: 'campanha nao encontrada' });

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
    const tenantId = req.agent.tenant_id;
    const teamId = req.body?.team_id || null;
    const { data: c } = await supabase.from('campaigns').select('id,status').eq('id', req.params.id).eq('tenant_id', tenantId).maybeSingle();
    if (!c) return res.status(404).json({ error: 'campanha nao encontrada' });
    if (['done', 'canceled'].includes(c.status)) return bad(res, 'campanha ja encerrada');
    if (teamId) {
      const { data: team } = await supabase.from('teams').select('id').eq('id', teamId).eq('tenant_id', tenantId).maybeSingle();
      if (!team) return bad(res, 'equipe nao encontrada');
    }
    const { error } = await supabase.from('campaigns').update({ team_id: teamId }).eq('id', c.id).eq('tenant_id', tenantId);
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
    const tenantId = req.agent.tenant_id;
    const { data: c, error } = await supabase
      .from('campaigns')
      .select('id,status,channel_id')
      .eq('id', req.params.id)
      .eq('tenant_id', tenantId)
      .maybeSingle();
    if (error) throw error;
    if (!c) return res.status(404).json({ error: 'campanha nao encontrada' });
    if (!['draft', 'paused'].includes(c.status)) {
      return bad(res, 'so e possivel trocar o anexo de uma campanha em rascunho ou pausada');
    }
    const { data: ch } = await supabase.from('channels').select('driver').eq('id', c.channel_id).eq('tenant_id', tenantId).maybeSingle();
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
      .eq('id', c.id)
      .eq('tenant_id', tenantId);
    if (e2) throw e2;
    res.json({ ok: true, media: { name, mime, size: buffer.length, kind } });
  } catch (e) {
    fail(res, e);
  }
});

router.post('/campaigns/:id/media/remove', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const { data: c, error } = await supabase.from('campaigns').select('id,status').eq('id', req.params.id).eq('tenant_id', tenantId).maybeSingle();
    if (error) throw error;
    if (!c) return res.status(404).json({ error: 'campanha nao encontrada' });
    if (!['draft', 'paused'].includes(c.status)) return bad(res, 'so e possivel remover o anexo de uma campanha em rascunho ou pausada');
    const { error: e2 } = await supabase
      .from('campaigns')
      .update({ media_path: null, media_mime: null, media_name: null, media_size: null })
      .eq('id', c.id)
      .eq('tenant_id', tenantId);
    if (e2) throw e2;
    res.json({ ok: true });
  } catch (e) {
    fail(res, e);
  }
});

const TRANSITIONS = {
  start: { from: ['draft', 'paused'], to: 'running' },
  resume: { from: ['paused'], to: 'running' },
  pause: { from: ['running'], to: 'paused' },
  cancel: { from: ['draft', 'running', 'paused'], to: 'canceled' },
};

router.post('/campaigns/:id/:action', async (req, res) => {
  try {
    const tenantId = req.agent.tenant_id;
    const t = Object.hasOwn(TRANSITIONS, req.params.action) ? TRANSITIONS[req.params.action] : null;
    if (!t) return res.status(404).json({ error: 'acao desconhecida' });

    const { data: c, error } = await supabase.from('campaigns').select('id,status').eq('id', req.params.id).eq('tenant_id', tenantId).maybeSingle();
    if (error) throw error;
    if (!c) return res.status(404).json({ error: 'campanha nao encontrada' });
    // A API oficial ja inicia ao criar: um "start" repetido do painel nao e erro
    if (t.to === 'running' && c.status === 'running') return res.json({ ok: true, status: 'running' });
    if (!t.from.includes(c.status)) return bad(res, `nao e possivel esta acao em campanha "${c.status}"`);

    if (t.to === 'running') {
      // confere a qualidade e limpa pause_reason (ou mantem pausada com o motivo)
      return res.json({ ok: true, ...(await startCampaign(c.id)) });
    }

    const { error: e2 } = await supabase
      .from('campaigns')
      .update({ status: t.to, note: null, pause_reason: null })
      .eq('id', c.id)
      .eq('tenant_id', tenantId);
    if (e2) throw e2;
    res.json({ ok: true, status: t.to });
  } catch (e) {
    fail(res, e, e.httpStatus || 500);
  }
});

export default router;
