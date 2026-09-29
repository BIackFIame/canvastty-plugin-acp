// The ACP conversations canvas app (bundled to app/acp.js). It runs in CanvasTTY's sandboxed plugin frame (buttons
// only, no forms), talks only to this plugin's own service, and renders every string as text. Keys are written with
// host.secrets.set and never read back here.
import { MAX_ITEMS, trimItems, type AgentView, type DiffView, type Item, type ServiceState, type SessionEvent, type SessionView } from '../shared/view.ts';

interface PluginHost {
  onContext(listener: (context: { appearance: { locale: string } }) => void): void;
  secrets: { set(key: string, value: string): Promise<void>; delete(key: string): Promise<void> };
  service: {
    request(serviceId: string, method: string, params?: unknown): Promise<unknown>;
    onEvent(listener: (event: { serviceId: string; event: string; data: unknown }) => void): void;
  };
}
const host = (window as unknown as { CanvasTTYPlugin: PluginHost }).CanvasTTYPlugin;
const SERVICE = 'acp';
const CUSTOM = 'custom';

const STRINGS = {
  en: {
    title: 'ACP conversations', lead: 'Talk to ACP agents installed on this computer. The agent runs in its own folder as its own process; CanvasTTY never installs an agent and never starts a sign-in.',
    newConversation: 'New conversation', agent: 'Agent', other: 'Other: your ACP command', command: 'Command (full path, then arguments)', folder: 'Project folder (full path)',
    account: 'Account', own: 'Its own sign-in', key: (name: string) => `API key saved here (${name})`, start: 'Start', noAgents: 'No ACP agent found on PATH (kimi, cursor-agent, gemini, qwen, opencode, claude-agent-acp, codex-acp). Use "Other" for another ACP command.',
    base: 'Base protection: block sudo, pipe-to-shell, download-and-run, disk commands, fork bombs, writes or deletes outside the project folder, deletes or moves of a path it cannot resolve, and access to CanvasTTY\'s own tokens and secrets, before you are asked.',
    profile: 'profile: agent\'s own config', profileHint: 'CanvasTTY\'s launch profiles and hooks do not reach an ACP agent: it follows its own permission settings. Its permission requests come here (allow or reject once), after base protection.',
    keys: 'Keys', keysLead: 'Saved encrypted in this plugin, passed only to that agent as its variable, and masked everywhere. They are never shown again.', save: 'Save', remove: 'Remove', saved: 'saved', notSaved: 'none',
    model: 'Model', noModels: 'The agent offers no model choice', confirm: 'Confirm', confirmLine: (agent: string, account: string, model: string) => `${agent} · ${account} · ${model}`,
    agentDefault: 'agent default', confirmed: 'Confirmed', confirmFirst: 'Confirm the agent, account and model before the first prompt.',
    prompt: 'Message', send: 'Send', cancelTurn: 'Cancel turn', close: 'Close conversation',
    you: 'You', plan: 'Plan', allowOnce: 'Allow once', rejectOnce: 'Reject once', waiting: 'Waiting for your answer',
    states: { allowed: 'Allowed once', rejected: 'Rejected', blocked: 'Blocked by base protection', expired: 'No longer waiting' } as Record<string, string>,
    phases: { starting: 'Connecting', idle: 'Ready', running: 'Working', done: 'Answered', failed: 'Stopped', closed: 'Closed' } as Record<string, string>,
    stops: { end_turn: 'complete', max_tokens: 'response limit', max_turn_requests: 'action limit', refusal: 'declined', cancelled: 'cancelled' } as Record<string, string>
  },
  ru: {
    title: 'Диалоги ACP', lead: 'Разговор с агентами ACP, установленными на этом компьютере. Агент работает в своей папке отдельным процессом; CanvasTTY не устанавливает агентов и не начинает вход в аккаунт.',
    newConversation: 'Новый диалог', agent: 'Агент', other: 'Другое: своя команда ACP', command: 'Команда (полный путь, затем аргументы)', folder: 'Папка проекта (полный путь)',
    account: 'Аккаунт', own: 'Собственный вход агента', key: (name: string) => `Ключ API, сохранённый здесь (${name})`, start: 'Начать', noAgents: 'В PATH нет агентов ACP (kimi, cursor-agent, gemini, qwen, opencode, claude-agent-acp, codex-acp). Для другой команды ACP выберите «Другое».',
    base: 'Базовая защита: sudo, передача скачанного в оболочку, скачать-и-запустить, команды для дисков, fork-бомбы, запись и удаление вне папки проекта, удаление или перенос пути, который нельзя определить, и доступ к собственным токенам и секретам CanvasTTY блокируются до вопроса вам.',
    profile: 'профиль: собственная настройка агента', profileHint: 'Профили запуска и хуки CanvasTTY не действуют на агента ACP: он следует своим настройкам разрешений. Его запросы разрешений приходят сюда (разрешить или отклонить один раз), после базовой защиты.',
    keys: 'Ключи', keysLead: 'Хранятся зашифрованными в этом плагине, передаются только своему агенту в его переменной и везде маскируются. Повторно не показываются.', save: 'Сохранить', remove: 'Удалить', saved: 'сохранён', notSaved: 'нет',
    model: 'Модель', noModels: 'Агент не предлагает выбор модели', confirm: 'Подтвердить', confirmLine: (agent: string, account: string, model: string) => `${agent} · ${account} · ${model}`,
    agentDefault: 'модель агента по умолчанию', confirmed: 'Подтверждено', confirmFirst: 'Перед первым сообщением подтвердите агента, аккаунт и модель.',
    prompt: 'Сообщение', send: 'Отправить', cancelTurn: 'Остановить ход', close: 'Закрыть диалог',
    you: 'Вы', plan: 'План', allowOnce: 'Разрешить один раз', rejectOnce: 'Отклонить один раз', waiting: 'Ждёт вашего ответа',
    states: { allowed: 'Разрешено один раз', rejected: 'Отклонено', blocked: 'Заблокировано базовой защитой', expired: 'Больше не ждёт' } as Record<string, string>,
    phases: { starting: 'Подключение', idle: 'Готов', running: 'Работает', done: 'Ответил', failed: 'Остановлен', closed: 'Закрыт' } as Record<string, string>,
    stops: { end_turn: 'готово', max_tokens: 'лимит ответа', max_turn_requests: 'лимит действий', refusal: 'отказ', cancelled: 'остановлен' } as Record<string, string>
  }
};

