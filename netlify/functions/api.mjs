import { createClient } from '@supabase/supabase-js';
import QRCode from 'qrcode';
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);
let supabase;
const HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'content-type,authorization',
  'access-control-allow-methods': 'POST,OPTIONS'
};
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: HEADERS });
const text = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
const norm = (v) => text(v).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').toLocaleLowerCase('pt-BR');
const id = () => crypto.randomUUID();
const token32 = () => crypto.randomBytes(16).toString('hex');
const randomIndex = (n) => crypto.randomInt(0, n);

function db() {
  if (supabase) return supabase;
  const url = text(process.env.SUPABASE_URL);
  const key = text(process.env.SUPABASE_SERVICE_ROLE_KEY);
  if (!url || !key) throw new Error('Configure SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY nas variáveis da Netlify.');
  let parsed;
  try { parsed = new URL(url); } catch { throw new Error('SUPABASE_URL inválida. Use o Project URL completo do Supabase.'); }
  if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('SUPABASE_URL precisa começar com https:// ou http://.');
  supabase = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  return supabase;
}

function sessionSecret() {
  const value = text(process.env.ADMIN_SESSION_SECRET);
  if (value.length < 32) throw new Error('Configure ADMIN_SESSION_SECRET com pelo menos 32 caracteres na Netlify.');
  return value;
}
function safeEqual(a, b) {
  const aa = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function sign(value) { return crypto.createHmac('sha256', sessionSecret()).update(value).digest('base64url'); }
function makeSession(admin) {
  const payload = Buffer.from(JSON.stringify({ sub: admin.id, exp: Date.now() + 8 * 60 * 60 * 1000 })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}
async function requireAdmin(req) {
  const bearer = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const [payload, signature] = bearer.split('.');
  if (!payload || !signature || !safeEqual(signature, sign(payload))) throw new Error('Sessão inválida. Entre novamente.');
  let data;
  try { data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch { throw new Error('Sessão inválida. Entre novamente.'); }
  if (!data.sub || !data.exp || data.exp < Date.now()) throw new Error('Sessão expirada. Entre novamente.');
  const { data: admin, error } = await db().from('admins').select('id,display_name,role,active').eq('id', data.sub).maybeSingle();
  if (error || !admin || !admin.active) throw new Error('Administrador inativo ou não encontrado.');
  return admin;
}
function assertFull(admin) {
  if (!['OWNER', 'ADMIN'].includes(admin.role)) throw new Error('Seu perfil não tem permissão para esta operação.');
}
async function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = await scrypt(password, salt, 64);
  return `scrypt$${salt}$${Buffer.from(key).toString('hex')}`;
}
async function verifyPassword(password, stored) {
  const [kind, salt, hex] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !salt || !hex) return false;
  const key = await scrypt(password, salt, 64);
  return safeEqual(Buffer.from(key).toString('hex'), hex);
}
async function audit(actor, action, details = {}, eventId = null) {
  await db().from('audit_logs').insert({ actor: actor || 'system', action, details, event_id: eventId });
}
async function latestEvent() {
  const { data, error } = await db().from('events').select('*').order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  return data;
}
function saoPauloDateString() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}
async function calendarEventForDate(date = saoPauloDateString()) {
  const { data, error } = await db().from('karaoke_calendar')
    .select('id,event_date,title,presenter_name,start_time,has_karaoke')
    .eq('event_date', date).eq('has_karaoke', true).maybeSingle();
  if (error) throw error;
  return data || null;
}
async function nextCalendarEvent(afterToday = false) {
  const today = saoPauloDateString();
  let query = db().from('karaoke_calendar').select('id,event_date,title,presenter_name,start_time,has_karaoke')
    .eq('has_karaoke', true).order('event_date', { ascending: true }).limit(1);
  query = afterToday ? query.gt('event_date', today) : query.gte('event_date', today);
  const { data, error } = await query.maybeSingle();
  if (error) throw error;
  return data || null;
}
async function upcomingCalendarEvents(afterToday = false, limit = 8) {
  const today = saoPauloDateString();
  let query = db().from('karaoke_calendar')
    .select('id,event_date,title,presenter_name,start_time,has_karaoke')
    .eq('has_karaoke', true)
    .order('event_date', { ascending: true })
    .limit(limit);
  query = afterToday ? query.gt('event_date', today) : query.gte('event_date', today);
  const { data, error } = await query;
  if (error) throw error;
  return data || [];
}
async function eventForPublic() {
  const event = await latestEvent();
  return event && event.status !== 'FINISHED' ? event : null;
}
async function validateTableToken(token) {
  const value = text(token).toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(value)) throw new Error('QR Code inválido. Escaneie novamente o código da sua mesa.');
  const { data, error } = await db().from('dining_tables').select('id,number,active').eq('token', value).maybeSingle();
  if (error) throw error;
  if (!data || !data.active) throw new Error('Mesa inválida ou desativada.');
  return data;
}

// ---------------------------------------------------------------------------
// FILA — RODÍZIO INTELIGENTE POR MESA (patch 2.5.4)
//
// Regras:
// 1) As 3 primeiras músicas da fila (sem contar a que está tocando) ficam
//    TRAVADAS. O rodízio automático nunca coloca nada na frente delas.
//    Músicas novas enviadas pelos clientes entram no máximo na 4ª posição.
// 2) Somente o ADM altera essas posições (subindo/descendo uma música ou
//    iniciando outra manualmente). O ADM pode mover qualquer música para
//    qualquer posição, inclusive 1ª, 2ª e 3ª.
// 3) A partir da 4ª posição, o rodízio passa de mesa em mesa (1, 2, 3 … 17,
//    e volta para a 1), pulando mesas sem música. Cada mesa entrega uma
//    música por rodada.
// 4) Dentro da mesa: primeiro quem ainda NÃO cantou nenhuma vez (comanda sem
//    músicas). Entre quem já cantou, vale quem mandou a música primeiro —
//    não importa quantas vezes já cantou.
//
// As posições travadas e os ajustes manuais do ADM ficam gravados na tabela
// `settings` (chave queue_lock:<id do evento>). Não precisa alterar o banco.
// ---------------------------------------------------------------------------
const QUEUE_LOCK_SIZE = 3;
const NO_TABLE = '__SEM_MESA__';
const queueLockKey = eventId => `queue_lock:${eventId}`;
const tabKeyOf = p => String(p?.tab_number || '').trim().toUpperCase();
const tableKeyOf = p => (p?.table_number === null || p?.table_number === undefined || p?.table_number === '')
  ? NO_TABLE
  : String(p.table_number);
const byArrival = (a, b) =>
  new Date(a.created_at || 0) - new Date(b.created_at || 0) ||
  String(a.id).localeCompare(String(b.id));
const compareTableKeys = (a, b) => {
  if (a === NO_TABLE) return 1;
  if (b === NO_TABLE) return -1;
  const an = Number(a), bn = Number(b);
  if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn;
  return a.localeCompare(b, 'pt-BR', { numeric: true });
};

function parseQueueLock(raw) {
  let value = raw;
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { value = null; } }
  const ids = Array.isArray(value?.ids) ? [...new Set(value.ids.map(text).filter(Boolean))] : [];
  const pins = {};
  if (value?.pins && typeof value.pins === 'object') {
    for (const [pid, pin] of Object.entries(value.pins)) {
      const position = Number(pin?.position);
      const started = Number(pin?.started);
      if (text(pid) && Number.isInteger(position) && position >= 1) {
        pins[text(pid)] = { position, started: Number.isFinite(started) ? started : 0 };
      }
    }
  }
  return { ids, pins };
}
async function readQueueLock(eventId) {
  const { data, error } = await db().from('settings').select('value').eq('key', queueLockKey(eventId)).maybeSingle();
  if (error) throw error;
  return parseQueueLock(data?.value);
}
async function writeQueueLock(eventId, lockState) {
  const value = { ids: lockState.ids, pins: lockState.pins || {}, updated_at: new Date().toISOString() };
  const { error } = await db().from('settings').upsert({ key: queueLockKey(eventId), value }, { onConflict: 'key' });
  if (error) throw error;
}
const sameIds = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

// Monta a ordem do rodízio para as músicas livres (não travadas e sem ajuste
// manual). `counts` = quantas músicas cada comanda já tem cantadas/à frente.
function rotationOrder(items, startAfterTable, baseCounts) {
  const counts = new Map(baseCounts);
  const byTable = new Map();
  for (const p of items) {
    const key = tableKeyOf(p);
    if (!byTable.has(key)) byTable.set(key, []);
    byTable.get(key).push(p);
  }
  const numbered = [...byTable.keys()].filter(k => k !== NO_TABLE).sort(compareTableKeys);
  const start = Number(startAfterTable);
  const hasStart = startAfterTable !== null && startAfterTable !== undefined && startAfterTable !== '' && Number.isFinite(start);
  const tables = hasStart
    ? [...numbered.filter(k => Number(k) > start), ...numbered.filter(k => Number(k) <= start)]
    : numbered;
  if (byTable.has(NO_TABLE)) tables.push(NO_TABLE);

  const isFirstTimer = p => {
    const key = tabKeyOf(p);
    return Boolean(key) && Number(counts.get(key) || 0) === 0;
  };
  // Prioridade dentro da mesa: 1º quem ainda não cantou; depois quem mandou primeiro.
  const comesBefore = (a, b) => {
    const af = isFirstTimer(a), bf = isFirstTimer(b);
    if (af !== bf) return af;
    return byArrival(a, b) < 0;
  };

  const out = [];
  let addedInRound = true;
  while (addedInRound) {
    addedInRound = false;
    for (const tableKey of tables) {
      const list = byTable.get(tableKey);
      if (!list || !list.length) continue;
      let best = 0;
      for (let i = 1; i < list.length; i++) if (comesBefore(list[i], list[best])) best = i;
      const [item] = list.splice(best, 1);
      const key = tabKeyOf(item);
      if (key) counts.set(key, Number(counts.get(key) || 0) + 1);
      out.push(item);
      addedInRound = true;
    }
  }
  return out;
}

