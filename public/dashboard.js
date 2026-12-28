import { ColonyMap } from './map.js';

const REFRESH_MS = 1000;
const DYES = ['#f0c22e', '#2bb3b3', '#d65db1', '#f2f2f2', '#ee8130', '#8b6fd8'];
const TASKS = {
  idle: 'Sem tarefa',
  gear: 'Fazendo ferramentas',
  hunt: 'Buscando comida',
  chase: 'Na caça',
  shelter: 'Procurando onde passar a noite',
  wander: 'Explorando por perto',
  travel: 'Em viagem',
  pack_chest: 'Preparando a mudança',
  mine: 'Minerando',
  dig_mine: 'Cavando a escada da mina',
  collect_wood: 'Cortando madeira',
  deposit: 'Guardando no baú',
  haul: 'Levando carga entre bases',
  survey: 'Escolhendo o lugar da base',
  level_yard: 'Aplanando o pátio',
  dig_moat: 'Cavando a vala',
  raise_wall: 'Erguendo o muro',
  raise_roof: 'Fechando o telhado',
  fit_moat: 'Pondo escadas e alçapões na vala',
  flood_moat: 'Levando água para a vala',
  harvest_moat: 'Matando o que caiu na vala',
  scout: 'Procurando árvores',
  keep_watch: 'De guarda no portão',
  outfit: 'Fazendo armadura e espada de ferro',
  inspect: 'Conferindo um baú',
  make: 'Fabricando',
  place: 'Montando a base',
  smelt: 'Usando a fornalha',
  recover: 'Buscando os itens de quem morreu',
};

/** Orders that last until "Parar". */
const ORDERS = {
  guard: 'De guarda',
  bodyguard: 'Protegendo um jogador',
  pvp: 'Atacando quem foi mandado',
};

const $ = id => document.getElementById(id);
const map = new ColonyMap($('map'), showView);
let selected = null;
let terrainSeen = 0;
let autonomous = true;

// ── Server ──────────────────────────────────────────────────────────────────

async function getJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return response.json();
}

