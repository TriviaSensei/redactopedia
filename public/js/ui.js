// Small DOM and network helpers shared by every view.

/** h('div.card#id', { attrs, on: { click } }, ...children) */
export function h(tag, props = {}, ...children) {
  if (props === null || typeof props !== 'object' || props instanceof Node || Array.isArray(props)) {
    children.unshift(props);
    props = {};
  }
  const [, name = 'div', rest = ''] = tag.match(/^([a-z0-9]+)?(.*)$/i);
  const el = document.createElement(name);
  for (const part of rest.match(/[.#][^.#]+/g) || []) {
    if (part[0] === '.') el.classList.add(part.slice(1));
    else el.id = part.slice(1);
  }
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'on') for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
    else if (k === 'style' && typeof v === 'object') {
      for (const [prop, val] of Object.entries(v)) {
        if (prop.startsWith('--')) el.style.setProperty(prop, String(val));
        else el.style[prop] = val;
      }
    }
    else if (k === 'class') el.className = v;
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function clear(el, ...children) {
  el.replaceChildren();
  append(el, children);
  return el;
}

export async function api(path, { method = 'GET', body } = {}) {
  const send = () =>
    fetch(`/api${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    });
  let res;
  try {
    res = await send();
  } catch {
    // No response at all (server restarting, connection dropped): try once more.
    await new Promise((r) => setTimeout(r, 1500));
    try {
      res = await send();
    } catch {
      throw new Error('Could not reach the Redactopedia server. Check your connection and try again.');
    }
  }
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* empty body */
  }
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export function toast(message, kind = '') {
  const box = document.getElementById('toasts');
  const t = h(`div.toast${kind ? `.${kind}` : ''}`, message);
  box.append(t);
  setTimeout(() => t.remove(), 3500);
}

/** Opens a modal; returns { el, close }. */
export function modal(build, { label = 'Dialog', onClose } = {}) {
  const prevFocus = document.activeElement;
  const close = () => {
    backdrop.remove();
    document.removeEventListener('keydown', onKey);
    onClose?.();
    prevFocus?.focus?.();
  };
  const onKey = (e) => e.key === 'Escape' && close();
  const box = h('div.modal', { role: 'dialog', 'aria-modal': 'true', 'aria-label': label });
  const backdrop = h('div.modal-backdrop', { on: { mousedown: (e) => e.target === backdrop && close() } }, box);
  box.append(h('button.close', { 'aria-label': 'Close', on: { click: close } }, '×'));
  const content = build(close);
  box.append(...[content].flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  document.body.append(backdrop);
  document.addEventListener('keydown', onKey);
  (box.querySelector('input, button:not(.close), a') || box).focus();
  return { el: box, close };
}

export function fmtDate(d) {
  if (!d) return '—';
  const date = typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(`${d}T12:00:00`) : new Date(d);
  return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}