let t = STRINGS.en;
let state: ServiceState | null = null;
const sessions = new Map<string, SessionView>();
let current: string | null = null;
const draft = { agentId: '', command: '', cwd: '', account: 'own' as 'own' | 'key' };
const prompts = new Map<string, string>();
/** Bumped by every session event; a snapshot requested before an event must not undo it. */
let clock = 0;
const lastEvent = new Map<string, number>();
const removedAt = new Map<string, number>();

const root = document.querySelector('#app')!;
const status = document.querySelector('#status')!;
const say = (message: string, error = false): void => { status.textContent = message; status.classList.toggle('error', error); };
const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
const request = (method: string, params?: unknown): Promise<unknown> => host.service.request(SERVICE, method, params);

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { dataset?: Record<string, string> } = {}, ...children: Array<Node | string | null>): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  const { dataset, ...rest } = props;
  Object.assign(node, rest);
  if (dataset) Object.assign(node.dataset, dataset);
  for (const child of children) if (child !== null) node.append(child);
  return node;
}
const button = (text: string, onclick: () => void, name = '', disabled = false): HTMLButtonElement => el('button', { type: 'button', textContent: text, onclick, name, disabled });
async function act(action: () => Promise<unknown>, done = ''): Promise<void> {
  try { await action(); if (done) say(done); else say(''); } catch (error) { say(errorText(error), true); }
}

// ----- data -----

/** Takes a session snapshot unless the page already has a newer revision or saw it removed since `asked`. */
function adopt(view: SessionView, asked: number): void {
  if ((removedAt.get(view.id) ?? -1) >= asked) return;
  const known = sessions.get(view.id);
  if (!known || view.rev >= known.rev) sessions.set(view.id, view);
}