/** The answer, or null when it was refused or nobody answered. */
async function ask(url, body) {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

async function post(url, body) {
  return await ask(url, body) !== null;
}

const command = text => post('/api/command', { command: text });

// ── Small DOM helpers ───────────────────────────────────────────────────────

function make(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

/** Reuses the element of each item, so focus and open details survive a refresh. */
function syncList(parent, items, keyOf, create, update) {
  const existing = new Map([...parent.children].map(child => [child.dataset.key, child]));
  items.forEach((item, index) => {
    const key = keyOf(item);
    let element = existing.get(key);
    if (!element) {
      element = create(item);
      element.dataset.key = key;
    }
    existing.delete(key);
    if (parent.children[index] !== element) parent.insertBefore(element, parent.children[index] ?? null);
    update(element, item);
  });
  for (const gone of existing.values()) gone.remove();
}

const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
const place = position => `${Math.floor(position.x)}, ${Math.floor(position.z)}`;

// ── Colony ──────────────────────────────────────────────────────────────────

const TRADES = { food: 'comida', stone: 'pedra', wood: 'madeira' };

function baseTitle({ label, trade }) {
  if (!trade) return 'Principal';
  return `Posto ${label.replace(/^outpost-/, '')}, ${TRADES[trade]}`;
}

function showClock({ timeOfDay, bots }) {
  const online = bots.filter(bot => bot.connected).length;
  const count = `${online} de ${bots.length} bots`;
  if (timeOfDay === null) return setText($('clock'), bots.length ? count : 'Esperando os bots entrarem');
  const minutes = Math.floor(((timeOfDay / 1000 + 6) % 24) * 60);
  const hour = String(Math.floor(minutes / 60)).padStart(2, '0');
  const minute = String(minutes % 60).padStart(2, '0');
  setText($('clock'), `${hour}:${minute} no jogo, ${count}`);
}

function doing(bot) {
  if (!bot.connected) return 'Desconectado';
  if (bot.health <= 0) return 'Morreu, renascendo';
  const order = ORDERS[bot.mode.split(/[:+]/)[0]];
  if (bot.paused && order) return order;
  if (bot.paused || !autonomous) return bot.taskStatus === 'running' ? 'Terminando a tarefa' : 'Fora do automático';
  if (bot.mode === 'sheltered') return 'Abrigado da noite';
  return TASKS[bot.task] ?? 'Decidindo o que fazer';
}

function createBase() {
  const section = make('section', 'base');
  section.append(make('h2'), make('p'), make('div'));
  return section;
}

function updateBase(section, base) {
  const [title, summary, list] = section.children;
  section.style.setProperty('--dye', base.color);
  setText(title, base.title);
  const chests = base.chests.length ? plural(base.chests.length, 'baú', 'baús') : 'ainda sem baú';
  const people = base.bots.length ? plural(base.bots.length, 'bot', 'bots') : 'Ninguém mora aqui agora';
  const missing = base.deliveriesToGrow;
  let growth = '';
  if (missing > 0) growth = `. ${missing === 1 ? 'Falta 1 entrega' : `Faltam ${missing} entregas`} para mais um bot`;
  if (missing === 0) growth = '. Bot novo a caminho';
  setText(summary, base.reached ? `${people}, ${chests}${growth}` : 'Grupo a caminho para fundar');
  syncList(list, base.bots, bot => bot.id, createBot, updateBot);
}

function createMeter(label, className) {
  const wrap = make('span', '', label);
  const meter = make('meter', className);
  meter.max = 20;
  meter.setAttribute('aria-label', label);
  wrap.append(meter);
  return wrap;
}

function createBot(bot) {
  const row = make('div', 'bot');
  const head = make('button');
  head.type = 'button';
  const meters = make('span', 'meters');
  meters.append(createMeter('Vida', 'life'), createMeter('Comida', 'food'));
  head.append(make('span', 'name', bot.username), make('span', 'doing'), meters);
  head.addEventListener('click', () => {
    selected = selected === bot.id ? null : bot.id;
    if (selected && row.bot.position) map.lookAt(row.bot.position);
    void refresh();
  });

  const detail = make('div', 'detail');
  const actions = make('div');
  const act = (label, run) => {
    const button = make('button', '', label);
    button.type = 'button';
    button.addEventListener('click', async () => { await run(); await refresh(); });
    actions.append(button);
    return button;
  };
  act('Ver em 3D', () => watch(row.bot));
  row.toggle = act('', () => post('/api/orch', { action: row.bot.paused ? 'resume_bot' : 'pause_bot', botId: bot.id }));
  act('Cortar madeira', () => command(`@${bot.username} collect oak_log 8`));
  act('Explorar', () => command(`@${bot.username} explore auto`));
  act('Comer', () => command(`@${bot.username} eat`));
  act('Parar', () => command(`@${bot.username} stop`));
  detail.append(make('p'), make('p'), actions);
  row.append(head, detail);
  return row;
}

function updateBot(row, bot) {
  row.bot = bot;
  row.classList.toggle('offline', !bot.connected);
  const [head, detail] = row.children;
  setText(head.querySelector('.doing'), doing(bot));
  head.querySelector('.life').value = bot.health;
  head.querySelector('.food').value = bot.food;
  head.setAttribute('aria-expanded', String(bot.id === selected));
  detail.hidden = bot.id !== selected;
  if (detail.hidden) return;
  const items = bot.inventory.map(item => `${item.count} ${item.name.replaceAll('_', ' ')}`).join(', ');
  setText(detail.children[0], bot.position ? `Em ${place(bot.position)}` : 'Sem posição');
  setText(detail.children[1], items ? `Carrega ${items}` : 'Não carrega nada');
  setText(row.toggle, bot.paused ? 'Voltar ao automático' : 'Pausar por 5 min');
}

// ── 3D view ─────────────────────────────────────────────────────────────────

/** Which bot is on screen in 3D, and from where. */
let watching = null;

async function watch(bot, mode = 'eyes') {
  watching = { id: bot.id, name: bot.username, mode, connected: true };
  $('view').hidden = false;
  setText($('view-name'), bot.username);
  $('view-eyes').setAttribute('aria-pressed', String(mode === 'eyes'));
  $('view-around').setAttribute('aria-pressed', String(mode === 'around'));
  setText($('view-status'), 'Abrindo a visão…');
  const current = watching;
  try {
    const response = await fetch('/api/view', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ botId: bot.id }),
    });
    if (!response.ok) throw new Error(String(response.status));
    const { port } = await response.json();
    if (watching !== current) return; // closed or changed meanwhile
    // The address only changes from one bot or mode to another, and a new camera is wanted anyway
    $('view-frame').src = `http://${location.hostname}:${port}/${mode}/?${Date.now()}`;
    setText($('view-status'), 'O terreno leva uns 10 segundos para aparecer.');
    setTimeout(() => {
      if (watching !== current || !current.connected) return;
      setText($('view-status'), mode === 'around' ? 'Arraste para girar. "De fora" de novo volta a câmera para o bot.' : '');
    }, 12_000);
  } catch (error) {
    console.error(error);
    if (watching === current) setText($('view-status'), 'Não abriu. O bot pode ter saído do servidor.');
  }
}

