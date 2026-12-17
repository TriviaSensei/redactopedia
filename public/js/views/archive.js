import { api, fmtDate, h } from '../ui.js';
import { lockedNotice } from './play.js';

export async function archiveView(el) {
  let data;
  try {
    data = await api('/archive');
  } catch (e) {
    if (e.status === 401 || e.status === 402) return lockedNotice(el, e.message);
    throw e;
  }
  const rows = data.puzzles.map((p) =>
    h(
      'tr',
      h('td', `#${p.id}`),
      h('td', fmtDate(p.date)),
      h('td', p.category),
      h('td', p.status === 'done' ? `${p.score}/1000` : p.status === 'started' ? 'In progress' : '—'),
      h('td', h('a.btn.small', { href: `#/puzzle/${p.id}` }, p.status === 'done' ? 'Review' : p.status === 'started' ? 'Resume' : 'Play')),
    ),
  );
  el.append(
    h(
      'div.doc',
      h('div.doc-head', h('span', 'Archive'), h('span', `${data.puzzles.length} files`)),
      h('h1', 'The archive'),
      data.puzzles.length
        ? h('table', h('thead', h('tr', h('th', 'File'), h('th', 'Date'), h('th', 'Category'), h('th', 'Score'), h('th', h('span.sr-only', 'Action')))), h('tbody', rows))
        : h('p', 'No archived files yet.'),
    ),
  );
}