async function queueForEvent(event) {
  if (!event) return { current: null, last: null, queue: [], sung: [], manualMode: false, startedCount: 0, lockedCount: 0 };
  const client = db();
  const [{ data: rows, error: re }, { data: participants, error: pe }, { data: state, error: qe }, { data: lockRow, error: le }] = await Promise.all([
    client.from('presentations').select('id,event_id,table_id,table_number,tab_number,p1,p2,p3,song,status,created_at,started_at,sung_at,manual_rank,manual_position,round_number,hide_on_screen').eq('event_id', event.id).in('status', ['PENDING', 'PLAYING', 'SUNG']).order('created_at'),
    client.from('participants').select('presentation_id,table_id,normalized_name,name').eq('event_id', event.id),
    client.from('queue_state').select('manual_mode,last_sung_table_number').eq('event_id', event.id).maybeSingle(),
    client.from('settings').select('value').eq('key', queueLockKey(event.id)).maybeSingle()
  ]);
  if (re) throw re; if (pe) throw pe; if (qe) throw qe; if (le) throw le;
  const participantMap = new Map();
  for (const p of participants || []) {
    if (!participantMap.has(p.presentation_id)) participantMap.set(p.presentation_id, []);
    participantMap.get(p.presentation_id).push(p);
  }

  // O histórico pertence à COMANDA (pessoa). A MESA define o rodízio.
  const sungRows = (rows || []).filter(x => x.status === 'SUNG');
  const songsByTab = new Map();
  for (const p of sungRows) {
    const key = tabKeyOf(p);
    if (key) songsByTab.set(key, (songsByTab.get(key) || 0) + 1);
  }
  const current = (rows || []).find(x => x.status === 'PLAYING') || null;
  const pending = (rows || []).filter(x => x.status === 'PENDING').sort(byArrival);
  const pendingById = new Map(pending.map(p => [p.id, p]));
  const startedCount = sungRows.length + (current ? 1 : 0);

  // A música que está tocando conta para a comanda: quem está cantando agora
  // já não é mais "primeira vez" na próxima rodada.
  const baseCounts = new Map(songsByTab);
  const currentTab = tabKeyOf(current);
  if (currentTab) baseCounts.set(currentTab, Number(baseCounts.get(currentTab) || 0) + 1);

  const stored = parseQueueLock(lockRow?.value);
  let lock = stored.ids.filter(pid => pendingById.has(pid));
  const pins = {};
  for (const [pid, pin] of Object.entries(stored.pins)) if (pendingById.has(pid) && !lock.includes(pid)) pins[pid] = pin;

  // Posição manual efetiva: o ajuste do ADM anda junto com a fila. Se ele
  // colocou na 6ª posição e já tocaram 2 músicas, agora ela está na 4ª.
  const manualPositionOf = p => {
    const pin = pins[p.id];
    if (pin) return Math.max(1, pin.position - Math.max(0, startedCount - pin.started));
    const legacy = p.manual_position ?? (p.manual_rank !== null && p.manual_rank !== undefined ? Number(p.manual_rank) / 1000 : null);
    const n = Number(legacy);
    return legacy !== null && legacy !== undefined && Number.isFinite(n) ? Math.max(1, Math.round(n)) : null;
  };
  const isManual = p => manualPositionOf(p) !== null;

  const buildRest = lockList => {
    const lockSet = new Set(lockList);
    const counts = new Map(baseCounts);
    for (const pid of lockList) {
      const key = tabKeyOf(pendingById.get(pid));
      if (key) counts.set(key, Number(counts.get(key) || 0) + 1);
    }
    const free = pending.filter(p => !lockSet.has(p.id));
    const manual = free.filter(isManual).sort((a, b) => manualPositionOf(a) - manualPositionOf(b) || byArrival(a, b));
    const auto = free.filter(p => !isManual(p));
    // O rodízio continua na mesa seguinte à última música já posicionada.
    const lastPlaced = lockList.length ? pendingById.get(lockList[lockList.length - 1]) : current;
    const startAfter = lastPlaced ? tableKeyOf(lastPlaced) : state?.last_sung_table_number;
    const merged = rotationOrder(auto, startAfter === NO_TABLE ? null : startAfter, counts);
    for (const p of manual) {
      const relIndex = Math.max(0, Math.min(merged.length, manualPositionOf(p) - 1 - lockList.length));
      merged.splice(relIndex, 0, p);
    }
    return { merged, manualIds: new Set(manual.map(p => p.id)) };
  };

  // Completa as 3 posições travadas com a próxima música do rodízio.
  // Uma vez travada, a música não sai mais do lugar (só pelo ADM).
  while (lock.length < QUEUE_LOCK_SIZE) {
    const { merged } = buildRest(lock);
    if (!merged.length) break;
    lock.push(merged[0].id);
    delete pins[merged[0].id];
  }
  const { merged: rest, manualIds } = buildRest(lock);

  if (!sameIds(lock, stored.ids) || Object.keys(pins).length !== Object.keys(stored.pins).length) {
    try {
      // Grava somente se ninguém (ex.: o ADM) alterou a trava neste meio-tempo.
      const fresh = await readQueueLock(event.id);
      if (sameIds(fresh.ids, stored.ids) && JSON.stringify(fresh.pins) === JSON.stringify(stored.pins)) {
        await writeQueueLock(event.id, { ids: lock, pins });
      }
    } catch (error) {
      console.error('Falha ao gravar a trava da fila:', error?.message || error);
    }
  }

  const lockSet = new Set(lock);
  const nowMs = Date.now();
  const flagCounts = new Map(baseCounts);
  const ordered = [...lock.map(pid => pendingById.get(pid)), ...rest].map((p, index) => {
    const key = tabKeyOf(p);
    const ahead = key ? Number(flagCounts.get(key) || 0) : 0;
    if (key) flagCounts.set(key, ahead + 1);
    const createdMs = new Date(p.created_at || nowMs).getTime();
    const locked = lockSet.has(p.id);
    const manual = !locked && manualIds.has(p.id);
    return {
      ...p,
      manual_position: manual ? manualPositionOf(p) : p.manual_position,
      position: index + 1,
      locked,
      round: locked ? 'Próximas 3 (travada)' : manual ? 'Manual' : 'Rodízio por mesa',
      history_count: key ? Number(songsByTab.get(key) || 0) : 0,
      wait_minutes: Number.isFinite(createdMs) ? Math.max(0, Math.floor((nowMs - createdMs) / 60000)) : 0,
      wait_priority: false,
      first_song_priority: Boolean(key) && ahead === 0 && !locked && !manual,
      participants: (participantMap.get(p.id) || []).map(m => m.name)
    };
  });
  const last = sungRows.slice().sort((a, b) => new Date(b.sung_at || b.created_at) - new Date(a.sung_at || a.created_at))[0] || null;
  const clean = p => p ? ({ id: p.id, table_number: p.table_number, tab_number: p.tab_number, p1: p.p1, p2: p.p2, p3: p.p3, song: p.song, status: p.status, created_at: p.created_at, started_at: p.started_at, sung_at: p.sung_at, hide_on_screen: Boolean(p.hide_on_screen), wait_minutes: Number(p.wait_minutes || 0), wait_priority: Boolean(p.wait_priority), history_count: Number(p.history_count || 0), first_song_priority: Boolean(p.first_song_priority) }) : null;
  const sung = sungRows
    .slice()
    .sort((a, b) => new Date(b.sung_at || b.created_at) - new Date(a.sung_at || a.created_at))
    .map(clean);
  return { current: clean(current), last: clean(last), queue: ordered, sung, manualMode: Boolean(state?.manual_mode), manualCount: manualIds.size, lockedCount: lock.length, startedCount, automaticActive: true };
}

// O ADM pode mover qualquer música para qualquer posição (inclusive 1ª–3ª).
async function adminMoveInQueue(event, presentationId, requestedPosition, admin) {
  const q = await queueForEvent(event);
  const ids = q.queue.map(x => x.id);
  if (!ids.includes(presentationId)) throw new Error('Apresentação não encontrada na fila.');
  const position = Math.max(1, Math.min(ids.length, Math.round(Number(requestedPosition))));
  const stateNow = await readQueueLock(event.id);
  const lock = q.queue.filter(x => x.locked).map(x => x.id);
  const pins = {};
  for (const [pid, pin] of Object.entries(stateNow.pins)) if (ids.includes(pid)) pins[pid] = pin;
  delete pins[presentationId];
  const wasLocked = lock.includes(presentationId);
  const newOrder = ids.filter(x => x !== presentationId);
  newOrder.splice(position - 1, 0, presentationId);

  let newLock;
  if (position <= Math.max(QUEUE_LOCK_SIZE, lock.length)) {
    // Entrou nas posições travadas: trava exatamente a ordem que o ADM montou.
    // Quem foi empurrado continua travado (não perde o lugar para o rodízio).
    const size = Math.min(newOrder.length, Math.max(QUEUE_LOCK_SIZE, wasLocked ? lock.length : lock.length + 1));
    newLock = newOrder.slice(0, size);
    for (const pid of newLock) delete pins[pid];
  } else {
    newLock = lock.filter(pid => pid !== presentationId);
    pins[presentationId] = { position, started: q.startedCount };
  }
  await writeQueueLock(event.id, { ids: newLock, pins });
  await audit(admin.display_name, 'QUEUE_MANUAL_MOVE', { presentation_id: presentationId, position, locked: newLock.includes(presentationId) }, event.id);
  return { position };
}

// Remove o ajuste manual e devolve a música ao rodízio automático.
async function adminUnpinInQueue(event, presentationId) {
  const stateNow = await readQueueLock(event.id);
  const pins = { ...stateNow.pins };
  delete pins[presentationId];
  await writeQueueLock(event.id, { ids: stateNow.ids.filter(pid => pid !== presentationId), pins });
}

// Shared response helpers used by the administrator dashboard and queue actions.
async function adminQueue(event) {
  const queue = await queueForEvent(event);
  return { event, ...queue };
}

async function dashboard() {
  const event = await latestEvent();
  const client = db();
  const [tablesResult, presentationsResult, releasedResult] = await Promise.all([
    client.from('dining_tables').select('id', { count: 'exact', head: true }),
    event
      ? client.from('presentations').select('status').eq('event_id', event.id)
      : Promise.resolve({ data: [], error: null }),
    event
      ? client.from('tab_releases').select('tab_number', { count: 'exact', head: true }).eq('event_id', event.id).eq('enabled', true)
      : Promise.resolve({ count: 0, error: null })
  ]);
  if (tablesResult.error) throw tablesResult.error;
  if (presentationsResult.error) throw presentationsResult.error;
  if (releasedResult.error) throw releasedResult.error;
  const rows = presentationsResult.data || [];
  const reserved = rows.filter(row => ['PENDING', 'PLAYING'].includes(row.status)).length;
  const sung = rows.filter(row => row.status === 'SUNG').length;
  const cancelled = rows.filter(row => row.status === 'CANCELLED').length;
  const capacity = Number(event?.capacity || 0);
  return {
    event,
    tables: Number(tablesResult.count || 0),
    releasedTabs: Number(releasedResult.count || 0),
    counts: {
      reserved,
      sung,
      cancelled,
      waiting: rows.filter(row => row.status === 'PENDING').length,
      available: Math.max(0, capacity - reserved - sung),
      capacity
    }
  };
}

function publicPresentation(p) {
  if (!p) return null;
  return { id: p.id, table_number: p.table_number, p1: p.p1, p2: p.p2, p3: p.p3, song: p.song, status: p.status, created_at: p.created_at, started_at: p.started_at, sung_at: p.sung_at };
}
async function publicStatus(token) {
  const table = await validateTableToken(token);
  const latest = await latestEvent();
  if (!latest || ['CLOSED', 'FINISHED'].includes(latest.status)) {
    // Depois de encerrar a noite, não repetir a data de hoje como se fosse a próxima.
    const upcomingEvents = await upcomingCalendarEvents(Boolean(latest && latest.status === 'FINISHED'), 8);
    return { ok: true, table: table.number, event: null, status: latest?.status || 'NO_EVENT', open: false,
      showUpcomingEvents: true, upcomingEvents, available: 0, capacity: 0, last: null, current: null, next: null };
  }
  const event = latest;
  const q = await queueForEvent(event);
  const { count, error } = await db().from('presentations').select('id', { count: 'exact', head: true }).eq('event_id', event.id).in('status', ['PENDING', 'PLAYING', 'SUNG']);
  if (error) throw error;
  return { ok: true, table: table.number, event: event.name, status: event.status, open: event.status === 'OPEN',
    showUpcomingEvents: false, upcomingEvents: [], capacity: event.capacity,
    available: Math.max(0, event.capacity - (count || 0)), last: publicPresentation(q.sung.find(x => !x.hide_on_screen) || (q.last?.hide_on_screen ? null : q.last)), current: publicPresentation(q.current), next: publicPresentation(q.queue.find(x => !x.hide_on_screen)) };
}
async function lookupTab(token, tabValue) {
  const table = await validateTableToken(token);
  const tab = text(tabValue).toUpperCase();
  if (!/^[A-Z0-9]{1,10}$/.test(tab)) throw new Error('Informe uma comanda válida (até 10 caracteres).');
  const event = await eventForPublic();
  if (!event || event.status !== 'OPEN') throw new Error('As inscrições estão fechadas.');
  const { data: release, error: re } = await db().from('tab_releases').select('enabled').eq('event_id', event.id).eq('tab_number', tab).maybeSingle();
  if (re) throw re;
  if (!release?.enabled) throw new Error('Sua comanda não está liberada. Consulte os responsáveis.');
  const { data: existing, error } = await db().from('event_tabs').select('participant_name').eq('event_id', event.id).eq('tab_number', tab).maybeSingle();
  if (error) throw error;
  const { data: pending, error: pe } = await db().from('presentations').select('id,status').eq('event_id', event.id).eq('tab_number', tab).in('status', ['PENDING', 'PLAYING']).limit(1).maybeSingle();
  if (pe) throw pe;
  return { ok: true, table: table.number, registered: Boolean(existing), name: existing?.participant_name || '', pending: Boolean(pending), can_submit: !pending };
}
async function identifyTab(body) {
  const tab = text(body.tab).toUpperCase();
  const existing = await lookupTab(body.token, tab);
  // A comanda já cadastrada sempre usa o nome salvo no servidor; o cliente
  // não consegue sobrescrevê-lo nem mesmo alterando a requisição manualmente.
  const canonicalName = existing.registered ? existing.name : text(body.name);
  const { data, error } = await db().rpc('bj_identify_tab', { p_token: text(body.token).toLowerCase(), p_tab: tab, p_name: canonicalName });
  if (error) throw error;
  return { ...data, name: existing.registered ? existing.name : data.name };
}
async function registerPresentation(body) {
  const tab = text(body.tab).toUpperCase();
  const identity = await lookupTab(body.token, tab);
  if (!identity.registered) throw new Error('Identifique esta comanda antes de enviar uma música.');
  if (identity.pending) throw new Error('Esta comanda já possui uma apresentação aguardando ou tocando.');
  const { data, error } = await db().rpc('bj_register_presentation', {
    p_token: text(body.token).toLowerCase(), p_tab: tab, p_p1: identity.name,
    p_p2: text(body.p2), p_p3: text(body.p3), p_song: text(body.song), p_request_id: text(body.requestId)
  });
  if (error) throw error;
  return data;
}