async function refresh(): Promise<void> {
  const asked = clock;
  state = await request('state') as ServiceState;
  const listed = new Set(state.sessions.map(view => view.id));
  for (const view of state.sessions) adopt(view, asked);
  // Conversations gone from the service are dropped, unless an event about them arrived after the request.
  for (const id of [...sessions.keys()]) if (!listed.has(id) && (lastEvent.get(id) ?? -1) < asked) sessions.delete(id);
  if (!draft.agentId) draft.agentId = state.agents.find(agent => agent.path)?.id ?? CUSTOM;
  if (current && !sessions.has(current)) current = null;
  render();
}

host.service.onEvent(({ serviceId, event, data }) => {
  if (serviceId !== SERVICE || event !== 'session') return;
  const { session, items, removed } = data as SessionEvent;
  lastEvent.set(session.id, ++clock);
  if (removed) { removedAt.set(session.id, clock); sessions.delete(session.id); if (current === session.id) current = null; render(); return; }
  const known = sessions.get(session.id);
  if (known && session.rev <= known.rev) return;
  if (!known || session.rev !== known.rev + 1) {
    // Missed an event (or a conversation started elsewhere): take the whole conversation once.
    const asked = clock;
    void request('session', { sessionId: session.id }).then(view => { adopt(view as SessionView, asked); render(); }).catch(() => undefined);
    return;
  }
  const next: SessionView = { ...known, ...session, items: known.items };
  for (const item of items) {
    const index = next.items.findIndex(existing => existing.id === item.id);
    if (index >= 0) next.items[index] = item; else next.items.push(item);
  }
  trimItems(next.items, MAX_ITEMS);
  sessions.set(session.id, next);
  if (current === session.id) renderConversation(next, items); else renderTabs();
});

// ----- render -----

function render(): void {
  root.replaceChildren(
    el('h1', { textContent: t.title }),
    el('nav', { className: 'tabs' }, ...[...sessions.values()].map(tab), button(`+ ${t.newConversation}`, () => { current = null; render(); }, 'new')),
    current && sessions.has(current) ? conversation(sessions.get(current)!) : startPanel()
  );
}
function renderTabs(): void {
  const nav = root.querySelector('.tabs');
  nav?.replaceWith(el('nav', { className: 'tabs' }, ...[...sessions.values()].map(tab), button(`+ ${t.newConversation}`, () => { current = null; render(); }, 'new')));
}
function tab(view: SessionView): HTMLButtonElement {
  const node = button(`${view.agentName} · ${t.phases[view.phase] ?? view.phase}`, () => { current = view.id; render(); }, 'tab');
  node.classList.toggle('tab--current', view.id === current);
  return node;
}

