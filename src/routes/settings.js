import { Router } from 'express';
import { supabase } from '../db.js';
import { requireAdmin } from '../services/auth.js';

// requireAdmin vai em cada rota (e nao em router.use): este router e montado na raiz de /api
// e um router.use bloquearia os atendentes nas rotas registradas depois dele.
// Isolamento: TODA leitura/escrita aqui e filtrada por req.agent.tenant_id.
const router = Router();

const ACCOUNT_FIELDS = ['trade_name', 'company_type', 'legal_name', 'cnpj', 'email', 'phone', 'cep', 'address'];
const REQUIRED_FIELDS = new Set(['trade_name', 'company_type']);
const SCHEDULE_FIELDS = ['business_hours', 'timezone', 'auto_reply_enabled', 'auto_reply_message'];
const CATEGORIES = ['marketing', 'utility', 'authentication', 'service'];
const MAX_PERIOD_DAYS = 366;
const DEFAULT_TIMEZONE = 'America/Sao_Paulo';

const httpError = (status, message) => Object.assign(new Error(message), { status });
const fail = (res, e) => res.status(e.status || 500).json({ error: e.message || String(e) });
const pick = (obj, fields) => Object.fromEntries(fields.map((f) => [f, obj?.[f] ?? null]));

// Empresa do usuario logado (id vem do atendente; nome e so para o registro inicial)
const scopeOf = (req) => {
  const id = req.agent?.tenant_id;
  if (!id) throw httpError(401, 'nao autorizado');
  return { id, name: req.tenant?.name || null };
};

// Leitura pura: nao cria nada
async function readSettings(tenantId) {
  const { data, error } = await supabase.from('company_settings').select('*').eq('tenant_id', tenantId).maybeSingle();
  if (error) throw error;
  return data;
}

// Le e, se a empresa ainda nao tem registro (tenant novo), cria sob demanda
async function loadSettings(tenant) {
  const existing = await readSettings(tenant.id);
  if (existing) return existing;

  // ignoreDuplicates: duas requisicoes simultaneas nao brigam pelo mesmo tenant
  const { error } = await supabase
    .from('company_settings')
    .upsert(
      { tenant_id: tenant.id, trade_name: tenant.name, timezone: DEFAULT_TIMEZONE },
      { onConflict: 'tenant_id', ignoreDuplicates: true }
    );
  if (error) throw error;

  const created = await readSettings(tenant.id);
  if (!created) throw httpError(500, 'nao foi possivel criar as configuracoes da empresa');
  return created;
}

async function saveSettings(tenant, patch) {
  await loadSettings(tenant); // garante o registro do tenant
  const { data, error } = await supabase
    .from('company_settings')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('tenant_id', tenant.id)
    .select()
    .single();
  if (error) throw error;
  return data;
}

// ---------- validacao ----------

function parseAccount(body) {
  const patch = {};
  for (const field of ACCOUNT_FIELDS) {
    if (body[field] === undefined) continue; // campo nao enviado: mantem o que esta salvo
    if (body[field] !== null && typeof body[field] !== 'string') throw httpError(400, `${field} deve ser texto`);
    const value = String(body[field] ?? '').trim();
    if (value.length > 200) throw httpError(400, `${field}: maximo de 200 caracteres`);
    if (!value && REQUIRED_FIELDS.has(field)) throw httpError(400, `${field} e obrigatorio`);
    patch[field] = value || null;
  }
  if (patch.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(patch.email)) throw httpError(400, 'e-mail invalido');
  if (!Object.keys(patch).length) throw httpError(400, 'nenhum campo para atualizar');
  return patch;
}

function isValidTimezone(tz) {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const isTime = (v) => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);

function parseBusinessHours(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw httpError(400, 'business_hours invalido');
  const out = {};
  for (let day = 0; day <= 6; day++) {
    const d = input[String(day)];
    if (!d || typeof d.active !== 'boolean') throw httpError(400, `business_hours: informe o dia ${day} com active true/false`);
    if (!d.active) {
      out[day] = { active: false };
      continue;
    }
    const { start, end } = d;
    const lunchStart = d.lunch_start || '';
    const lunchEnd = d.lunch_end || '';
    if (!isTime(start) || !isTime(end)) throw httpError(400, `dia ${day}: horarios no formato HH:MM`);
    if (start >= end) throw httpError(400, `dia ${day}: o inicio precisa ser antes do fim`);
    if (lunchStart || lunchEnd) {
      if (!isTime(lunchStart) || !isTime(lunchEnd)) throw httpError(400, `dia ${day}: informe inicio e fim do almoco (HH:MM)`);
      if (!(start < lunchStart && lunchStart < lunchEnd && lunchEnd < end)) {
        throw httpError(400, `dia ${day}: o almoco precisa ficar dentro do expediente`);
      }
    }
    out[day] = { active: true, start, lunch_start: lunchStart, lunch_end: lunchEnd, end };
  }
  return out;
}

