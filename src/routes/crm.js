import { Router } from 'express';
import { supabase } from '../db.js';
import { requireAdmin } from '../services/auth.js';

const router = Router();

const STAGE_FIELDS = 'id,name,color,position,is_won,is_lost';
const DEAL_SELECT = '*, contact:contacts(id,name,phone,instagram_username), assignee:agents(id,name)';
const PAGE_SIZE = 1000;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Encaminha erros: previsiveis viram JSON, o resto vai para o tratador do server.js
const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    if (e?.code === '22P02') return res.status(400).json({ error: 'identificador ou valor invalido' });
    if (e?.code === '23502') return res.status(400).json({ error: 'campo obrigatorio nao pode ficar vazio' });
    next(e);
  }
};

// authenticate e requireActiveSubscription ja sao aplicados em routes/api.js, antes deste router

// Retorna data ou lanca o erro do Supabase
const run = async (query) => {
  const { data, error } = await query;
  if (error) throw error;
  return data;
};

const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function text(value, field, max, { required = false } = {}) {
  if (value === null || value === undefined) {
    if (required) throw new HttpError(400, `${field} e obrigatorio`);
    return null;
  }
  if (typeof value !== 'string') throw new HttpError(400, `${field} deve ser texto`);
  const clean = value.trim();
  if (required && !clean) throw new HttpError(400, `${field} e obrigatorio`);
  if (clean.length > max) throw new HttpError(400, `${field} excede ${max} caracteres`);
  return clean || null;
}

function integer(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new HttpError(400, `${field} deve ser um numero inteiro maior ou igual a zero`);
  }
  return value;
}

function bool(value, field) {
  if (typeof value !== 'boolean') throw new HttpError(400, `${field} deve ser true ou false`);
  return value;
}

// Busca um registro garantindo que pertence ao tenant
async function findOwned(table, id, tenantId, columns, notFound, status = 404) {
  if (typeof id !== 'string' && typeof id !== 'number') throw new HttpError(400, notFound);
  const row = await run(
    supabase.from(table).select(columns).eq('id', id).eq('tenant_id', tenantId).maybeSingle()
  );
  if (!row) throw new HttpError(status, notFound);
  return row;
}

const findStage = (id, tenantId, status) =>
  findOwned('crm_stages', id, tenantId, STAGE_FIELDS, 'etapa nao encontrada', status);

// Valida referencias opcionais enviadas no corpo; vazio vira null
async function optionalRefs(body, tenantId) {
  const refs = [
    ['contact_id', 'contacts', 'contato nao encontrado'],
    ['conversation_id', 'conversations', 'conversa nao encontrada'],
    ['assigned_to', 'agents', 'responsavel nao encontrado'],
  ];
  const out = {};
  for (const [field, table, message] of refs) {
    if (!has(body, field)) continue;
    const id = body[field];
    if (id === null || id === '') {
      out[field] = null;
      continue;
    }
    await findOwned(table, id, tenantId, 'id', message, 400);
    out[field] = id;
  }
  return out;
}

async function nextPosition(table, tenantId, filters = {}) {
  let query = supabase.from(table).select('position').eq('tenant_id', tenantId);
  for (const [column, value] of Object.entries(filters)) query = query.eq(column, value);
  const rows = await run(query.order('position', { ascending: false }).limit(1));
  return rows.length ? (rows[0].position ?? 0) + 1 : 0;
}

const closedAtFor = (stage) => (stage.is_won || stage.is_lost ? new Date().toISOString() : null);

const listStages = (tenantId) =>
  run(
    supabase
      .from('crm_stages')
      .select('*')
      .eq('tenant_id', tenantId)
      .order('position', { ascending: true })
      .order('id', { ascending: true })
  );

// O Supabase limita cada resposta (padrao 1000 linhas): busca em paginas
async function listDeals(tenantId) {
  const all = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const page = await run(
      supabase
        .from('crm_deals')
        .select(DEAL_SELECT)
        .eq('tenant_id', tenantId)
        .order('position', { ascending: true })
        .order('id', { ascending: true })
        .range(from, from + PAGE_SIZE - 1)
    );
    all.push(...page);
    if (page.length < PAGE_SIZE) return all;
  }
}

/* ---------- Quadro ---------- */

router.get('/crm/board', handle(async (req, res) => {
  const tenantId = req.agent.tenant_id;

  let stages = await listStages(tenantId);
  if (!stages.length) {
    await run(supabase.rpc('seed_default_crm_stages', { p_tenant_id: tenantId }));
    stages = await listStages(tenantId);
  }

  const deals = await listDeals(tenantId);
  res.json({ stages, deals });
}));

/* ---------- Etapas (colunas) ---------- */

router.post('/crm/stages', requireAdmin, handle(async (req, res) => {
  const tenantId = req.agent.tenant_id;
  const body = req.body || {};

  const row = {
    tenant_id: tenantId,
    name: text(body.name, 'name', 80, { required: true }),
    position: has(body, 'position')
      ? integer(body.position, 'position')
      : await nextPosition('crm_stages', tenantId),
    is_won: has(body, 'is_won') ? bool(body.is_won, 'is_won') : false,
    is_lost: has(body, 'is_lost') ? bool(body.is_lost, 'is_lost') : false,
  };
  const color = text(body.color, 'color', 30);
  if (color) row.color = color; // sem cor, vale o padrao do banco
  if (row.is_won && row.is_lost) throw new HttpError(400, 'a etapa nao pode ser ganho e perda ao mesmo tempo');

  const stage = await run(supabase.from('crm_stages').insert(row).select('*').single());
  res.status(201).json({ stage });
}));

