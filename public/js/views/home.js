import { api, fmtDate, fmtDuration, h } from '../ui.js';
import { store } from '../store.js';

export async function homeView(el) {
  const info = await api('/daily');
  const onlineEl = h('span', String(store.online));
  const onlineLabel = h('span', ` player${store.online === 1 ? '' : 's'} online`);
  const unsub = store.subscribe((s) => {
    onlineEl.textContent = String(s.online);
    onlineLabel.textContent = ` player${s.online === 1 ? '' : 's'} online`;
  });
  const countdown = h('span', fmtDuration(info.msUntilNext));
  const started = Date.now();
  const tick = setInterval(() => (countdown.textContent = fmtDuration(info.msUntilNext - (Date.now() - started))), 1000);

  const t = info.today;
  const daily = h(
    'section.card',
    h('h2', "Today's file"),
    t
      ? [
          h('p.grow', h('span.tag', t.category), ' ', `File #${t.id} · ${fmtDate(t.date)}`),
          info.result?.finished
            ? h('p', `You scored ${info.result.score}/1000.`)
            : info.result
              ? h('p', 'Investigation in progress.')
              : null,
          h('a.btn', { href: '#/daily' }, info.result?.finished ? 'Review today\'s file' : info.result ? 'Resume' : 'Play today\'s puzzle'),
        ]
      : h('p.grow.muted', 'No file has been released today. Check back soon.'),
    h('p.small.muted', 'Next file in ', countdown, ' (midnight ET).'),
  );

  const archive = info.archiveCount
    ? h(
        'section.card',
        h('h2', 'The archive ', h('span.tag.paid', 'Paid')),
        h('p.grow', `${info.archiveCount} earlier file${info.archiveCount === 1 ? '' : 's'} to investigate.`),
        h('a.btn', { href: '#/archive' }, info.paid ? 'Open the archive' : 'View archive'),
      )
    : null;

  const h2h = h(
    'section.card',
    h('h2', 'Head-to-head'),
    h('p.grow', 'Race another agent to uncover the title. Standard (turn-based) or blitz (buzzer).'),
    h('p.small', h('span.online-dot', { 'aria-hidden': 'true' }), onlineEl, onlineLabel),
    h('a.btn', { href: '#/h2h' }, 'Play head-to-head'),
  );

  el.append(
    h(
      'div.doc',
      h('span.stamp.corner', 'Classified'),
      h(
        'div.hero',
        h('h1', 'REDACTOPEDIA'),
        h('p.muted', 'An encyclopedia article. Nearly every word ', h('span.redact-demo', { 'aria-label': 'redacted' }, 'blacked out'), '. Name the article.'),
      ),
      h('div.cards', daily, archive, h2h),
      howToPlay(),
    ),
  );
  return () => {
    clearInterval(tick);
    unsub();
  };
}

function howToPlay() {
  return h(
    'section',
    { style: { marginTop: '2rem' } },
    h('h2', 'Briefing'),
    h(
      'ul',
      h('li', 'Every file is the opening of a Wikipedia article, with most words redacted. Small, common words are left visible.'),
      h('li', 'Striped red bars are words from the article title. Reveal all of them to solve the file.'),
      h('li', 'Click a black bar to see its length and reveal it (and every matching word). Revealing lowers your score.'),
      h('li', 'Type a guess to uncover every matching word for free, including title words. A guess that is not in the article costs 2 points.'),
      h('li', 'Your score is out of 1000, based on how much of the article you had to reveal.'),
    ),
  );
}
