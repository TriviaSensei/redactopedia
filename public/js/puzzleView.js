import { h } from './ui.js';

/*
 * Renders puzzle tokens from the server:
 *   { s }            separator text
 *   { g }            a formatting tag: 'sup' opens <sup>, '/sup' closes it
 *   { w }            a word that is never redacted
 *   { i, n, t?, m?, w?, h?, x? }  a redactable word: id, length, title word?, important word?,
 *                    text once revealed, just-revealed highlight, shown at game end
 */
const FORMAT_TAGS = new Set(['sup', 'sub', 'i', 'b', 'em', 'strong']);

/**
 * Appends tokens to a fragment, nesting them inside formatting tags.
 * draw(tok) returns the node or string for any other token.
 */
export function nestTokens(tokens, draw) {
  const frag = document.createDocumentFragment();
  const open = [{ name: null, el: frag }];
  for (const tok of tokens) {
    if (tok.g === undefined) {
      const node = draw(tok);
      if (node !== null && node !== undefined) open[open.length - 1].el.append(node);
      continue;
    }
    const closing = tok.g.startsWith('/');
    const name = closing ? tok.g.slice(1) : tok.g;
    if (!FORMAT_TAGS.has(name)) continue;
    if (!closing) {
      const el = document.createElement(name);
      open[open.length - 1].el.append(el);
      open.push({ name, el });
    } else {
      const at = open.findLastIndex((o) => o.name === name);
      if (at > 0) open.length = at; // a closing tag with no opening tag is ignored
    }
  }
  return frag;
}

export function renderTokens(tokens, { onWord } = {}) {
  return nestTokens(tokens, (tok) => {
    if (tok.s !== undefined) {
      return tok.s;
    } else if (tok.i === undefined) {
      return tok.w;
    } else if (tok.w !== undefined) {
      const cls = ['revealed'];
      if (tok.t) cls.push('title-word');
      if (tok.m) cls.push('important-word');
      if (tok.h) cls.push('hl');
      if (tok.x) cls.push('late');
      return h('span', { class: cls.join(' ') }, tok.w);
    } else {
      const label = `${tok.t ? 'Redacted title word' : tok.m ? 'Redacted important word' : 'Redacted word'}, ${tok.n} characters`;
      const btn = h(
        'button.redacted',
        {
          type: 'button',
          'aria-label': label,
          'data-id': tok.i,
          style: { '--n': tok.n },
          on: { click: (e) => onWord?.(tok, e.currentTarget) },
        },
      );
      if (tok.t) btn.classList.add('title');
      if (tok.m) btn.classList.add('important');
      return btn;
    }
  });
}

let openTip = null;

export function closeTip() {
  if (!openTip) return;
  openTip.el.remove();
  openTip.anchor.classList.remove('active');
  openTip.anchor.textContent = '';
  document.removeEventListener('mousedown', openTip.outside, true);
  document.removeEventListener('keydown', openTip.key, true);
  openTip = null;
}

/**
 * Shows the letter count on a redacted bar plus a small tooltip.
 * actions: [{ label, onClick }]
 */
export function showWordTip(anchor, tok, { note, actions = [] } = {}) {
  const same = openTip?.anchor === anchor;
  closeTip();
  if (same) return;
  anchor.classList.add('active');
  anchor.textContent = String(tok.n);
  const el = h(
    'div.tooltip',
    { role: 'dialog', 'aria-label': 'Word options' },
    h('div', h('b', `${tok.n} letter${tok.n === 1 ? '' : 's'}`), tok.t ? ' · title word' : tok.m ? ' · important word' : ''),
    note ? h('div.small', note) : null,
    actions.map((a) =>
      h('button.btn.small', { type: 'button', on: { click: () => { closeTip(); a.onClick(); } } }, a.label),
    ),
  );
  document.body.append(el);
  const r = anchor.getBoundingClientRect();
  const top = window.scrollY + r.bottom + 6;
  let left = window.scrollX + r.left;
  left = Math.min(left, window.scrollX + document.documentElement.clientWidth - el.offsetWidth - 8);
  el.style.top = `${top}px`;
  el.style.left = `${Math.max(8, left)}px`;
  const outside = (e) => {
    if (!el.contains(e.target) && e.target !== anchor) closeTip();
  };
  const key = (e) => {
    if (e.key === 'Escape') {
      closeTip();
      anchor.focus();
    }
  };
  document.addEventListener('mousedown', outside, true);
  document.addEventListener('keydown', key, true);
  openTip = { el, anchor, outside, key };
  el.querySelector('button')?.focus();
}

export function legend() {
  return h(
    'div.legend',
    h('span', h('span.swatch'), 'redacted word (click to reveal)'),
    h('span', h('span.swatch.important'), 'important word: gives away the title (guess it)'),
    h('span', h('span.swatch.title'), 'title word (guess it)'),
  );
}