router.post('/crm/stages/:id/update', requireAdmin, handle(async (req, res) => {
  const tenantId = req.agent.tenant_id;
  const body = req.body || {};
  const current = await findStage(req.params.id, tenantId);

  const patch = {};
  if (has(body, 'name')) patch.name = text(body.name, 'name', 80, { required: true });
  if (has(body, 'color')) patch.color = text(body.color, 'color', 30, { required: true });
  if (has(body, 'position')) patch.position = integer(body.position, 'position');
  if (has(body, 'is_won')) patch.is_won = bool(body.is_won, 'is_won');
  if (has(body, 'is_lost')) patch.is_lost = bool(body.is_lost, 'is_lost');
  if (!Object.keys(patch).length) throw new HttpError(400, 'nada para atualizar');

  const merged = { ...current, ...patch };
  if (merged.is_won && merged.is_lost) throw new HttpError(400, 'a etapa nao pode ser ganho e perda ao mesmo tempo');

  const stage = await run(
    supabase.from('crm_stages').update(patch).eq('id', current.id).eq('tenant_id', tenantId).select('*').single()
  );
  res.json({ stage });
}));

router.post('/crm/stages/:id/delete', requireAdmin, handle(async (req, res) => {
  const tenantId = req.agent.tenant_id;
  const stage = await findStage(req.params.id, tenantId);
  const blocked = 'a etapa possui cards: mova ou exclua os cards antes';

  const { count, error } = await supabase
    .from('crm_deals')
    .select('id', { count: 'exact', head: true })
    .eq('tenant_id', tenantId)
    .eq('stage_id', stage.id);
  if (error) throw error;
  if (count > 0) throw new HttpError(409, blocked);

  const result = await supabase.from('crm_stages').delete().eq('id', stage.id).eq('tenant_id', tenantId);
  // 23503: um card entrou na etapa entre a contagem e a exclusao
  if (result.error?.code === '23503') throw new HttpError(409, blocked);
  if (result.error) throw result.error;
  res.json({ ok: true });
}));

/* ---------- Cards ---------- */

router.post('/crm/deals', handle(async (req, res) => {
  const tenantId = req.agent.tenant_id;
  const body = req.body || {};

  const title = text(body.title, 'title', 200, { required: true });
  const stage = await findStage(body.stage_id, tenantId, 400);
  const refs = await optionalRefs(body, tenantId);

  const row = {
    ...refs,
    tenant_id: tenantId,
    title,
    stage_id: stage.id,
    notes: text(body.notes, 'notes', 5000),
    position: await nextPosition('crm_deals', tenantId, { stage_id: stage.id }),
    closed_at: closedAtFor(stage),
  };
  if (body.value_cents !== undefined && body.value_cents !== null) {
    row.value_cents = integer(body.value_cents, 'value_cents');
  }

  const deal = await run(supabase.from('crm_deals').insert(row).select(DEAL_SELECT).single());
  res.status(201).json({ deal });
}));

router.post('/crm/deals/:id/update', handle(async (req, res) => {
  const tenantId = req.agent.tenant_id;
  const body = req.body || {};
  const current = await findOwned('crm_deals', req.params.id, tenantId, 'id,stage_id', 'card nao encontrado');

  const patch = await optionalRefs(body, tenantId);
  if (has(body, 'title')) patch.title = text(body.title, 'title', 200, { required: true });
  if (has(body, 'notes')) patch.notes = text(body.notes, 'notes', 5000);
  if (has(body, 'value_cents')) {
    patch.value_cents = body.value_cents === null ? null : integer(body.value_cents, 'value_cents');
  }
  if (has(body, 'position')) patch.position = integer(body.position, 'position');

  if (has(body, 'stage_id')) {
    const stage = await findStage(body.stage_id, tenantId, 400);
    // So recalcula closed_at quando muda de coluna (reordenar nao altera a data de fechamento)
    if (String(stage.id) !== String(current.stage_id)) {
      patch.stage_id = stage.id;
      patch.closed_at = closedAtFor(stage);
      if (!has(body, 'position')) {
        patch.position = await nextPosition('crm_deals', tenantId, { stage_id: stage.id });
      }
    }
  }

  if (Object.keys(patch).length) patch.updated_at = new Date().toISOString();

  // Nada mudou (ex.: mesmo stage_id): devolve o card como esta
  const query = Object.keys(patch).length
    ? supabase.from('crm_deals').update(patch).eq('id', current.id).eq('tenant_id', tenantId).select(DEAL_SELECT)
    : supabase.from('crm_deals').select(DEAL_SELECT).eq('id', current.id).eq('tenant_id', tenantId);

  const deal = await run(query.single());
  res.json({ deal });
}));

router.post('/crm/deals/:id/delete', handle(async (req, res) => {
  const tenantId = req.agent.tenant_id;
  const current = await findOwned('crm_deals', req.params.id, tenantId, 'id', 'card nao encontrado');
  await run(supabase.from('crm_deals').delete().eq('id', current.id).eq('tenant_id', tenantId));
  res.json({ ok: true });
}));

export default router;
