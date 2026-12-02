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

async function queueForEvent(event) {
  if (!event) return { current: null, last: null, queue: [], sung: [], manualMode: false };
  const client = db();
  const [{ data: rows, error: re }, { data: participants, error: pe }, { data: state, error: qe }] = await Promise.all([
    client.from('presentations').select('id,event_id,table_id,table_number,tab_number,p1,p2,p3,song,status,created_at,started_at,sung_at,manual_rank,manual_position,round_number,hide_on_screen').eq('event_id', event.id).in('status', ['PENDING', 'PLAYING', 'SUNG']).order('created_at'),
    client.from('participants').select('presentation_id,table_id,normalized_name,name').eq('event_id', event.id),
    client.from('queue_state').select('manual_mode,last_sung_table_number').eq('event_id', event.id).maybeSingle()
  ]);
  if (re) throw re; if (pe) throw pe; if (qe) throw qe;
  const participantMap = new Map();
  for (const p of participants || []) {
    if (!participantMap.has(p.presentation_id)) participantMap.set(p.presentation_id, []);
    participantMap.get(p.presentation_id).push(p);
  }

  // O histórico e a prioridade pertencem à COMANDA.
  // A MESA é usada apenas para intercalar apresentações e evitar que uma mesa
  // com muitos pedidos ocupe várias posições consecutivas.
  const sungRows = (rows || []).filter(x => x.status === 'SUNG');
  const songsByTab = new Map();
  for (const p of sungRows) {
    const key = String(p.tab_number || '').trim().toUpperCase();
    if (key) songsByTab.set(key, (songsByTab.get(key) || 0) + 1);
  }

  const current = (rows || []).find(x => x.status === 'PLAYING') || null;
  const pending = (rows || []).filter(x => x.status === 'PENDING');

  // Conta também a música em andamento e os pedidos anteriores da mesma comanda.
  // Assim, se a pessoa enviar duas músicas antes de cantar a primeira, apenas
  // a primeira recebe prioridade de estreante; a segunda entra no rodízio normal.
  const projectedByTab = new Map();
  const currentTabKey = String(current?.tab_number || '').trim().toUpperCase();
  if (currentTabKey) projectedByTab.set(currentTabKey, 1);
  const pendingInArrivalOrder = pending.slice().sort((a, b) =>
    new Date(a.created_at || 0) - new Date(b.created_at || 0) ||
    String(a.id).localeCompare(String(b.id))
  );
  for (const p of pendingInArrivalOrder) {
    const key = String(p.tab_number || '').trim().toUpperCase();
    const alreadyAhead = key ? Number(projectedByTab.get(key) || 0) : 0;
    const sungCount = key ? Number(songsByTab.get(key) || 0) : 0;
    p._songsSung = sungCount;
    p._priorityCount = sungCount + alreadyAhead;
    if (key) projectedByTab.set(key, alreadyAhead + 1);
  }

  // As duas primeiras posições seguem a ordem de chegada, mas já respeitam
  // o rodízio de mesas. A partir da terceira posição entram as prioridades
  // por comanda e os ajustes manuais.
  const arrivalOrder = pendingInArrivalOrder;
  const hasManualPosition = p =>
    (p.manual_position !== null && p.manual_position !== undefined) ||
    (p.manual_rank !== null && p.manual_rank !== undefined);

  const compareTableKeys = (a, b) => {
    if (a === '__SEM_MESA__') return 1;
    if (b === '__SEM_MESA__') return -1;
    const an = Number(a), bn = Number(b);
    if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn;
    return a.localeCompare(b, 'pt-BR', { numeric: true });
  };

  const tableKeyFor = p => p.table_number === null || p.table_number === undefined
    ? '__SEM_MESA__'
    : String(p.table_number);

  const allTableQueues = new Map();
  for (const p of arrivalOrder) {
    const tableKey = tableKeyFor(p);
    if (!allTableQueues.has(tableKey)) allTableQueues.set(tableKey, []);
    allTableQueues.get(tableKey).push(p);
  }
  for (const items of allTableQueues.values()) {
    items.sort((a, b) =>
      new Date(a.created_at || 0) - new Date(b.created_at || 0) ||
      String(a.id).localeCompare(String(b.id))
    );
  }

  const allTableKeys = [...allTableQueues.keys()].sort(compareTableKeys);
  const lastTable = Number(state?.last_sung_table_number);
  const hasLastTable = Number.isFinite(lastTable);
  const cyclicTableKeys = hasLastTable
    ? [
        ...allTableKeys.filter(key => key !== '__SEM_MESA__' && Number(key) > lastTable),
        ...allTableKeys.filter(key => key !== '__SEM_MESA__' && Number(key) <= lastTable),
        ...allTableKeys.filter(key => key === '__SEM_MESA__')
      ]
    : allTableKeys;

  // As duas primeiras músicas não recebem prioridade por quantidade cantada,
  // tempo de espera ou ajuste manual. Ainda assim, alternam entre mesas.
  const protectedFirstTwo = [];
  while (protectedFirstTwo.length < 2) {
    let addedInPass = false;
    for (const tableKey of cyclicTableKeys) {
      const items = allTableQueues.get(tableKey);
      if (!items || !items.length) continue;
      const item = items.shift();
      if (item) {
        protectedFirstTwo.push(item);
        addedInPass = true;
      }
      if (protectedFirstTwo.length >= 2) break;
    }
    if (!addedInPass) break;
  }

  const protectedIds = new Set(protectedFirstTwo.map(p => p.id));
  const remaining = arrivalOrder.filter(p => !protectedIds.has(p.id));
  const manualAll = pending.filter(hasManualPosition);
  const manualIds = new Set(manualAll.map(x => x.id));
  const manual = remaining.filter(hasManualPosition).sort((a, b) =>
    Number(a.manual_position ?? (Number(a.manual_rank) / 1000)) -
    Number(b.manual_position ?? (Number(b.manual_rank) / 1000)) ||
    Number(a.manual_rank || 0) - Number(b.manual_rank || 0) ||
    new Date(a.created_at || 0) - new Date(b.created_at || 0)
  );
  const auto = remaining.filter(x => !hasManualPosition(x));
  const nowMs = Date.now();
  const WAIT_PRIORITY_MINUTES = 45;

  for (const p of auto) {
    const createdMs = new Date(p.created_at || nowMs).getTime();
    p._waitMinutes = Number.isFinite(createdMs)
      ? Math.max(0, Math.floor((nowMs - createdMs) / 60000))
      : 0;
    p._waitPriority = p._waitMinutes >= WAIT_PRIORITY_MINUTES;
  }

  // A prioridade é calculada pela COMANDA. Dentro da mesa, a comanda que
  // ainda não cantou vem primeiro; entre as que já cantaram, vale a chegada.
  const tableQueues = new Map();
  for (const p of auto) {
    const tableKey = tableKeyFor(p);
    if (!tableQueues.has(tableKey)) tableQueues.set(tableKey, []);
    tableQueues.get(tableKey).push(p);
  }

  const compareWithinTable = (a, b) => {
    const aFirstSong = Number(a._priorityCount || 0) === 0;
    const bFirstSong = Number(b._priorityCount || 0) === 0;
    if (aFirstSong !== bFirstSong) return aFirstSong ? -1 : 1;
    if (a._waitPriority !== b._waitPriority) return a._waitPriority ? -1 : 1;
    if (a._waitPriority && b._waitPriority && a._waitMinutes !== b._waitMinutes) {
      return b._waitMinutes - a._waitMinutes;
    }
    return new Date(a.created_at || 0) - new Date(b.created_at || 0) ||
      String(a.id).localeCompare(String(b.id));
  };
  for (const items of tableQueues.values()) items.sort(compareWithinTable);

  // Depois das duas primeiras músicas, o rodízio continua na mesa seguinte
  // à última mesa escolhida. Cada mesa fornece uma música por rodada.
  const lastProtectedTable = protectedFirstTwo.length
    ? tableKeyFor(protectedFirstTwo[protectedFirstTwo.length - 1])
    : null;
  let remainingTableOrder = cyclicTableKeys.slice();
  if (lastProtectedTable !== null) {
    const lastIndex = remainingTableOrder.indexOf(lastProtectedTable);
    if (lastIndex >= 0) {
      remainingTableOrder = [
        ...remainingTableOrder.slice(lastIndex + 1),
        ...remainingTableOrder.slice(0, lastIndex + 1)
      ];
    }
  }
  remainingTableOrder = remainingTableOrder.filter(key => tableQueues.has(key));

  const roundRobin = [];
  while (true) {
    let addedInRound = false;
    for (const tableKey of remainingTableOrder) {
      const items = tableQueues.get(tableKey);
      if (!items || !items.length) continue;
      const item = items.shift();
      if (item) {
        roundRobin.push(item);
        addedInRound = true;
      }
    }
    if (!addedInRound) break;
  }

  const prioritizedOrder = [...protectedFirstTwo, ...roundRobin];

  // Ajustes manuais continuam disponíveis, mas nunca podem alterar as duas
  // primeiras posições. São aplicados somente a partir da terceira posição.
  const mergedOrder = prioritizedOrder.slice();
  for (const p of manual) {
    const rawPosition = p.manual_position ?? (Number(p.manual_rank) / 1000);
    const desired = Number(rawPosition);
    const requestedIndex = (Number.isFinite(desired) ? desired : 3) - 1;
    const minimumIndex = Math.min(2, mergedOrder.length);
    const index = Math.max(minimumIndex, Math.min(mergedOrder.length, requestedIndex));
    mergedOrder.splice(index, 0, p);
  }

  const ordered = mergedOrder.map((p, index) => {
    const key = String(p.tab_number || '').trim().toUpperCase();
    const count = key ? Number(songsByTab.get(key) || 0) : 0;
    return {
      ...p,
      position: index + 1,
      round: manualIds.has(p.id) ? 'Manual' : 'Rodízio por mesa/comanda',
      history_count: count,
      wait_minutes: Number(p._waitMinutes || 0),
      wait_priority: Boolean(p._waitPriority),
      first_song_priority: Boolean(key) && Number(p._priorityCount ?? count) === 0 && index >= 2 && !manualIds.has(p.id),
      participants: (participantMap.get(p.id) || []).map(m => m.name)
    };
  });
  const last = sungRows.sort((a, b) => new Date(b.sung_at || b.created_at) - new Date(a.sung_at || a.created_at))[0] || null;
  const clean = p => p ? ({ id: p.id, table_number: p.table_number, tab_number: p.tab_number, p1: p.p1, p2: p.p2, p3: p.p3, song: p.song, status: p.status, created_at: p.created_at, started_at: p.started_at, sung_at: p.sung_at, hide_on_screen: Boolean(p.hide_on_screen), wait_minutes: Number(p.wait_minutes || 0), wait_priority: Boolean(p.wait_priority), history_count: Number(p.history_count || 0), first_song_priority: Boolean(p.first_song_priority) }) : null;
  const sung = sungRows
    .slice()
    .sort((a, b) => new Date(b.sung_at || b.created_at) - new Date(a.sung_at || a.created_at))
    .map(clean);
  return { current: clean(current), last: clean(last), queue: ordered, sung, manualMode: Boolean(state?.manual_mode), manualCount: manual.length, automaticActive: true };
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

async function screenStatus() {
  const [thanksSetting, thanksEvents, latest, awardsState, specialWelcomeState] = await Promise.all([
    db().from('settings').select('value').eq('key', 'screen_thanks_active').maybeSingle(),
    upcomingCalendarEvents(true, 3),
    latestEvent(),
    getScreenAwardsState(),
    getSpecialWelcomeState()
  ]);
  if (thanksSetting.error) throw thanksSetting.error;
  const thanksActive = thanksSetting.data?.value === true;
  // FINISHED significa que a noite foi encerrada. CLOSED apenas fecha inscrições;
  // nesse caso o telão continua mostrando a noite em andamento.
  const event = latest && latest.status !== 'FINISHED' ? latest : null;
  if (!event) {
    const upcomingEvents = await upcomingCalendarEvents(Boolean(latest && latest.status === 'FINISHED'), 3);
    return { ok: true, event: null, eventId: null, capacity: 0, available: 0, queueCount: 0, current: null, last: null, next: null, queue: [], raffle: null, awards: awardsState, specialWelcome: specialWelcomeState, welcome: false, thanksActive, thanksEvents, showUpcoming: true, upcomingEvents };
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
  if (raffle && (raffle.status === 'RUNNING' || Date.now() - new Date(raffle.created_at).getTime() < Math.max(120000, Number(raffle.requested_winners || 1) * 6500 + 20000))) {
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
    awards: awardsState,
    specialWelcome: specialWelcomeState,
    thanksActive,
    thanksEvents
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
    const { data, error } = await db().rpc('bj_queue_pin_position', { p_event_id: event.id, p_presentation_id: presentationId, p_position: position, p_actor: admin.display_name });
    if (error) throw error; return { ok: true, ...(await adminQueue(event)), result: data };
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
    if (error) throw error; return { ok: true, ...(await adminQueue(event)), result: data };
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
    if (next) {
      const { error: startError } = await db().rpc('bj_presentation_action', {
        p_action: 'START',
        p_presentation_id: next.id,
        p_actor: admin.display_name
      });
      if (startError) throw startError;
      startedNext = true;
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
    const q = await adminQueue(event);
    if (!q.queue.some(x => x.id === text(body.id))) throw new Error('Apresentação não encontrada na fila.');
    const requestedPosition = Number(body.position);
    if (!Number.isInteger(requestedPosition) || requestedPosition < 1) throw new Error('Informe uma posição válida.');
    const { error } = await db().rpc('bj_queue_pin_position', { p_event_id: event.id, p_presentation_id: text(body.id), p_position: requestedPosition, p_actor: admin.display_name });
    if (error) throw error; return { ok: true, ...(await adminQueue(event)) };
  }
  if (action === 'admin.presentation.action') {
    const op = String(body.operation || '').toUpperCase();
    if (!['START', 'SUNG', 'CANCEL'].includes(op)) throw new Error('Operação inválida.');
    if (op === 'CANCEL' && body.confirmed !== true) throw new Error('Confirme o cancelamento.');
    const { data, error } = await db().rpc('bj_presentation_action', { p_action: op, p_presentation_id: text(body.id), p_actor: admin.display_name });
    if (error) throw error; const event = await eventForPublic(); return { ok: true, result: data, ...(await adminQueue(event)), dashboard: await dashboard() };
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
  if (action === 'admin.raffle.cancel') {
    const event = await eventForPublic(); if (!event) throw new Error('Não existe evento ativo.');
    const { data, error } = await db().from('raffles').update({ status: 'CANCELLED' }).eq('event_id', event.id).eq('status', 'RUNNING').select('id').single();
    if (error) throw error; await audit(admin.display_name, 'RAFFLE_CANCELLED', { raffle_id: data.id }, event.id); return { ok: true };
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