function startPanel(): HTMLElement {
  if (!state) return el('p', { className: 'muted', textContent: '…' });
  const installed = state.agents.filter(agent => agent.path);
  const agentSelect = el('select', { name: 'agent' },
    ...installed.map(agent => el('option', { value: agent.id, textContent: agent.name, selected: agent.id === draft.agentId })),
    el('option', { value: CUSTOM, textContent: t.other, selected: draft.agentId === CUSTOM }));
  agentSelect.onchange = () => { draft.agentId = agentSelect.value; draft.account = 'own'; render(); };
  const spec: AgentView | undefined = state.agents.find(agent => agent.id === draft.agentId);
  const command = el('input', { name: 'command', value: draft.command, placeholder: '/usr/local/bin/my-agent acp' });
  command.oninput = () => { draft.command = command.value; };
  const cwd = el('input', { name: 'cwd', value: draft.cwd, placeholder: '/Users/me/project' });
  cwd.oninput = () => { draft.cwd = cwd.value; };
  const account = el('select', { name: 'account' },
    el('option', { value: 'own', textContent: t.own, selected: draft.account === 'own' }),
    ...(spec?.keyEnv ? [el('option', { value: 'key', textContent: t.key(spec.keyEnv), selected: draft.account === 'key', disabled: !spec.hasKey })] : []));
  account.onchange = () => { draft.account = account.value === 'key' ? 'key' : 'own'; };
  const base = el('input', { type: 'checkbox', name: 'base', checked: state.baseProtection });
  base.onchange = () => void act(async () => { await request('setBaseProtection', { on: base.checked }); await refresh(); });
  return el('section', { className: 'start' },
    el('p', { className: 'muted', textContent: t.lead }),
    installed.length ? null : el('p', { className: 'muted', textContent: t.noAgents }),
    el('div', { className: 'row' },
      el('label', { className: 'field' }, t.agent, agentSelect),
      draft.agentId === CUSTOM ? el('label', { className: 'field field--wide' }, t.command, command) : null),
    el('div', { className: 'row' }, el('label', { className: 'field field--wide' }, t.folder, cwd)),
    el('div', { className: 'row' }, el('label', { className: 'field' }, t.account, account),
      button(t.start, () => void act(async () => {
        const { sessionId } = await request('start', { agentId: draft.agentId, cwd: draft.cwd.trim(), account: draft.account, command: draft.command.trim() }) as { sessionId: string };
        lastEvent.set(sessionId, ++clock);
        adopt(await request('session', { sessionId }) as SessionView, clock);
        current = sessionId; render();
      }), 'start')),
    el('label', { className: 'check' }, base, ` ${t.base}`),
    keysPanel(installed.filter(agent => agent.keyEnv)));
}

function keysPanel(agents: AgentView[]): HTMLElement | null {
  if (!agents.length) return null;
  return el('section', { className: 'keys' }, el('h2', { textContent: t.keys }), el('p', { className: 'muted', textContent: t.keysLead }),
    ...agents.map(agent => {
      const input = el('input', { type: 'password', name: `key-${agent.id}`, autocomplete: 'off', placeholder: agent.keyEnv ?? '' });
      return el('div', { className: 'row' }, el('span', { className: 'key-name', textContent: `${agent.name} (${agent.keyEnv}): ${agent.hasKey ? t.saved : t.notSaved}` }), input,
        button(t.save, () => void act(async () => { if (!input.value.trim()) return; await host.secrets.set(`key.${agent.id}`, input.value.trim()); input.value = ''; await refresh(); }, t.saved), `save-${agent.id}`),
        agent.hasKey ? button(t.remove, () => void act(async () => { await host.secrets.delete(`key.${agent.id}`); await refresh(); }), `remove-${agent.id}`) : null);
    }));
}

function conversation(view: SessionView): HTMLElement {
  const section = el('section', { className: 'conversation', dataset: { session: view.id } });
  section.append(el('header', { className: 'meta' }), el('div', { className: 'model' }), el('ol', { className: 'transcript' }), el('div', { className: 'composer' }));
  queueMicrotask(() => renderConversation(view, view.items, true));
  return section;
}

/** Updates the open conversation in place: its header, model row, composer, and only the items that changed. */
function renderConversation(view: SessionView, changed: Item[], all = false): void {
  const section = root.querySelector<HTMLElement>(`.conversation[data-session="${view.id}"]`);
  if (!section) { render(); return; }
  renderTabs();
  const accountText = view.account === 'key' ? t.key('API') : t.own;
  section.querySelector('.meta')!.replaceChildren(
    el('strong', { textContent: view.agentName }), ` · ${view.cwd} · ${accountText} · `,
    el('span', { className: 'profile', title: t.profileHint, textContent: t.profile }), ' · ',
    el('span', { className: `phase phase--${view.phase}`, textContent: `${t.phases[view.phase] ?? view.phase}${view.stopReason ? ` (${t.stops[view.stopReason] ?? view.stopReason})` : ''}` }),
    ...(view.error ? [el('div', { className: 'error', role: 'alert', textContent: view.error })] : []));
  section.querySelector('.model')!.replaceChildren(modelRow(view, accountText));
  const list = section.querySelector('.transcript')!;
  const follow = list.scrollHeight - list.clientHeight - list.scrollTop < 40;
  if (all) list.replaceChildren(...view.items.map(item => itemNode(view, item)));
  else for (const item of changed) {
    const node = itemNode(view, item);
    const existing = list.querySelector(`[data-item="${item.id}"]`);
    if (existing) existing.replaceWith(node); else list.append(node);
  }
  // Items the transcript dropped (the oldest, never a waiting permission) leave the page too.
  const kept = new Set(view.items.map(item => item.id));
  for (const node of [...list.children]) if (!kept.has((node as HTMLElement).dataset.item ?? '')) node.remove();
  if (follow || all) list.scrollTop = list.scrollHeight;
  const composer = section.querySelector('.composer')!;
  if (!composer.childElementCount || all) composer.replaceChildren(...composerNodes(view));
  updateComposer(view, composer as HTMLElement);
}