function stopWatching() {
  watching = null;
  $('view').hidden = true;
  $('view-frame').src = 'about:blank';
}

/** The view ends when the bot leaves the server, and comes back with it. */
function reviewWatching(bots) {
  const bot = watching && bots.find(b => b.id === watching.id);
  if (!bot || bot.connected === watching.connected) return;
  watching.connected = bot.connected;
  if (bot.connected) void watch(bot, watching.mode);
  else setText($('view-status'), 'O bot saiu do servidor. A visão volta com ele.');
}

// ── Hunt ────────────────────────────────────────────────────────────────────

function huntText(name, { hunt, sightings }) {
  const seen = sightings.find(sighting => sighting.target === name);
  if (hunt?.target === name) {
    const hunters = plural(hunt.hunters.length, 'bot', 'bots');
    return hunt.striking ? `${hunters} atacando` : `${hunters} fechando o cerco`;
  }
  return seen ? `Visto em ${place(seen.position)} há ${seen.secondsAgo} s` : 'Fora de vista';
}

function createTarget(name) {
  const item = make('li');
  const unmark = make('button', '', 'Desmarcar');
  unmark.type = 'button';
  unmark.addEventListener('click', async () => {
    const unmarked = await post('/api/orch', { action: 'unmark_target', username: name });
    if (unmarked) setText($('mark-result'), `${name} desmarcado.`);
    await refresh();
  });
  item.append(make('b', '', name), make('p'), unmark);
  return item;
}

// ── Refresh ─────────────────────────────────────────────────────────────────

function show(colony) {
  autonomous = colony.autonomous;
  const bots = [...colony.bots].sort((a, b) => a.username.localeCompare(b.username, undefined, { numeric: true }));
  const bases = colony.bases.map((base, index) => ({
    ...base,
    title: baseTitle(base),
    color: DYES[index % DYES.length],
    bots: bots.filter(bot => bot.base === base.label),
  }));
  const colorOf = bot => bases.find(base => base.label === bot.base)?.color ?? '#fff';

  showClock(colony);
  reviewWatching(bots);
  setText($('toggle-colony'), autonomous ? 'Pausar colônia' : 'Retomar colônia');
  syncList($('bases'), bases, base => base.label, createBase, updateBase);
  syncList($('targets'), colony.targets, name => name, createTarget,
    (item, name) => setText(item.children[1], huntText(name, colony)));

  map.update({
    bases,
    night: colony.timeOfDay >= 12300 && colony.timeOfDay < 23600,
    hunt: colony.hunt,
    bots: bots.filter(bot => bot.position).map(bot => ({
      key: bot.id,
      name: bot.username,
      short: bot.username.match(/\d+$/)?.[0] ?? bot.username,
      position: bot.position,
      connected: bot.connected,
      color: colorOf(bot),
      selected: bot.id === selected,
    })),
    targets: colony.sightings.map(({ target, position }) => ({ key: `target:${target}`, name: target, position })),
  });
}