async function getSpecialWelcomeState() {
  const { data, error } = await db().from('settings').select('value').eq('key', 'screen_special_welcome_state').maybeSingle();
  if (error) throw error;
  let value = data?.value;
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { value = null; } }
  const type = value?.type === 'SIX_YEARS' ? 'SIX_YEARS' : 'BEST_OF_YEAR';
  return { active: value?.active === true, type, sequence: Number(value?.sequence || 0), updated_at: value?.updated_at || null };
}
async function saveSpecialWelcomeState(next) {
  const payload = { active: next.active === true, type: next.type === 'SIX_YEARS' ? 'SIX_YEARS' : 'BEST_OF_YEAR', sequence: Number(next.sequence || Date.now()), updated_at: new Date().toISOString() };
  const { error } = await db().from('settings').upsert({ key: 'screen_special_welcome_state', value: payload }, { onConflict: 'key' });
  if (error) throw error;
  return payload;
}

async function getScreenAwardsState() {
  const { data, error } = await db().from('settings').select('value').eq('key', 'screen_awards_state').maybeSingle();
  if (error) throw error;
  const raw = data?.value;
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { value = null; }
  }
  if (!value || typeof value !== 'object') {
    return { active: false, phase: 'CATEGORY', category: '', winner: '', index: 0, item_id: '', sequence: 0, updated_at: null };
  }
  return {
    active: value.active === true,
    phase: String(value.phase || 'CATEGORY').toUpperCase() === 'WINNER' ? 'WINNER' : 'CATEGORY',
    category: text(value.category).slice(0, 120),
    winner: text(value.winner).slice(0, 120),
    index: Math.max(0, Number(value.index || 0)),
    item_id: text(value.item_id).slice(0, 80),
    sequence: Number(value.sequence || 0),
    updated_at: value.updated_at || null
  };
}
async function saveScreenAwardsState(nextState) {
  const payload = {
    active: nextState.active === true,
    phase: String(nextState.phase || 'CATEGORY').toUpperCase() === 'WINNER' ? 'WINNER' : 'CATEGORY',
    category: text(nextState.category).slice(0, 120),
    winner: text(nextState.winner).slice(0, 120),
    index: Math.max(0, Number(nextState.index || 0)),
    item_id: text(nextState.item_id).slice(0, 80),
    sequence: Number(nextState.sequence || Date.now()),
    updated_at: nextState.updated_at || new Date().toISOString()
  };
  const { error } = await db().from('settings').upsert({ key: 'screen_awards_state', value: payload }, { onConflict: 'key' });
  if (error) throw error;
  return payload;
}

async function getScreenAwardsList() {
  const { data, error } = await db().from('settings').select('value').eq('key', 'screen_awards_list').maybeSingle();
  if (error) throw error;
  let items = data?.value;
  if (typeof items === 'string') {
    try { items = JSON.parse(items); } catch { items = []; }
  }
  if (!Array.isArray(items)) return [];
  return items.slice(0, 50).map((item, index) => ({
    id: text(item?.id).slice(0, 80) || `award-${index + 1}`,
    category: text(item?.category).slice(0, 120),
    winner: text(item?.winner).slice(0, 120)
  })).filter(item => item.category && item.winner);
}
async function saveScreenAwardsList(items) {
  if (!Array.isArray(items)) throw new Error('A lista de premiações está inválida.');
  if (items.length > 50) throw new Error('Você pode cadastrar até 50 categorias por premiação.');
  const seen = new Set();
  const clean = items.map((item, index) => {
    const id = text(item?.id).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) || `award-${Date.now()}-${index}`;
    const category = text(item?.category).slice(0, 120);
    const winner = text(item?.winner).slice(0, 120);
    if (!category || !winner) throw new Error(`Preencha a categoria e o vencedor do item ${index + 1}.`);
    if (seen.has(id)) throw new Error('Há itens com identificadores repetidos na lista.');
    seen.add(id);
    return { id, category, winner };
  });
  const { error } = await db().from('settings').upsert({ key: 'screen_awards_list', value: clean }, { onConflict: 'key' });
  if (error) throw error;
  return clean;
}