function modelRow(view: SessionView, accountText: string): HTMLElement {
  const ready = view.phase === 'idle' || view.phase === 'done';
  const chosen = view.effectiveModel ?? '';
  const nameOf = (value: string | null): string => value === null ? t.agentDefault : view.models.find(model => model.value === value)?.name ?? value;
  const row = el('div', { className: 'row' });
  if (view.models.length) {
    const select = el('select', { name: 'model', disabled: !ready }, ...view.models.map(model => el('option', { value: model.value, textContent: model.name, selected: model.value === chosen })));
    select.onchange = () => { if (select.value !== view.effectiveModel) void act(() => request('setModel', { sessionId: view.id, value: select.value })); };
    row.append(el('label', { className: 'field' }, t.model, select));
  } else row.append(el('span', { className: 'muted', textContent: view.phase === 'starting' ? '…' : t.noModels }));
  const line = t.confirmLine(view.agentName, accountText, nameOf(view.effectiveModel));
  if (view.confirmed) row.append(el('span', { className: 'confirmed', textContent: `✓ ${t.confirmed}: ${line}` }));
  else row.append(button(`${t.confirm}: ${line}`, () => void act(() => request('confirm', { sessionId: view.id, model: view.effectiveModel })), 'confirm', !ready));
  return row;
}

function composerNodes(view: SessionView): Node[] {
  const text = el('textarea', { name: 'prompt', rows: 3, maxLength: 65_536, value: prompts.get(view.id) ?? '' });
  text.setAttribute('aria-label', t.prompt);
  text.oninput = () => { prompts.set(view.id, text.value); updateComposer(sessions.get(view.id) ?? view, text.parentElement as HTMLElement); };
  const send = (): void => {
    const live = sessions.get(view.id) ?? view;
    const sent = text.value;
    if (!sent.trim()) return;
    void act(async () => {
      await request('prompt', { sessionId: live.id, text: sent });
      // Clear only what was sent: the person may have started the next message while this one was on its way.
      const field = root.querySelector<HTMLTextAreaElement>(`.conversation[data-session="${live.id}"] textarea`) ?? text;
      if (field.value === sent) field.value = '';
      if (prompts.get(live.id) === sent) prompts.delete(live.id);
      if (field.parentElement) updateComposer(sessions.get(live.id) ?? live, field.parentElement);
    });
  };
  text.onkeydown = event => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); send(); } };
  return [text, el('div', { className: 'row' },
    button(t.send, send, 'send'),
    button(t.cancelTurn, () => void act(() => request('cancel', { sessionId: view.id })), 'cancel'),
    button(t.close, () => void act(async () => { await request('close', { sessionId: view.id }); sessions.delete(view.id); current = null; render(); }), 'close'),
    el('span', { className: 'muted hint' }))];
}
function updateComposer(view: SessionView, composer: HTMLElement): void {
  const ready = (view.phase === 'idle' || view.phase === 'done') && !!view.confirmed;
  const text = composer.querySelector<HTMLTextAreaElement>('textarea');
  const send = composer.querySelector<HTMLButtonElement>('button[name=send]');
  const cancel = composer.querySelector<HTMLButtonElement>('button[name=cancel]');
  if (send) send.disabled = !ready || !text?.value.trim();
  if (cancel) cancel.disabled = view.phase !== 'running';
  const hint = composer.querySelector('.hint');
  if (hint) hint.textContent = !view.confirmed && (view.phase === 'idle' || view.phase === 'done') ? t.confirmFirst : '';
}