function showLog(entries) {
  const list = $('log');
  const atEnd = list.scrollTop + list.clientHeight >= list.scrollHeight - 20;
  list.replaceChildren(...entries.map(entry => {
    const line = make('li', entry.level);
    line.append(make('time', '', new Date(entry.time).toLocaleTimeString('pt-BR')), entry.text);
    return line;
  }));
  if (atEnd) list.scrollTop = list.scrollHeight;
}

function showView() {
  $('fit').hidden = map.following;
  const blocks = [8, 16, 32, 64, 128, 256].find(size => size * map.zoom >= 56) ?? 256;
  const [bar, text] = $('scale').children;
  bar.style.width = `${blocks * map.zoom}px`;
  setText(text, `${blocks} blocos`);
}

async function refresh() {
  try {
    const colony = await getJson('/api/orch');
    // The program was down and came back: its map starts over
    if (!$('offline').hidden) {
      terrainSeen = 0;
      map.clearTerrain();
    }
    $('offline').hidden = true;
    if (!colony.available) return;
    show(colony);
    const { cells, cellSize } = await getJson(`/api/map?from=${terrainSeen}`);
    terrainSeen += cells.length;
    map.addTerrain(cells, cellSize);
    $('map-empty').hidden = terrainSeen > 0;
    if ($('console').open) showLog(await getJson('/api/log?n=120'));
  } catch (error) {
    console.error(error);
    $('offline').hidden = false;
  }
}

let refreshing = false;
async function tick() {
  if (refreshing) return;
  refreshing = true;
  await refresh();
  refreshing = false;
}

// ── Controls ────────────────────────────────────────────────────────────────

$('zoom-in').addEventListener('click', () => map.zoomBy(1.4));
$('zoom-out').addEventListener('click', () => map.zoomBy(1 / 1.4));
$('fit').addEventListener('click', () => map.followAll());
$('view-eyes').addEventListener('click', () => watch({ id: watching.id, username: watching.name }, 'eyes'));
$('view-around').addEventListener('click', () => watch({ id: watching.id, username: watching.name }, 'around'));
$('view-close').addEventListener('click', stopWatching);
$('console').addEventListener('toggle', () => void refresh());

$('toggle-colony').addEventListener('click', async () => {
  await post('/api/orch', { action: autonomous ? 'pause_all' : 'resume_all' });
  await refresh();
});

$('mark').addEventListener('submit', async event => {
  event.preventDefault();
  const username = $('target-name').value.trim();
  const marked = await post('/api/orch', { action: 'mark_target', username });
  setText($('mark-result'), marked
    ? `${username} marcado. A caça começa quando um bot vir o jogador de dia.`
    : 'Não marcado. Use o nome exato de um jogador que não seja bot da colônia.');
  if (marked) $('target-name').value = '';
  await refresh();
});

const PLACED = {
  first: 'Combinado: a base vai ser em',
  next: 'Combinado: a próxima base vai ser em',
  taken: 'Já tem uma base perto demais de',
};

$('place').addEventListener('submit', async event => {
  event.preventDefault();
  const [x, z] = [$('place-x').valueAsNumber, $('place-z').valueAsNumber];
  const answer = await ask('/api/orch', { action: 'choose_base', x, z });
  setText($('place-result'), answer
    ? `${PLACED[answer.chosenFor]} ${x}, ${z}.`
    : 'Não enviado. Confira se o programa dos bots está rodando.');
  await refresh();
});

$('command').addEventListener('submit', async event => {
  event.preventDefault();
  const text = $('command-text').value.trim();
  const sent = await command(text);
  setText($('command-result'), sent ? `Enviado: ${text}` : 'Não enviado. Confira se o programa dos bots está rodando.');
  if (sent) $('command-text').value = '';
});

void tick();
setInterval(tick, REFRESH_MS);