// ---------------------------------------------------------------------------
// FELIZ ANIVERSÁRIO NO TELÃO (patch 2.5.5)
// O ADM cadastra 1 ou mais aniversariantes e dá play. A tela fica no telão
// até o ADM parar ou iniciar a próxima música.
// ---------------------------------------------------------------------------
const BIRTHDAY_MAX_NAMES = 8;
function cleanBirthdayNames(list) {
  const source = Array.isArray(list) ? list : String(list || '').split(/\n|,/);
  const seen = new Set();
  const names = [];
  for (const raw of source) {
    const name = text(raw).replace(/\s+/g, ' ').slice(0, 60);
    const key = norm(name);
    if (!name || seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return names.slice(0, BIRTHDAY_MAX_NAMES);
}
async function getBirthdayState() {
  const { data, error } = await db().from('settings').select('value').eq('key', 'screen_birthday_state').maybeSingle();
  if (error) throw error;
  let value = data?.value;
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { value = null; } }
  const names = cleanBirthdayNames(value?.names);
  return { active: value?.active === true && names.length > 0, names, sequence: Number(value?.sequence || 0), updated_at: value?.updated_at || null };
}
async function saveBirthdayState(next) {
  const payload = { active: next.active === true, names: cleanBirthdayNames(next.names), sequence: Number(next.sequence || Date.now()), updated_at: new Date().toISOString() };
  const { error } = await db().from('settings').upsert({ key: 'screen_birthday_state', value: payload }, { onConflict: 'key' });
  if (error) throw error;
  return payload;
}
// Ao voltar para a música, a tela de aniversário sai automaticamente.
async function stopBirthdayIfActive(actor) {
  try {
    const current = await getBirthdayState();
    if (!current.active) return;
    await saveBirthdayState({ ...current, active: false, sequence: Date.now() });
    await audit(actor, 'SCREEN_BIRTHDAY_HIDDEN', { names: current.names, reason: 'MUSIC_STARTED' });
  } catch (error) {
    console.error('Falha ao encerrar a tela de aniversário:', error?.message || error);
  }
}

// ---------------------------------------------------------------------------
// LETREIRO "MÚSICAS NA FILA" (patch 2.5.7)
// Faixa no topo do telão, automática a cada X minutos ou pelo botão do ADM.
// Os nomes saem embaralhados e sem posição, para não revelar a ordem da fila.
// ---------------------------------------------------------------------------
const QUEUE_TICKER_INTERVALS = [0, 5, 6, 7, 10, 15, 20, 30];
const QUEUE_TICKER_DEFAULT = 7;
async function getQueueTickerState() {
  const { data, error } = await db().from('settings').select('value').eq('key', 'screen_queue_ticker').maybeSingle();
  if (error) throw error;
  let value = data?.value;
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { value = null; } }
  const interval = value?.interval_minutes;
  return { interval_minutes: QUEUE_TICKER_INTERVALS.includes(interval) ? interval : QUEUE_TICKER_DEFAULT, sequence: Number(value?.sequence || 0) };
}
async function saveQueueTickerState(next) {
  const payload = { interval_minutes: next.interval_minutes, sequence: next.sequence, updated_at: new Date().toISOString() };
  const { error } = await db().from('settings').upsert({ key: 'screen_queue_ticker', value: payload }, { onConflict: 'key' });
  if (error) throw error;
  return { interval_minutes: payload.interval_minutes, sequence: payload.sequence };
}
// Músicas ocultas do telão continuam ocultas aqui também.
function queueTickerItems(queue) {
  const items = queue.filter(p => !p.hide_on_screen).map(p => ({ name: [p.p1, p.p2, p.p3].filter(Boolean).join(' • '), song: p.song }));
  for (let i = items.length - 1; i > 0; i--) {
    const j = randomIndex(i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}
function queueTickerPayload(state, queue) {
  const ms = state.interval_minutes * 60000;
  return { ...state, slot: ms ? Math.floor(Date.now() / ms) : 0, items: queueTickerItems(queue) };
}

// ---------------------------------------------------------------------------
// VOLTAR DO SORTEIO PARA A FILA (patch 2.5.8)
// Tira o sorteio do telão sem apagar os vencedores do histórico.
// ---------------------------------------------------------------------------
async function hiddenRaffleId() {
  const { data, error } = await db().from('settings').select('value').eq('key', 'screen_raffle_hidden').maybeSingle();
  if (error) throw error;
  return typeof data?.value === 'string' ? data.value : '';
}
async function hideRaffleFromScreen(event, actor, reason) {
  if (!event) return false;
  const { data: raffle, error } = await db().from('raffles').select('id,status,results_ready').eq('event_id', event.id).order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (error) throw error;
  if (!raffle || (await hiddenRaffleId()) === raffle.id) return false;
  const { error: hideError } = await db().from('settings').upsert({ key: 'screen_raffle_hidden', value: raffle.id }, { onConflict: 'key' });
  if (hideError) throw hideError;
  if (raffle.status === 'RUNNING') {
    // Com vencedores gravados, o sorteio vale. Sem eles, travou no meio e é cancelado.
    const patch = raffle.results_ready ? { status: 'FINISHED', finished_at: new Date().toISOString() } : { status: 'CANCELLED' };
    const { error: statusError } = await db().from('raffles').update(patch).eq('id', raffle.id).eq('status', 'RUNNING');
    if (statusError) throw statusError;
  }
  await audit(actor, 'SCREEN_RAFFLE_HIDDEN', { raffle_id: raffle.id, reason }, event.id);
  return true;
}
// Ao iniciar uma música, o sorteio sai sozinho. Uma falha aqui não impede a música.
async function hideRaffleOnMusic(event, actor) {
  try {
    await hideRaffleFromScreen(event, actor, 'MUSIC_STARTED');
  } catch (error) {
    console.error('Falha ao tirar o sorteio do telão:', error?.message || error);
  }
}

async function screenStatus() {
  const [thanksSetting, thanksEvents, latest, awardsState, specialWelcomeState, birthdayState, queueTickerState] = await Promise.all([
    db().from('settings').select('value').eq('key', 'screen_thanks_active').maybeSingle(),
    upcomingCalendarEvents(true, 3),
    latestEvent(),
    getScreenAwardsState(),
    getSpecialWelcomeState(),
    getBirthdayState(),
    // O letreiro é um extra: se a leitura falhar, o telão continua normalmente.
    getQueueTickerState().catch(() => null)
  ]);
  if (thanksSetting.error) throw thanksSetting.error;
  const thanksActive = thanksSetting.data?.value === true;
  // FINISHED significa que a noite foi encerrada. CLOSED apenas fecha inscrições;
  // nesse caso o telão continua mostrando a noite em andamento.
  const event = latest && latest.status !== 'FINISHED' ? latest : null;
  if (!event) {
    const upcomingEvents = await upcomingCalendarEvents(Boolean(latest && latest.status === 'FINISHED'), 3);
    return { ok: true, event: null, eventId: null, capacity: 0, available: 0, queueCount: 0, current: null, last: null, next: null, queue: [], raffle: null, awards: { ...awardsState, active: false }, specialWelcome: { ...specialWelcomeState, active: false }, birthday: birthdayState, welcome: false, thanksActive, thanksEvents, showUpcoming: true, upcomingEvents };
  }
  const [q, calendarEvent, startedResult] = await Promise.all([
    queueForEvent(event),
    calendarEventForDate(),
    db().from('presentations').select('id', { count: 'exact', head: true }).eq('event_id', event.id).or('started_at.not.is.null,status.eq.SUNG')
  ]);
  if (startedResult.error) throw startedResult.error;
  const { count: usedCount, error: countError } = await db()
    .from('presentations')
    .select('id', { count: 'exact', head: true })
    .eq('event_id', event.id)
    .in('status', ['PENDING', 'PLAYING', 'SUNG']);
  if (countError) throw countError;
  const capacity = Number(event.capacity || 0);
  const available = Math.max(0, capacity - (usedCount || 0));
  const { data: raffle, error: re } = await db().from('raffles').select('id,status,requested_winners,created_at,reveal_at,results_ready').eq('event_id', event.id).order('created_at', { ascending: false }).limit(1).maybeSingle();
  if (re) throw re;
  let rafflePayload = null;
  // Cada vencedor leva 8 s para ser revelado; o prazo cobre todos eles e sobra tempo para ler.
  const raffleWindow = Math.max(120000, Number(raffle?.requested_winners || 1) * 8000 + 40000);
  const raffleVisible = raffle && raffle.status !== 'CANCELLED' && (raffle.status === 'RUNNING' || Date.now() - new Date(raffle.created_at).getTime() < raffleWindow);
  if (raffleVisible && (await hiddenRaffleId()) !== raffle.id) {
    if (raffle.status === 'RUNNING' && raffle.results_ready && raffle.reveal_at && new Date(raffle.reveal_at).getTime() <= Date.now()) {
      await db().from('raffles').update({ status: 'FINISHED', finished_at: new Date().toISOString() }).eq('id', raffle.id);
      raffle.status = 'FINISHED';
    }
    const { data: sung, error: se } = await db().from('presentations').select('id,song,table_number').eq('event_id', event.id).eq('status', 'SUNG');
    if (se) throw se;
    const sungIds = (sung || []).map(x => x.id);
    const { data: people, error: pe } = sungIds.length ? await db().from('participants').select('presentation_id,name,normalized_name').in('presentation_id', sungIds) : { data: [], error: null };
    if (pe) throw pe;
    const byId = new Map((sung || []).map(x => [x.id, x]));
    const spinCandidates = (people || []).map(p => ({ name: p.name, song: byId.get(p.presentation_id)?.song, table_number: byId.get(p.presentation_id)?.table_number })).filter(x => x.name);
    let winners = [];
    if (raffle.status === 'FINISHED' && raffle.results_ready) {
      const { data: winnerRows, error: we } = await db().from('raffle_winners').select('participant_name,song,table_number,position').eq('raffle_id', raffle.id).order('position');
      if (we) throw we;
      winners = winnerRows || [];
    }
    rafflePayload = { id: raffle.id, status: raffle.status, requested_winners: raffle.requested_winners, reveal_at: raffle.reveal_at, revealed: raffle.status === 'FINISHED' && raffle.results_ready, spinCandidates, winners };
  }
  const scheduledTitle = calendarEvent?.title || event.name;
  const welcome = event.status !== 'CLOSED' && !q.current && Number(startedResult.count || 0) === 0;
  return {
    ok: true,
    showUpcoming: false,
    upcomingEvents: [],
    event: { id: event.id, name: scheduledTitle, status: event.status },
    eventId: event.id,
    welcome,
    welcomeTitle: scheduledTitle,
    presenterName: calendarEvent?.presenter_name || '',
    eventDate: calendarEvent?.event_date || saoPauloDateString(),
    capacity, available, queueCount: q.queue.length,
    current: publicPresentation(q.current),
    last: publicPresentation(q.sung.find(x => !x.hide_on_screen) || (q.last?.hide_on_screen ? null : q.last)),
    next: publicPresentation(q.queue.find(x => !x.hide_on_screen)),
    raffle: rafflePayload,
    queueTicker: queueTickerState ? queueTickerPayload(queueTickerState, q.queue) : null,
    awards: { ...awardsState, active: false },
    specialWelcome: { ...specialWelcomeState, active: false },
    birthday: birthdayState,
    thanksActive,
    thanksEvents
  };
}
// ---------------------------------------------------------------------------
// TELA DO APRESENTADOR (/apresentador) — patch 2.5.5
// Mostra a música tocando e as próximas da fila, na mesma ordem do ADM.
// ---------------------------------------------------------------------------
async function presenterQueue() {
  const latest = await latestEvent();
  const event = latest && latest.status !== 'FINISHED' ? latest : null;
  if (!event) return { ok: true, event: null, status: latest?.status || 'NO_EVENT', current: null, queue: [], total: 0, updated_at: new Date().toISOString() };
  const [q, calendarEvent] = await Promise.all([queueForEvent(event), calendarEventForDate()]);
  const item = p => ({
    position: p.position ?? null,
    song: p.song,
    people: [p.p1, p.p2, p.p3].filter(Boolean),
    table_number: p.table_number,
    locked: Boolean(p.locked),
    hidden_on_screen: Boolean(p.hide_on_screen),
    first_song: Boolean(p.first_song_priority)
  });
  return {
    ok: true,
    event: calendarEvent?.title || event.name,
    presenter: calendarEvent?.presenter_name || '',
    status: event.status,
    current: q.current ? item(q.current) : null,
    queue: q.queue.slice(0, 10).map(item),
    total: q.queue.length,
    updated_at: new Date().toISOString()
  };
}

async function listTabs(event) {
  if (!event) return [];
  const [{ data: releases, error: re }, { data: tabs, error: te }, { data: presentations, error: pe }] = await Promise.all([
    db().from('tab_releases').select('tab_number,enabled').eq('event_id', event.id).order('tab_number'),
    db().from('event_tabs').select('tab_number,participant_name,created_at').eq('event_id', event.id).order('tab_number'),
    db().from('presentations').select('tab_number,status').eq('event_id', event.id).in('status', ['PENDING', 'PLAYING', 'SUNG'])
  ]);
  if (re) throw re; if (te) throw te; if (pe) throw pe;
  const tabMap = new Map((tabs || []).map(x => [x.tab_number, x]));
  const pending = new Set((presentations || []).filter(x => ['PENDING', 'PLAYING'].includes(x.status)).map(x => x.tab_number));
  const sung = new Set((presentations || []).filter(x => x.status === 'SUNG').map(x => x.tab_number));
  return (releases || []).map(x => ({ ...x, participant_name: tabMap.get(x.tab_number)?.participant_name || '', registered: tabMap.has(x.tab_number), pending: pending.has(x.tab_number), sung: sung.has(x.tab_number) }));
}

async function raffleDraw(event, count, actor) {
  if (!event) throw new Error('Não existe evento ativo.');
  const n = Number(count);
  if (!Number.isInteger(n) || n < 1 || n > 100) throw new Error('Informe uma quantidade entre 1 e 100.');
  const nowIso = new Date().toISOString();
  await db().from('raffles').update({ status: 'FINISHED', finished_at: nowIso }).eq('event_id', event.id).eq('status', 'RUNNING').eq('results_ready', true).lte('reveal_at', nowIso);
  const { data: triggerSetting, error: triggerError } = await db().from('settings').select('value').eq('key', 'raffle_trigger_count').maybeSingle();
  if (triggerError) throw triggerError;
  const triggerCount = Number(triggerSetting?.value || 0);
  const { count: sungCount, error: sungCountError } = await db().from('presentations').select('id', { count: 'exact', head: true }).eq('event_id', event.id).eq('status', 'SUNG');
  if (sungCountError) throw sungCountError;
  if (triggerCount > 0 && (sungCount || 0) < triggerCount) throw new Error(`O sorteio estará disponível após ${triggerCount} músicas cantadas. Até agora: ${sungCount || 0}.`);
  const { data: activeRaffle, error: ar } = await db().from('raffles').select('id').eq('event_id', event.id).eq('status', 'RUNNING').limit(1).maybeSingle();
  if (ar) throw ar;
  if (activeRaffle) throw new Error('Já existe um sorteio em andamento. Aguarde a revelação.');
  const { data: sung, error: se } = await db().from('presentations').select('id,song,table_number').eq('event_id', event.id).eq('status', 'SUNG');
  if (se) throw se;
  if (!sung?.length) throw new Error('Ainda não existem apresentações cantadas para o sorteio.');
  const sungMap = new Map(sung.map(x => [x.id, x]));
  const { data: people, error: pe } = await db().from('participants').select('presentation_id,name,normalized_name').eq('event_id', event.id).in('presentation_id', sung.map(x => x.id));
  if (pe) throw pe;
  const { data: previous, error: we } = await db().from('raffle_winners').select('participant_norm').eq('event_id', event.id);
  if (we) throw we;
  const already = new Set((previous || []).map(x => x.participant_norm));
  const grouped = new Map();
  for (const p of people || []) {
    if (already.has(p.normalized_name)) continue;
    const presentation = sungMap.get(p.presentation_id);
    if (!presentation) continue;
    if (!grouped.has(p.normalized_name)) grouped.set(p.normalized_name, { name: p.name, norm: p.normalized_name, performances: [] });
    grouped.get(p.normalized_name).performances.push({ presentation_id: p.presentation_id, song: presentation.song, table_number: presentation.table_number });
  }
  const candidates = [...grouped.values()].map(person => {
    const performance = person.performances[randomIndex(person.performances.length)];
    return { participant_name: person.name, participant_norm: person.norm, ...performance };
  });
  if (candidates.length < n) throw new Error(`Existem somente ${candidates.length} pessoas elegíveis. Reduza a quantidade de vencedores.`);
  const raffle = await db().from('raffles').insert({ event_id: event.id, status: 'RUNNING', requested_winners: n }).select('id').single();
  if (raffle.error) throw raffle.error;
  const remaining = [...candidates];
  const selected = [];
  const tableWins = new Map();
  while (selected.length < n) {
    const byTable = new Map();
    for (const person of remaining) {
      if (!byTable.has(person.table_number)) byTable.set(person.table_number, []);
      byTable.get(person.table_number).push(person);
    }
    const tables = [...byTable.keys()];
    const weights = tables.map(t => 1 / (1 + (tableWins.get(t) || 0)));
    const total = weights.reduce((a, b) => a + b, 0);
    let draw = crypto.randomInt(0, 1_000_000_000) / 1_000_000_000 * total;
    let chosenTable = tables[0];
    for (let i = 0; i < tables.length; i++) { draw -= weights[i]; if (draw <= 0) { chosenTable = tables[i]; break; } }
    const group = byTable.get(chosenTable);
    const chosen = group[randomIndex(group.length)];
    selected.push({ ...chosen, position: selected.length + 1 });
    tableWins.set(chosenTable, (tableWins.get(chosenTable) || 0) + 1);
    remaining.splice(remaining.findIndex(x => x.participant_norm === chosen.participant_norm), 1);
  }
  const { data: saved, error: saveError } = await db().rpc('bj_save_raffle_winners', { p_raffle_id: raffle.data.id, p_event_id: event.id, p_winners: selected, p_actor: actor.display_name });
  if (saveError) {
    await db().from('raffles').update({ status: 'CANCELLED' }).eq('id', raffle.data.id);
    throw saveError;
  }
  return { ok: true, raffle_id: raffle.data.id, requested_winners: n, reveal_at: saved.reveal_at, winners: selected.map(x => ({ participant_name: x.participant_name, song: x.song, table_number: x.table_number, position: x.position })) };
}

async function handleAdmin(action, body, req) {
  if (action === 'admin.bootstrapStatus') {
    const { count, error } = await db().from('admins').select('id', { count: 'exact', head: true });
    if (error) throw error;
    return { ok: true, needsBootstrap: (count || 0) === 0 };
  }
  if (action === 'admin.bootstrap') {
    if (!process.env.ADMIN_SETUP_KEY) throw new Error('Configure ADMIN_SETUP_KEY nas variáveis da Netlify antes do primeiro acesso.');
    if (!safeEqual(text(body.setupKey), text(process.env.ADMIN_SETUP_KEY))) throw new Error('Chave inicial incorreta.');
    const { count, error } = await db().from('admins').select('id', { count: 'exact', head: true });
    if (error) throw error;
    if ((count || 0) > 0) throw new Error('A configuração inicial já foi realizada. Entre com sua senha.');
    const password = String(body.password || '');
    if (password.length < 10) throw new Error('A senha deve ter pelo menos 10 caracteres.');
    const password_hash = await hashPassword(password);
    const { data, error: insertError } = await db().from('admins').insert({ display_name: 'Administrador 1', role: 'OWNER', password_hash, active: true }).select('id,display_name,role').single();
    if (insertError) throw insertError;
    await audit(data.display_name, 'ADMIN_BOOTSTRAP');
    return { ok: true, token: makeSession(data), admin: data };
  }
  if (action === 'admin.login') {
    const password = String(body.password || '');
    if (!password) throw new Error('Informe sua senha.');
    const ip = req.headers.get('x-nf-client-connection-ip') || (req.headers.get('x-forwarded-for') || 'unknown').split(',')[0].trim();
    const ipHash = crypto.createHmac('sha256', sessionSecret()).update(ip || 'unknown').digest('hex');
    const { data: gate, error: gateError } = await db().rpc('bj_login_guard', { p_ip_hash: ipHash, p_success: null });
    if (gateError) throw gateError;
    if (!gate?.allowed) throw new Error('Muitas tentativas de acesso. Aguarde 15 minutos antes de tentar novamente.');
    const { data: admins, error } = await db().from('admins').select('id,display_name,role,password_hash').eq('active', true);
    if (error) throw error;
    const matches = [];
    for (const admin of admins || []) if (await verifyPassword(password, admin.password_hash)) matches.push(admin);
    if (matches.length !== 1) {
      await db().rpc('bj_login_guard', { p_ip_hash: ipHash, p_success: false });
      throw new Error(matches.length > 1 ? 'Senha compartilhada entre perfis. O administrador precisa definir senhas diferentes.' : 'Senha incorreta.');
    }
    await db().rpc('bj_login_guard', { p_ip_hash: ipHash, p_success: true });
    const admin = matches[0];
    return { ok: true, token: makeSession(admin), admin: { id: admin.id, display_name: admin.display_name, role: admin.role } };
  }

  const admin = await requireAdmin(req);
  if (action === 'admin.me') return { ok: true, admin };
  if (action === 'admin.screen.thanks') {
    assertFull(admin);
    if (typeof body.active !== 'boolean') {
      const { data, error } = await db().from('settings').select('value').eq('key', 'screen_thanks_active').maybeSingle();
      if (error) throw error;
      return { ok: true, active: data?.value === true };
    }
    const active = body.active;
    const { error } = await db().from('settings').upsert({ key: 'screen_thanks_active', value: active }, { onConflict: 'key' });
    if (error) throw error;
    if (active) {
      await saveScreenAwardsState({ active: false, phase: 'CATEGORY' });
      await saveSpecialWelcomeState({ active: false, type: 'BEST_OF_YEAR', sequence: Date.now() });
    }
    await audit(admin.display_name, active ? 'SCREEN_THANKS_SHOWN' : 'SCREEN_THANKS_HIDDEN');
    return { ok: true, active };
  }
  if (action === 'admin.screen.specialWelcome') {
    assertFull(admin);
    if (typeof body.active !== 'boolean') return { ok: true, state: await getSpecialWelcomeState() };
    let state;
    if (body.active) {
      const type = body.type === 'SIX_YEARS' ? 'SIX_YEARS' : 'BEST_OF_YEAR';
      state = await saveSpecialWelcomeState({ active: true, type, sequence: Date.now() });
      const { error: thanksError } = await db().from('settings').upsert({ key: 'screen_thanks_active', value: false }, { onConflict: 'key' });
      if (thanksError) throw thanksError;
      await saveScreenAwardsState({ active: false, phase: 'CATEGORY', sequence: Date.now() });
      await audit(admin.display_name, 'SCREEN_SPECIAL_WELCOME_SHOWN', { type });
    } else {
      const current = await getSpecialWelcomeState();
      state = await saveSpecialWelcomeState({ ...current, active: false, sequence: Date.now() });
      await audit(admin.display_name, 'SCREEN_SPECIAL_WELCOME_HIDDEN', { type: current.type });
    }
    return { ok: true, state };
  }
  if (action === 'admin.screen.birthday') {
    assertFull(admin);
    if (typeof body.active !== 'boolean') return { ok: true, birthday: await getBirthdayState() };
    const current = await getBirthdayState();
    if (body.active) {
      const names = cleanBirthdayNames(body.names ?? current.names);
      if (!names.length) throw new Error('Informe o nome de pelo menos um aniversariante.');
      const birthday = await saveBirthdayState({ active: true, names, sequence: Date.now() });
      await audit(admin.display_name, 'SCREEN_BIRTHDAY_SHOWN', { names });
      return { ok: true, birthday };
    }
    const names = body.names !== undefined ? cleanBirthdayNames(body.names) : current.names;
    const birthday = await saveBirthdayState({ active: false, names, sequence: Date.now() });
    await audit(admin.display_name, 'SCREEN_BIRTHDAY_HIDDEN', { names });
    return { ok: true, birthday };
  }
  if (action === 'admin.screen.queueTicker') {
    assertFull(admin);
    const state = await getQueueTickerState();
    if (body.interval !== undefined) {
      const interval = Number(body.interval);
      if (!QUEUE_TICKER_INTERVALS.includes(interval)) throw new Error('Escolha um intervalo da lista.');
      const ticker = await saveQueueTickerState({ ...state, interval_minutes: interval });
      await audit(admin.display_name, 'SCREEN_QUEUE_TICKER_INTERVAL', { interval_minutes: interval });
      return { ok: true, ticker };
    }
    if (body.show === true) {
      const latest = await latestEvent();
      const q = await queueForEvent(latest && latest.status !== 'FINISHED' ? latest : null);
      const count = queueTickerItems(q.queue).length;
      if (!count) throw new Error('Não há músicas na fila para mostrar agora.');
      const ticker = await saveQueueTickerState({ ...state, sequence: Date.now() });
      await audit(admin.display_name, 'SCREEN_QUEUE_TICKER_SHOWN', { count });
      return { ok: true, ticker, count };
    }
    return { ok: true, ticker: state };
  }
  if (action === 'admin.screen.awards.get') {
    assertFull(admin);
    const [awards, items] = await Promise.all([getScreenAwardsState(), getScreenAwardsList()]);
    return { ok: true, awards, items };
  }
  if (action === 'admin.screen.awards.saveList') {
    assertFull(admin);
    const current = await getScreenAwardsState();
    if (current.active) throw new Error('Encerre a apresentação antes de editar a lista de categorias.');
    const items = await saveScreenAwardsList(body.items);
    await audit(admin.display_name, 'SCREEN_AWARDS_LIST_SAVED', { count: items.length });
    return { ok: true, items, awards: current };
  }
  if (action === 'admin.screen.awards.start') {
    assertFull(admin);
    const items = await getScreenAwardsList();
    if (!items.length) throw new Error('Cadastre pelo menos uma categoria e um vencedor antes de iniciar.');
    await db().from('settings').upsert({ key: 'screen_thanks_active', value: false }, { onConflict: 'key' });
    await saveSpecialWelcomeState({ active: false, type: 'BEST_OF_YEAR', sequence: Date.now() });
    const first = items[0];
    const awards = await saveScreenAwardsState({ active: true, phase: 'CATEGORY', index: 0, item_id: first.id, category: first.category, winner: first.winner, sequence: Date.now() });
    await audit(admin.display_name, 'SCREEN_AWARDS_STARTED', { count: items.length });
    return { ok: true, awards, items };
  }
  if (action === 'admin.screen.awards.show') {
    assertFull(admin);
    const category = text(body.category).slice(0, 120);
    const winner = text(body.winner).slice(0, 120);
    if (!category) throw new Error('Informe a categoria da premiação.');
    await db().from('settings').upsert({ key: 'screen_thanks_active', value: false }, { onConflict: 'key' });
    await saveSpecialWelcomeState({ active: false, type: 'BEST_OF_YEAR', sequence: Date.now() });
    const awards = await saveScreenAwardsState({ active: true, phase: 'CATEGORY', index: 0, category, winner, sequence: Date.now() });
    await audit(admin.display_name, 'SCREEN_AWARDS_CATEGORY_SHOWN', { category });
    return { ok: true, awards };
  }
  if (action === 'admin.screen.awards.reveal') {
    assertFull(admin);
    const current = await getScreenAwardsState();
    if (!current.active) throw new Error('Inicie a premiação antes de revelar o vencedor.');
    if (current.phase === 'WINNER') throw new Error('O vencedor desta categoria já foi revelado. Avance para a próxima categoria.');
    const items = await getScreenAwardsList();
    const item = items[current.index];
    if (!item) throw new Error('A categoria atual não foi encontrada na lista.');
    const awards = await saveScreenAwardsState({ ...current, active: true, phase: 'WINNER', item_id: item.id, category: item.category, winner: item.winner, sequence: Date.now() });
    await audit(admin.display_name, 'SCREEN_AWARDS_WINNER_REVEALED', { category: item.category, winner: item.winner });
    return { ok: true, awards };
  }
  if (action === 'admin.screen.awards.next') {
    assertFull(admin);
    const current = await getScreenAwardsState();
    if (!current.active) throw new Error('A premiação não está em andamento.');
    if (current.phase !== 'WINNER') throw new Error('Revele o vencedor da categoria atual antes de avançar.');
    const items = await getScreenAwardsList();
    const nextIndex = current.index + 1;
    if (nextIndex >= items.length) {
      const awards = await saveScreenAwardsState({ active: false, phase: 'CATEGORY', category: '', winner: '', index: 0, item_id: '', sequence: Date.now() });
      await audit(admin.display_name, 'SCREEN_AWARDS_FINISHED', { count: items.length });
      return { ok: true, awards, finished: true };
    }
    const next = items[nextIndex];
    const awards = await saveScreenAwardsState({ active: true, phase: 'CATEGORY', index: nextIndex, item_id: next.id, category: next.category, winner: next.winner, sequence: Date.now() });
    await audit(admin.display_name, 'SCREEN_AWARDS_NEXT_CATEGORY', { index: nextIndex + 1, category: next.category });
    return { ok: true, awards, finished: false };
  }
  if (action === 'admin.screen.awards.hide') {
    assertFull(admin);
    const current = await getScreenAwardsState();
    const awards = await saveScreenAwardsState({ ...current, active: false, phase: 'CATEGORY', sequence: Date.now() });
    await audit(admin.display_name, 'SCREEN_AWARDS_HIDDEN', { category: current.category, winner: current.winner });
    return { ok: true, awards };
  }
  if (action.startsWith('admin.calendar.')) {
    assertFull(admin);
    if (action === 'admin.calendar.list') {
      const { data, error } = await db().from('karaoke_calendar')
        .select('id,event_date,title,presenter_name,start_time,has_karaoke,created_by,updated_at')
        .order('event_date', { ascending: true });
      if (error) throw error;
      return { ok: true, events: data || [] };
    }
    if (action === 'admin.calendar.save') {
      const eventDate = text(body.eventDate);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate) || new Date(`${eventDate}T12:00:00Z`).toISOString().slice(0, 10) !== eventDate) throw new Error('Selecione uma data válida.');
      const hasKaraoke = body.hasKaraoke === true;
      const title = hasKaraoke ? text(body.title) : null;
      const presenterName = hasKaraoke ? text(body.presenterName) : null;
      const startTime = hasKaraoke ? text(body.startTime || '19:00') : '19:00';
      if (hasKaraoke && (!title || title.length > 100)) throw new Error('Informe o título do karaokê (até 100 caracteres).');
      if (presenterName && presenterName.length > 80) throw new Error('O nome do apresentador deve ter até 80 caracteres.');
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(startTime)) throw new Error('Informe um horário válido.');
      const { data, error } = await db().from('karaoke_calendar').upsert({
        event_date: eventDate, has_karaoke: hasKaraoke, title, presenter_name: presenterName || null, start_time: startTime,
        created_by: admin.display_name, updated_at: new Date().toISOString()
      }, { onConflict: 'event_date' }).select('id,event_date,title,presenter_name,start_time,has_karaoke,created_by,updated_at').single();
      if (error) throw error;
      await audit(admin.display_name, 'CALENDAR_EVENT_SAVED', { event_date: eventDate, has_karaoke: hasKaraoke, title, presenter_name: presenterName });
      return { ok: true, event: data };
    }
    if (action === 'admin.calendar.delete') {
      const eventDate = text(body.eventDate);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) throw new Error('Data inválida.');
      const { error } = await db().from('karaoke_calendar').delete().eq('event_date', eventDate);
      if (error) throw error;
      await audit(admin.display_name, 'CALENDAR_EVENT_DELETED', { event_date: eventDate });
      return { ok: true };
    }
  }
  const collaboratorAllowed = new Set([
    'admin.tables.list', 'admin.tables.qr',
    'admin.tabs.list', 'admin.tabs.releaseRange', 'admin.tabs.set', 'admin.tabs.update',
    'admin.events.list', 'admin.history', 'admin.history.mark'
  ]);
  if (admin.role === 'COLLABORATOR' && !collaboratorAllowed.has(action)) {
    throw new Error('Seu perfil permite somente acessar Mesas, Comandas e Histórico.');
  }
  if (action === 'admin.dashboard') { assertFull(admin); return { ok: true, ...(await dashboard()) }; }
  if (action === 'admin.tabs.list') {
    const event = await eventForPublic();
    return { ok: true, event, tabs: await listTabs(event) };
  }
  if (action === 'admin.tabs.releaseRange' || action === 'admin.tabs.set') {
    const event = await eventForPublic();
    if (!event) throw new Error('Crie uma nova noite antes de liberar comandas.');
    const values = action === 'admin.tabs.set' ? [text(body.tab).toUpperCase()] : (() => {
      const fromText = text(body.from); const toText = text(body.to);
      if (!fromText || !toText) throw new Error('Informe o início e o fim do intervalo.');
      const from = Number(fromText); const to = Number(toText);
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < from || to - from > 500) throw new Error('Intervalo de comandas inválido (máximo de 501 números por operação).');
      return Array.from({ length: to - from + 1 }, (_, i) => String(from + i));
    })();
    if (values.some(v => !/^[A-Z0-9]{1,10}$/.test(v))) throw new Error('Comanda inválida. Use letras e números, até 10 caracteres.');
    const enabled = body.enabled !== false;
    const rows = values.map(tab_number => ({ event_id: event.id, tab_number, enabled }));
    const { error } = await db().from('tab_releases').upsert(rows, { onConflict: 'event_id,tab_number' });
    if (error) throw error;
    await audit(admin.display_name, enabled ? 'TABS_RELEASED' : 'TABS_BLOCKED', { values }, event.id);
    return { ok: true, tabs: await listTabs(event) };
  }
  if (action === 'admin.tabs.update') {
    const event = await eventForPublic();
    if (!event) throw new Error('Não existe evento ativo para editar comandas.');
    const oldTab = text(body.oldTab).toUpperCase();
    const newTab = text(body.tab).toUpperCase();
    const name = text(body.name);
    if (!/^[A-Z0-9]{1,10}$/.test(oldTab) || !/^[A-Z0-9]{1,10}$/.test(newTab)) throw new Error('Comanda inválida. Use letras e números, até 10 caracteres.');
    if (name.length < 2 || name.length > 70) throw new Error('O nome deve ter entre 2 e 70 caracteres.');
    const { data, error } = await db().rpc('bj_admin_update_tab', {
      p_event_id: event.id, p_old_tab: oldTab, p_new_tab: newTab, p_name: name, p_actor: admin.display_name
    });
    if (error) throw error;
    return { ok: true, result: data, tabs: await listTabs(event) };
  }
  if (action === 'admin.tables.list') {
    const { data, error } = await db().from('dining_tables').select('id,number,token,active,created_at').order('number');
    if (error) throw error; return { ok: true, tables: data || [] };
  }
  if (action === 'admin.tables.create') {
    const number = Number(body.number);
    if (!Number.isInteger(number) || number < 1 || number > 999) throw new Error('Número da mesa inválido (1 a 999).');
    const { data, error } = await db().from('dining_tables').insert({ id: id(), number, token: token32(), active: true }).select('id,number,token,active,created_at').single();
    if (error) throw error; await audit(admin.display_name, 'TABLE_CREATED', { number }); return { ok: true, table: data };
  }
  if (action === 'admin.tables.update') {
    const number = Number(body.number);
    if (!Number.isInteger(number) || number < 1 || number > 999) throw new Error('Número da mesa inválido.');
    const { data, error } = await db().from('dining_tables').update({ number, active: Boolean(body.active) }).eq('id', text(body.id)).select('id,number,token,active,created_at').single();
    if (error) throw error; await audit(admin.display_name, 'TABLE_UPDATED', { number, active: Boolean(body.active) }); return { ok: true, table: data };
  }
  if (action === 'admin.tables.regenerate') {
    const { data, error } = await db().from('dining_tables').update({ token: token32() }).eq('id', text(body.id)).select('id,number,token,active,created_at').single();
    if (error) throw error; await audit(admin.display_name, 'TABLE_TOKEN_REGENERATED', { number: data.number }); return { ok: true, table: data };
  }
  if (action === 'admin.tables.qr') {
    const { data: table, error } = await db().from('dining_tables').select('id,number,token,active').eq('id', text(body.id)).single();
    if (error) throw error; if (!table.active) throw new Error('Ative a mesa antes de gerar o QR Code.');
    const base = text(body.baseUrl || process.env.PUBLIC_APP_URL || 'https://blackjack-karaoke-v2.netlify.app').replace(/\/$/, '');
    const url = `${base}/?m=${table.token}`;
    return { ok: true, url, dataUrl: await QRCode.toDataURL(url, { width: 600, margin: 2, errorCorrectionLevel: 'H', color: { dark: '#080808', light: '#FFFFFF' } }), table };
  }

  if (action.startsWith('admin.events.')) {
    const latest = await latestEvent();
    if (action === 'admin.events.list') {
      const { data, error } = await db().from('events').select('*').order('created_at', { ascending: false }).limit(100);
      if (error) throw error; return { ok: true, events: data || [] };
    }
    if (action === 'admin.events.create') {
      if (latest && latest.status !== 'FINISHED') throw new Error('Encerre o evento atual antes de iniciar uma nova noite.');
      const scheduled = await calendarEventForDate();
      const name = text(body.name) || scheduled?.title || `Karaokê ${new Date().toLocaleDateString('pt-BR')}`;
      const capacity = Number(body.capacity ?? 45);
      if (!Number.isInteger(capacity) || capacity < 1 || capacity > 10000) throw new Error('Capacidade inválida.');
      const { data, error } = await db().from('events').insert({ name, status: 'CLOSED', capacity }).select('*').single();
      if (error) throw error;
      await db().from('queue_state').upsert({ event_id: data.id, manual_mode: false }, { onConflict: 'event_id' });
      await audit(admin.display_name, 'EVENT_CREATED', { name, capacity }, data.id); return { ok: true, event: data, dashboard: await dashboard() };
    }
    if (!latest) throw new Error('Nenhum evento cadastrado. Crie uma nova noite.');
    if (action === 'admin.events.open' || action === 'admin.events.reopen') {
      const scheduled = await calendarEventForDate();
      const eventUpdate = { status: 'OPEN', opened_at: new Date().toISOString(), ...(scheduled?.title ? { name: scheduled.title } : {}) };
      const { data, error } = await db().from('events').update(eventUpdate).eq('id', latest.id).select('*').single();
      if (error) throw error; await audit(admin.display_name, 'EVENT_OPENED', {}, latest.id); return { ok: true, event: data, dashboard: await dashboard() };
    }
    if (action === 'admin.events.close') {
      const { data, error } = await db().from('events').update({ status: 'REGISTRATION_CLOSED', closed_at: new Date().toISOString() }).eq('id', latest.id).select('*').single();
      if (error) throw error; await audit(admin.display_name, 'REGISTRATION_CLOSED', {}, latest.id); return { ok: true, event: data, dashboard: await dashboard() };
    }
    if (action === 'admin.events.finish') {
      const { data, error } = await db().from('events').update({ status: 'FINISHED', closed_at: new Date().toISOString() }).eq('id', latest.id).select('*').single();
      if (error) throw error; await audit(admin.display_name, 'EVENT_FINISHED', {}, latest.id); return { ok: true, event: data, dashboard: await dashboard() };
    }
    if (action === 'admin.events.capacity') {
      const capacity = Number(body.capacity);
      if (!Number.isInteger(capacity) || capacity < 0 || capacity > 10000) throw new Error('Capacidade inválida.');
      const { data, error } = await db().from('events').update({ capacity }).eq('id', latest.id).select('*').single();
      if (error) throw error; await audit(admin.display_name, 'CAPACITY_UPDATED', { capacity }, latest.id); return { ok: true, event: data, dashboard: await dashboard() };
    }
  }

  if (action === 'admin.queue.manualAdd') {
    assertFull(admin);
    const event = await eventForPublic();
    if (!event) throw new Error('Não existe uma noite ativa para inserir uma música.');
    const p = {
      p_event_id: event.id, p_table_id: text(body.tableId),
      p_tab: text(body.tab).toUpperCase(), p_p1: text(body.p1),
      p_p2: text(body.p2), p_p3: text(body.p3), p_song: text(body.song),
      p_actor: admin.display_name
    };
    const { data, error } = await db().rpc('bj_admin_add_presentation', p);
    if (error) throw error;
    await audit(admin.display_name, 'MANUAL_PRESENTATION_ADDED', { presentation_id: data?.id, tab: p.p_tab, song: p.p_song }, event.id);
    return { ok: true, result: data, ...(await adminQueue(event)), dashboard: await dashboard() };
  }
  if (action === 'admin.presentation.restore') {
    assertFull(admin);
    const { data, error } = await db().rpc('bj_restore_sung_presentation', {
      p_presentation_id: text(body.id), p_actor: admin.display_name
    });
    if (error) throw error;
    const event = await eventForPublic();
    return { ok: true, result: data, ...(await adminQueue(event)), dashboard: await dashboard() };
  }
  if (action === 'admin.queue.list') {
    const event = await eventForPublic();
    if (!event) return { ok: true, event: null, ...(await adminQueue(event)) };
    return { ok: true, event, ...(await adminQueue(event)) };
  }
  if (action === 'admin.queue.reorder') {
    const event = await eventForPublic(); if (!event) throw new Error('Não existe evento ativo.');
    const q = await adminQueue(event);
    let presentationId = text(body.id);
    let position = Number(body.position);
    // Compatibilidade com versões anteriores do painel: converte uma
    // reordenação por arraste em um único ajuste manual, sem fixar a fila inteira.
    if (!presentationId && Array.isArray(body.ids)) {
      const current = q.queue.map(x => x.id);
      const desired = body.ids.map(text);
      if (desired.length !== current.length || new Set(desired).size !== current.length || desired.some(x => !current.includes(x))) throw new Error('A fila mudou. Atualize o painel e tente novamente.');
      outer: for (const candidate of current) {
        const rest = current.filter(x => x !== candidate);
        for (let target = 0; target < current.length; target++) {
          const attempt = rest.slice(); attempt.splice(target, 0, candidate);
          if (attempt.every((x, i) => x === desired[i])) { presentationId = candidate; position = target + 1; break outer; }
        }
      }
    }
    if (!presentationId || !Number.isInteger(position) || position < 1) throw new Error('Não foi possível identificar a apresentação movida.');
    const result = await adminMoveInQueue(event, presentationId, position, admin);
    return { ok: true, ...(await adminQueue(event)), result };
  }
  if (action === 'admin.queue.auto') {
    const event = await eventForPublic(); if (!event) throw new Error('Não existe evento ativo.');
    // Reativa o rodízio para as inscrições sem prioridade manual; não apaga os ajustes já feitos.
    const { error } = await db().rpc('bj_queue_auto', { p_event_id: event.id, p_actor: admin.display_name });
    if (error) throw error; return { ok: true, ...(await adminQueue(event)) };
  }
  if (action === 'admin.queue.unpin') {
    const event = await eventForPublic(); if (!event) throw new Error('Não existe evento ativo.');
    const { data, error } = await db().rpc('bj_queue_unpin_position', { p_event_id: event.id, p_presentation_id: text(body.id), p_actor: admin.display_name });
    if (error) throw error;
    await adminUnpinInQueue(event, text(body.id));
    return { ok: true, ...(await adminQueue(event)), result: data };
  }
  if (action === 'admin.queue.startNext') {
    const event = await eventForPublic();
    if (!event) throw new Error('Não existe evento ativo.');

    let q = await adminQueue(event);
    let finishedCurrent = false;
    if (q.current) {
      const { error: finishError } = await db().rpc('bj_presentation_action', {
        p_action: 'SUNG',
        p_presentation_id: q.current.id,
        p_actor: admin.display_name
      });
      if (finishError) throw finishError;
      finishedCurrent = true;

      // Recalcula a fila após concluir a música, pois o total da comanda mudou.
      q = await adminQueue(event);
    }

    const next = q.queue[0] || null;
    let startedNext = false;
    if (next) await stopBirthdayIfActive(admin.display_name);
    if (next) {
      const { error: startError } = await db().rpc('bj_presentation_action', {
        p_action: 'START',
        p_presentation_id: next.id,
        p_actor: admin.display_name
      });
      if (startError) throw startError;
      startedNext = true;
      await hideRaffleOnMusic(event, admin.display_name);
    } else if (!finishedCurrent) {
      throw new Error('Não há apresentações aguardando.');
    }

    return {
      ok: true,
      finishedCurrent,
      startedNext,
      ...(await adminQueue(event)),
      dashboard: await dashboard()
    };
  }
  if (action === 'admin.queue.move') {
    const event = await eventForPublic(); if (!event) throw new Error('Não existe evento ativo.');
    const requestedPosition = Number(body.position);
    if (!Number.isInteger(requestedPosition) || requestedPosition < 1) throw new Error('Informe uma posição válida.');
    // O ADM pode mover para qualquer posição, inclusive para as 3 primeiras.
    await adminMoveInQueue(event, text(body.id), requestedPosition, admin);
    return { ok: true, ...(await adminQueue(event)) };
  }
  if (action === 'admin.presentation.action') {
    const op = String(body.operation || '').toUpperCase();
    if (!['START', 'SUNG', 'CANCEL'].includes(op)) throw new Error('Operação inválida.');
    if (op === 'CANCEL' && body.confirmed !== true) throw new Error('Confirme o cancelamento.');
    if (op === 'START') await stopBirthdayIfActive(admin.display_name);
    const { data, error } = await db().rpc('bj_presentation_action', { p_action: op, p_presentation_id: text(body.id), p_actor: admin.display_name });
    if (error) throw error; const event = await eventForPublic();
    if (op === 'START') await hideRaffleOnMusic(event, admin.display_name);
    return { ok: true, result: data, ...(await adminQueue(event)), dashboard: await dashboard() };
  }
  if (action === 'admin.presentation.edit') {
    const presentationId = text(body.id); const p1 = text(body.p1); const p2 = text(body.p2); const p3 = text(body.p3); const song = text(body.song);
    if (p1.length < 2 || p1.length > 70 || song.length < 2 || song.length > 150) throw new Error('Confira o nome do participante e da música.');
    const names = [p1, p2, p3].filter(Boolean); if (new Set(names.map(norm)).size !== names.length) throw new Error('Não repita participantes.');
    const { data: old, error: oe } = await db().from('presentations').select('id,event_id').eq('id', presentationId).single();
    if (oe) throw oe;
    const { data: edited, error: editError } = await db().rpc('bj_edit_presentation', { p_presentation_id: presentationId, p_p1: p1, p_p2: p2 || null, p_p3: p3 || null, p_song: song, p_actor: admin.display_name });
    if (editError) throw editError;
    const event = await eventForPublic(); return { ok: true, edited, ...(await adminQueue(event)) };
  }

  if (action === 'admin.raffle.start') {
    const event = await eventForPublic(); const result = await raffleDraw(event, body.count, admin); return result;
  }
  if (action === 'admin.raffle.hide') {
    const event = await eventForPublic(); if (!event) throw new Error('Não existe evento ativo.');
    return { ok: true, hidden: await hideRaffleFromScreen(event, admin.display_name, 'ADMIN') };
  }
  if (action === 'admin.raffle.cancel') {
    const event = await eventForPublic(); if (!event) throw new Error('Não existe evento ativo.');
    const { data, error } = await db().from('raffles').update({ status: 'CANCELLED' }).eq('event_id', event.id).eq('status', 'RUNNING').select('id').limit(1).maybeSingle();
    if (error) throw error;
    // Já terminou: não há o que cancelar, mas o telão volta para a fila.
    if (!data) { await hideRaffleFromScreen(event, admin.display_name, 'ADMIN'); return { ok: true, already_finished: true }; }
    await audit(admin.display_name, 'RAFFLE_CANCELLED', { raffle_id: data.id }, event.id); return { ok: true };
  }
  if (action === 'admin.raffle.history') {
    const event = await eventForPublic(); if (!event) return { ok: true, raffles: [] };
    const { data, error } = await db().from('raffles').select('id,status,requested_winners,created_at,reveal_at,results_ready').eq('event_id', event.id).order('created_at', { ascending: false }).limit(20);
    if (error) throw error;
    const ids = (data || []).map(x => x.id); const { data: winners, error: we } = ids.length ? await db().from('raffle_winners').select('raffle_id,participant_name,song,table_number,position').in('raffle_id', ids).order('position') : { data: [], error: null };
    if (we) throw we;
    return { ok: true, raffles: (data || []).map(r => ({ ...r, winners: (winners || []).filter(w => w.raffle_id === r.id) })) };
  }

  if (action === 'admin.history') {
    const eventId = text(body.eventId);
    let query = db().from('presentations').select('id,event_id,table_id,table_number,tab_number,p1,p2,p3,song,sung_at').eq('status', 'SUNG').order('sung_at', { ascending: false, nullsFirst: false }).limit(1000);
    if (eventId) query = query.eq('event_id', eventId);
    const { data: presentations, error } = await query; if (error) throw error;
    const searchedTab = text(body.tabNumber);
    let tabSummary = null;
    if (searchedTab) {
      if (!eventId) throw new Error('Selecione uma noite específica para consultar o total da comanda.');
      const { count: totalSongs, error: tabCountError } = await db().from('presentations')
        .select('id', { count: 'exact', head: true })
        .eq('event_id', eventId).eq('tab_number', searchedTab).eq('status', 'SUNG');
      if (tabCountError) throw tabCountError;
      tabSummary = { tabNumber: searchedTab, totalSongs: Number(totalSongs || 0), eventId };
    }
    const ids = (presentations || []).map(p => p.id);
    const { data: people, error: peopleError } = ids.length
      ? await db().from('participants').select('id,event_id,presentation_id,name,normalized_name,external_registered_at,external_registered_by,created_at').in('presentation_id', ids).order('created_at', { ascending: true })
      : { data: [], error: null };
    if (peopleError) throw peopleError;

    let tabSummaries = [];
    if (eventId) {
      const { data: registeredTabs, error: registeredTabsError } = await db()
        .from('event_tabs')
        .select('tab_number,participant_name')
        .eq('event_id', eventId);
      if (registeredTabsError) throw registeredTabsError;

      const registeredNames = new Map((registeredTabs || []).map(item => [
        String(item.tab_number || '').trim().toUpperCase(),
        item.participant_name
      ]));
      const summaryMap = new Map();
      for (const presentation of presentations || []) {
        const tab = String(presentation.tab_number || '').trim().toUpperCase();
        if (!tab) continue;
        const existing = summaryMap.get(tab) || {
          tabNumber: tab,
          name: registeredNames.get(tab) || presentation.p1 || 'Participante',
          totalSongs: 0
        };
        existing.totalSongs += 1;
        if (!existing.name || existing.name === 'Participante') {
          existing.name = registeredNames.get(tab) || presentation.p1 || 'Participante';
        }
        summaryMap.set(tab, existing);
      }
      tabSummaries = [...summaryMap.values()]
        .filter(item => item.totalSongs > 0)
        .sort((a, b) => a.tabNumber.localeCompare(b.tabNumber, 'pt-BR', { numeric: true }));
    }

    const byPresentation = new Map();
    for (const person of people || []) {
      if (!byPresentation.has(person.presentation_id)) byPresentation.set(person.presentation_id, []);
      byPresentation.get(person.presentation_id).push(person);
    }

    // O cartão da comanda só fica como lançado quando todos os registros
    // das apresentações cantadas daquela comanda estiverem baixados.
    for (const summary of tabSummaries) {
      const commandKey = String(summary.tabNumber || '').trim().toUpperCase();
      const commandPresentations = (presentations || []).filter(p =>
        String(p.tab_number || '').trim().toUpperCase() === commandKey
      );
      const commandPeople = commandPresentations.flatMap(p => byPresentation.get(p.id) || []);
      const everySongHasPeople = commandPresentations.length > 0 &&
        commandPresentations.every(p => (byPresentation.get(p.id) || []).length > 0);
      const markedPeople = commandPeople.filter(p => Boolean(p.external_registered_at));
      summary.markable = everySongHasPeople && commandPeople.length > 0;
      summary.markedCount = markedPeople.length;
      summary.peopleCount = commandPeople.length;
      summary.partial = markedPeople.length > 0 && markedPeople.length < commandPeople.length;
      summary.launched = summary.markable && markedPeople.length === commandPeople.length;
      summary.registeredBy = summary.launched
        ? (markedPeople[markedPeople.length - 1]?.external_registered_by || null)
        : null;
    }

    const rows = [];
    for (const presentation of presentations || []) {
      const members = byPresentation.get(presentation.id) || [];
      if (members.length) {
        for (const person of members) rows.push({
          id: person.id, presentation_id: presentation.id, event_id: presentation.event_id,
          table_number: presentation.table_number, tab_number: presentation.tab_number,
          name: person.name, normalized_name: person.normalized_name || norm(person.name),
          song: presentation.song, sung_at: presentation.sung_at,
          external_registered_at: person.external_registered_at,
          external_registered_by: person.external_registered_by, markable: true
        });
      } else {
        for (const name of [presentation.p1, presentation.p2, presentation.p3].filter(Boolean)) rows.push({
          id: null, presentation_id: presentation.id, event_id: presentation.event_id,
          table_number: presentation.table_number, tab_number: presentation.tab_number,
          name, normalized_name: norm(name), song: presentation.song, sung_at: presentation.sung_at,
          external_registered_at: null, external_registered_by: null, markable: false
        });
      }
    }
    // Número sequencial por pessoa e comanda, calculado em ordem cronológica.
    const chronological = rows.slice().sort((a, b) => new Date(a.sung_at || 0) - new Date(b.sung_at || 0));
    const counts = new Map();
    for (const row of chronological) {
      const key = `${row.event_id}|${row.tab_number || ''}|${row.normalized_name}`;
      const next = (counts.get(key) || 0) + 1;
      counts.set(key, next);
      row.song_number = next;
    }
    rows.sort((a, b) => new Date(b.sung_at || 0) - new Date(a.sung_at || 0));
    return { ok: true, presentations: rows, tabSummary, tabSummaries };
  }
  if (action === 'admin.history.markTab') {
    assertFull(admin);
    const eventId = text(body.eventId);
    const tabNumber = text(body.tabNumber).toUpperCase();
    if (!eventId || !tabNumber) throw new Error('Selecione uma noite e informe a comanda.');
    if (typeof body.registered !== 'boolean') throw new Error('Informe se a comanda será lançada ou desfeita.');

    const { data: presentations, error: presentationsError } = await db()
      .from('presentations')
      .select('id')
      .eq('event_id', eventId)
      .eq('tab_number', tabNumber)
      .eq('status', 'SUNG');
    if (presentationsError) throw presentationsError;
    const presentationIds = (presentations || []).map(p => p.id);
    if (!presentationIds.length) throw new Error('Esta comanda ainda não possui músicas cantadas nesta noite.');

    const { data: people, error: peopleError } = await db()
      .from('participants')
      .select('id,presentation_id')
      .eq('event_id', eventId)
      .in('presentation_id', presentationIds);
    if (peopleError) throw peopleError;
    const participantIds = (people || []).map(p => p.id);
    if (!participantIds.length) throw new Error('Não existem registros individuais para dar baixa nesta comanda.');
    const presentationCoverage = new Set((people || []).map(p => p.presentation_id).filter(Boolean));
    if (presentationIds.some(id => !presentationCoverage.has(id))) {
      throw new Error('Há uma música desta comanda sem registro individual. Atualize o histórico antes de dar baixa.');
    }

    const changes = body.registered
      ? { external_registered_at: new Date().toISOString(), external_registered_by: admin.display_name }
      : { external_registered_at: null, external_registered_by: null };
    const { data: updated, error: updateError } = await db()
      .from('participants')
      .update(changes)
      .in('id', participantIds)
      .select('id');
    if (updateError) throw updateError;

    await audit(admin.display_name,
      body.registered ? 'HISTORY_TAB_REGISTERED' : 'HISTORY_TAB_UNREGISTERED',
      { event_id: eventId, tab_number: tabNumber, presentation_count: presentationIds.length, participant_count: participantIds.length },
      eventId
    );
    return { ok: true, updated: (updated || []).length, presentations: presentationIds.length };
  }
  if (action === 'admin.history.mark') {
    const participantId = text(body.participantId);
    if (!participantId) throw new Error('Participante não informado.');
    const { data: person, error: personError } = await db().from('participants')
      .select('id,event_id,presentation_id,name,normalized_name').eq('id', participantId).single();
    if (personError) throw personError;
    const { data: presentation, error: presentationError } = await db().from('presentations')
      .select('id,event_id,status,tab_number,sung_at').eq('id', person.presentation_id).single();
    if (presentationError) throw presentationError;
    if (presentation.status !== 'SUNG' || presentation.event_id !== person.event_id) {
      throw new Error('Só é possível marcar participantes de apresentações já cantadas.');
    }
    const registered = body.registered === true;
    let sameNightQuery = db().from('presentations')
      .select('id').eq('event_id', person.event_id).eq('tab_number', presentation.tab_number).eq('status', 'SUNG');
    sameNightQuery = presentation.sung_at
      ? sameNightQuery.lte('sung_at', presentation.sung_at)
      : sameNightQuery.eq('id', presentation.id);
    const { data: sameNight, error: sameNightError } = await sameNightQuery;
    if (sameNightError) throw sameNightError;
    const presentationIds = (sameNight || []).map(x => x.id);
    const { data: samePerson, error: samePersonError } = presentationIds.length
      ? await db().from('participants').select('id').in('presentation_id', presentationIds).eq('normalized_name', person.normalized_name)
      : { data: [], error: null };
    if (samePersonError) throw samePersonError;
    const ids = (samePerson || []).map(x => x.id);
    if (!ids.length) throw new Error('Não foram encontrados outros registros desta pessoa nesta comanda.');
    const changes = registered
      ? { external_registered_at: new Date().toISOString(), external_registered_by: admin.display_name }
      : { external_registered_at: null, external_registered_by: null };
    const { error } = await db().from('participants').update(changes).in('id', ids);
    if (error) throw error;
    await audit(admin.display_name, registered ? 'HISTORY_EXTERNAL_REGISTERED' : 'HISTORY_EXTERNAL_UNREGISTERED',
      { participant_ids: ids, participant_name: person.name, tab_number: presentation.tab_number }, person.event_id);
    return { ok: true, updated: ids.length };
  }
  if (action === 'admin.admins.list') {
    const { data, error } = await db().from('admins').select('id,display_name,role,active,created_at').order('created_at');
    if (error) throw error; return { ok: true, admins: data || [] };
  }
  if (action === 'admin.admins.create') {
    const role = String(body.role || '').toUpperCase(); const password = String(body.password || '');
    if (!['ADMIN', 'COLLABORATOR'].includes(role)) throw new Error('Perfil inválido.');
    if (password.length < 10) throw new Error('A senha deve ter pelo menos 10 caracteres.');
    const { data: existing, error } = await db().from('admins').select('id,role,password_hash').eq('active', true);
    if (error) throw error;
    if (role === 'ADMIN' && existing.filter(x => ['OWNER', 'ADMIN'].includes(x.role)).length >= 2) throw new Error('Os dois perfis com acesso total já foram criados.');
    if (role === 'COLLABORATOR' && existing.filter(x => x.role === 'COLLABORATOR').length >= 1) throw new Error('O perfil de colaborador já existe.');
    for (const x of existing) if (await verifyPassword(password, x.password_hash)) throw new Error('Escolha uma senha diferente das demais.');
    const display_name = role === 'ADMIN' ? 'Administrador 2' : 'Colaborador';
    const { data, error: ie } = await db().from('admins').insert({ display_name, role, password_hash: await hashPassword(password), active: true }).select('id,display_name,role,active').single();
    if (ie) throw ie; await audit(admin.display_name, 'ADMIN_CREATED', { display_name, role }); return { ok: true, admin: data };
  }
  if (action === 'admin.admins.rename') {
    const targetId = text(body.id);
    const displayName = text(body.displayName);
    if (!targetId) throw new Error('Selecione o perfil que deseja renomear.');
    if (displayName.length < 2 || displayName.length > 60) throw new Error('O nome deve ter entre 2 e 60 caracteres.');
    const { data, error } = await db().from('admins').update({ display_name: displayName })
      .eq('id', targetId).select('id,display_name,role,active,created_at').single();
    if (error) throw error;
    await audit(admin.display_name, 'ADMIN_NAME_CHANGED', { admin_id: targetId, display_name: displayName });
    return { ok: true, admin: data };
  }
  if (action === 'admin.admins.password') {
    const password = String(body.password || ''); if (password.length < 10) throw new Error('A senha deve ter pelo menos 10 caracteres.');
    const { error } = await db().from('admins').update({ password_hash: await hashPassword(password) }).eq('id', text(body.id));
    if (error) throw error; await audit(admin.display_name, 'ADMIN_PASSWORD_CHANGED', { admin_id: text(body.id) }); return { ok: true };
  }
  if (action === 'admin.admins.active') {
    if (text(body.id) === admin.id) throw new Error('Não é possível desativar sua própria sessão.');
    const { error } = await db().from('admins').update({ active: Boolean(body.active) }).eq('id', text(body.id));
    if (error) throw error; await audit(admin.display_name, 'ADMIN_STATUS_CHANGED', { admin_id: text(body.id), active: Boolean(body.active) }); return { ok: true };
  }
  if (action === 'admin.settings.get') {
    const { data, error } = await db().from('settings').select('key,value'); if (error) throw error;
    return { ok: true, settings: Object.fromEntries((data || []).map(x => [x.key, x.value])) };
  }
  if (action === 'admin.settings.save') {
    const key = text(body.key); if (!['public_base_url', 'event_name_default', 'raffle_trigger_count'].includes(key)) throw new Error('Configuração não permitida.');
    let value = body.value;
    if (key === 'public_base_url') {
      let parsed; try { parsed = new URL(String(value)); } catch { throw new Error('URL pública inválida.'); }
      if (!['https:', 'http:'].includes(parsed.protocol)) throw new Error('A URL pública precisa usar HTTP ou HTTPS.');
      value = parsed.origin.replace(/\/$/, '');
    }
    if (key === 'raffle_trigger_count') { value = Number(value); if (!Number.isInteger(value) || value < 0 || value > 10000) throw new Error('A quantidade mínima de músicas deve ser um número entre 0 e 10000.'); }
    const { error } = await db().from('settings').upsert({ key, value }, { onConflict: 'key' }); if (error) throw error;
    await audit(admin.display_name, 'SETTING_UPDATED', { key }); return { ok: true };
  }
  throw new Error('Ação administrativa desconhecida.');
}