function itemNode(view: SessionView, item: Item): HTMLElement {
  const li = el('li', { className: `item item--${item.type}`, dataset: { item: item.id } });
  switch (item.type) {
    case 'user': li.append(el('div', { className: 'who', textContent: t.you }), el('div', { className: 'text', textContent: item.text })); break;
    case 'agent': li.append(el('div', { className: 'who', textContent: view.agentName }), el('div', { className: 'text', textContent: item.text })); break;
    case 'notice': li.classList.add(`item--${item.tone}`); li.textContent = item.text; break;
    case 'plan': li.append(el('div', { className: 'who', textContent: t.plan }), el('ul', {}, ...item.entries.map(entry => el('li', { className: `plan plan--${entry.status}`, textContent: `${entry.status === 'completed' ? '☑' : entry.status === 'in_progress' ? '▶' : '☐'} ${entry.content}` })))); break;
    case 'tool': li.append(el('div', { className: 'tool-head', textContent: `⚙ ${item.title} · ${item.kind} · ${item.status}` }), ...toolBody(item.command, item.locations, item.diffs)); break;
    case 'permission': {
      li.append(el('div', { className: 'tool-head', textContent: `? ${item.title} · ${item.kind}` }), ...toolBody(item.command, item.locations, item.diffs));
      if (item.state === 'pending') {
        li.append(el('div', { className: 'row' }, el('span', { className: 'muted', textContent: t.waiting }),
          item.canAllow ? button(t.allowOnce, () => void act(() => request('answer', { sessionId: view.id, token: item.token, choice: 'allow' })), 'allow-once') : null,
          item.canReject ? button(t.rejectOnce, () => void act(() => request('answer', { sessionId: view.id, token: item.token, choice: 'reject' })), 'reject-once') : null));
      } else li.append(el('div', { className: `answer answer--${item.state}`, textContent: `${t.states[item.state] ?? item.state}${item.reason ? `: ${item.reason}` : ''}` }));
      break;
    }
  }
  return li;
}

function toolBody(command: string | null, locations: string[], diffs: DiffView[]): Node[] {
  const nodes: Node[] = [];
  if (command) nodes.push(el('pre', { className: 'command', textContent: `$ ${command}` }));
  if (locations.length && !diffs.length) nodes.push(el('div', { className: 'muted', textContent: locations.join(', ') }));
  for (const diff of diffs) nodes.push(el('div', { className: 'diff-path', textContent: diff.path }), diffNode(diff));
  return nodes;
}

/** A plain line diff: the common start and end are kept once, the changed middle shows as − and + lines. */
function diffNode(diff: DiffView): HTMLElement {
  const lines = (text: string): string[] => (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n');
  const before = diff.oldText === null ? [] : lines(diff.oldText);
  const after = lines(diff.newText);
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  let end = 0;
  while (end < before.length - start && end < after.length - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  const pre = el('pre', { className: 'diff' });
  const line = (text: string, kind: string): void => { pre.append(el('span', { className: `diff__${kind}`, textContent: `${kind === 'del' ? '−' : kind === 'add' ? '+' : ' '} ${text}\n` })); };
  for (const text of before.slice(Math.max(0, start - 2), start)) line(text, 'ctx');
  for (const text of before.slice(start, before.length - end)) line(text, 'del');
  for (const text of after.slice(start, after.length - end)) line(text, 'add');
  for (const text of after.slice(after.length - end, after.length - end + 2)) line(text, 'ctx');
  if (diff.truncated) pre.append(el('span', { className: 'muted', textContent: '…' }));
  return pre;
}

host.onContext(({ appearance }) => {
  const next = appearance.locale === 'ru' ? STRINGS.ru : STRINGS.en;
  if (next !== t) { t = next; document.documentElement.lang = appearance.locale === 'ru' ? 'ru' : 'en'; if (state) render(); }
});
void refresh().catch(error => { root.replaceChildren(el('h1', { textContent: t.title }), el('p', { className: 'error', textContent: errorText(error) })); });