function parseSchedule(body) {
  const { timezone, auto_reply_enabled: enabled } = body;
  const message = typeof body.auto_reply_message === 'string' ? body.auto_reply_message.trim() : '';
  if (!isValidTimezone(timezone)) throw httpError(400, 'fuso horario invalido');
  if (typeof enabled !== 'boolean') throw httpError(400, 'auto_reply_enabled deve ser true ou false');
  if (!message) throw httpError(400, 'informe a mensagem de ausencia');
  // O Instagram limita o texto a 1000 bytes; vale o menor limite entre os canais
  if (Buffer.byteLength(message, 'utf8') > 1000) throw httpError(400, 'mensagem de ausencia muito longa (maximo de 1000 bytes)');
  return {
    business_hours: parseBusinessHours(body.business_hours),
    timezone,
    auto_reply_enabled: enabled,
    auto_reply_message: message,
  };
}

// ---------- datas no fuso da empresa ----------

function zonedParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);
  return Object.fromEntries(parts.map((p) => [p.type, p.value]));
}

// Diferenca (ms) entre o relogio local do fuso e o UTC naquele instante
function offsetAt(ms, timeZone) {
  const p = zonedParts(new Date(ms), timeZone);
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - ms;
}

// Instante UTC da meia-noite local de YYYY-MM-DD
function localMidnight(ymd, timeZone) {
  const guess = Date.parse(`${ymd}T00:00:00Z`);
  const first = guess - offsetAt(guess, timeZone);
  return new Date(guess - offsetAt(first, timeZone));
}