export default async function handler(req) {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: HEADERS });
  if (req.method !== 'POST') return json(405, { ok: false, error: 'Método não permitido.' });
  try {
    const body = await req.json(); const action = text(body.action);
    if (!action) return json(400, { ok: false, error: 'Ação não informada.' });
    if (action === 'health') {
      const { error } = await db().from('events').select('id').limit(1);
      if (error) throw error; return json(200, { ok: true, service: 'blackjack-karaoke-v2' });
    }
    if (action === 'public.calendar.list') {
      const latest = await latestEvent();
      const events = await upcomingCalendarEvents(Boolean(latest && latest.status === 'FINISHED'), 100);
      return json(200, { ok: true, events });
    }
    if (action === 'public.status') return json(200, await publicStatus(body.token));
    if (action === 'public.screenStatus') return json(200, await screenStatus());
    if (action === 'public.presenterQueue') return json(200, await presenterQueue());
    if (action === 'public.lookupTab') return json(200, await lookupTab(body.token, body.tab));
    if (action === 'public.identifyTab') return json(200, await identifyTab(body));
    if (action === 'public.register') return json(200, await registerPresentation(body));
    if (action.startsWith('admin.')) return json(200, await handleAdmin(action, body, req));
    return json(404, { ok: false, error: 'Ação não encontrada.' });
  } catch (error) {
    const message = error?.message || 'Erro interno na operação.';
    const status = /sessão|senha|permissão|perfil/i.test(message) ? 401 : 400;
    return json(status, { ok: false, error: message });
  }
}