const addDays = (ymd, n) => new Date(Date.parse(`${ymd}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

function isDate(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const t = Date.parse(`${v}T00:00:00Z`);
  return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v; // recusa 2026-02-30
}

function parsePeriod(query, timeZone) {
  const p = zonedParts(new Date(), timeZone);
  const today = `${p.year}-${p.month}-${p.day}`;
  const to = query.to || today;
  if (!isDate(to)) throw httpError(400, 'to invalido (use YYYY-MM-DD)');
  const from = query.from || addDays(to, -6); // ultimos 7 dias, contando o dia final
  if (!isDate(from)) throw httpError(400, 'from invalido (use YYYY-MM-DD)');
  if (from > to) throw httpError(400, 'from precisa ser anterior ou igual a to');
  if (addDays(from, MAX_PERIOD_DAYS - 1) < to) throw httpError(400, `periodo maximo de ${MAX_PERIOD_DAYS} dias`);
  return { from, to, start: localMidnight(from, timeZone), end: localMidnight(addDays(to, 1), timeZone) };
}

// ---------- consumo ----------

// Categoria gravada no envio; sem ela (historico ou envio feito fora do painel):
// texto/midia conta como SERVICE e modelo fica sem classificacao (nao da para adivinhar).
function categoryOf(message) {
  if (message.meta_category) return message.meta_category.toLowerCase();
  return message.type === 'template' ? 'unclassified' : 'service';
}

// Le em paginas: o Supabase limita a quantidade de linhas por consulta
async function fetchOutbound(tenantId, start, end) {
  const all = [];
  for (;;) {
    const { data, error } = await supabase
      .from('messages')
      .select('id,type,channel_id,sent_by,meta_category,conversation:conversations(*)')
      .eq('tenant_id', tenantId)
      .eq('direction', 'out')
      .in('status', ['sent', 'delivered', 'read']) // falhas e envios pendentes nao sao consumo
      .gte('created_at', start.toISOString())
      .lt('created_at', end.toISOString())
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .range(all.length, all.length + 999);
    if (error) throw error;
    if (!data.length) return all;
    all.push(...data);
  }
}

// Sempre limitado ao tenant: um id de outra empresa nunca vira nome na resposta
async function lookupById(table, columns, ids, tenantId) {
  const found = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await supabase
      .from(table)
      .select(columns)
      .eq('tenant_id', tenantId)
      .in('id', ids.slice(i, i + 100));
    if (error) throw error;
    for (const row of data) found.set(row.id, row);
  }
  return found;
}

const GROUPS = {
  channel: {
    keyOf: (m) => m.channel_id,
    table: 'channels',
    columns: 'id,name,type,instance_name', // so isso sai na resposta; nada de credenciais do canal
    describe: (c) => ({ label: c?.name || 'Canal removido', sublabel: [c?.type, c?.instance_name].filter(Boolean).join(' · ') }),
    empty: { label: 'Sem canal', sublabel: '' },
  },
  team: {
    keyOf: (m) => m.conversation?.team_id,
    table: 'teams',
    columns: 'id,name',
    describe: (t) => ({ label: t?.name || 'Equipe removida', sublabel: '' }),
    empty: { label: 'Sem equipe', sublabel: '' },
  },
  author: {
    keyOf: (m) => m.sent_by,
    table: 'agents',
    columns: 'id,name,email',
    describe: (a) => ({ label: a?.name || 'Atendente removido', sublabel: a?.email || '' }),
    empty: { label: 'Automação / Campanha', sublabel: '' },
  },
};

const zeroCounts = () => ({ marketing: 0, utility: 0, authentication: 0, service: 0, unclassified: 0, total: 0 });

async function buildReport(tenantId, messages, group) {
  const spec = GROUPS[group];
  // Evita um relatorio "tudo Sem equipe" caso a coluna tenha outro nome no banco
  if (group === 'team' && messages.some((m) => m.conversation && !('team_id' in m.conversation))) {
    throw httpError(500, 'a tabela conversations nao tem a coluna team_id');
  }

  const buckets = new Map();
  const totals = zeroCounts();
  for (const message of messages) {
    const id = spec.keyOf(message) ?? null;
    if (!buckets.has(id)) buckets.set(id, zeroCounts());
    const category = categoryOf(message);
    for (const counts of [buckets.get(id), totals]) {
      counts[CATEGORIES.includes(category) ? category : 'unclassified'] += 1;
      counts.total += 1;
    }
  }

  const info = await lookupById(spec.table, spec.columns, [...buckets.keys()].filter((id) => id !== null), tenantId);
  const rows = [...buckets]
    .map(([id, counts]) => ({ id, ...(id === null ? spec.empty : spec.describe(info.get(id))), ...counts }))
    .sort((a, b) => b.total - a.total || a.label.localeCompare(b.label, 'pt-BR'));
  return { rows, totals };
}

// ---------- rotas ----------

router.get('/settings', requireAdmin, async (req, res) => {
  try {
    const tenant = scopeOf(req);
    const settings = await loadSettings(tenant);
    res.json({
      account: pick(settings, ACCOUNT_FIELDS),
      schedule: pick(settings, SCHEDULE_FIELDS),
      admin_name: req.agent.name,
      tenant: req.tenant ? pick(req.tenant, ['name', 'plan', 'status', 'trial_ends_at', 'limits']) : null,
    });
  } catch (e) {
    fail(res, e);
  }
});

router.post('/settings/account', requireAdmin, async (req, res) => {
  try {
    const tenant = scopeOf(req);
    const saved = await saveSettings(tenant, parseAccount(req.body || {}));
    res.json({ ok: true, account: pick(saved, ACCOUNT_FIELDS) });
  } catch (e) {
    fail(res, e);
  }
});

router.post('/settings/schedule', requireAdmin, async (req, res) => {
  try {
    const tenant = scopeOf(req);
    const saved = await saveSettings(tenant, parseSchedule(req.body || {}));
    res.json({ ok: true, schedule: pick(saved, SCHEDULE_FIELDS) });
  } catch (e) {
    fail(res, e);
  }
});

router.get('/reports/consumption', requireAdmin, async (req, res) => {
  try {
    const tenant = scopeOf(req);
    const group = req.query.group || 'channel';
    if (!Object.hasOwn(GROUPS, group)) throw httpError(400, 'group deve ser channel, team ou author');
    const settings = await readSettings(tenant.id); // leitura pura: relatorio nao cria registro
    const timeZone = settings?.timezone || DEFAULT_TIMEZONE;
    const { from, to, start, end } = parsePeriod(req.query, timeZone);
    const { rows, totals } = await buildReport(tenant.id, await fetchOutbound(tenant.id, start, end), group);
    res.json({ period: { from, to, timezone: timeZone }, group, rows, totals });
  } catch (e) {
    fail(res, e);
  }
});

export default router;
