import { api, clear, fmtDate, h, modal, toast } from '../ui.js';
import { store } from '../store.js';
import { closeTip, legend, renderTokens, showWordTip } from '../puzzleView.js';
import { openLogin } from '../app.js';

/** Daily puzzle (daily: true) or an archived puzzle by id. */
export async function playView(el, { daily, id }) {
  if (daily) {
    const info = await api('/daily');
    if (!info.today) {
      el.append(h('div.doc', h('h1', 'No file today'), h('p', 'Today\'s puzzle has not been released yet. Check back soon.'), h('a.btn', { href: '#/' }, 'Back')));
      return;
    }
    id = info.today.id;
  }

  const storeKey = `rp_actions_${id}`;
  const localActions = () => JSON.parse(localStorage.getItem(storeKey) || '[]');
  let view;
  let busy = false;
  let shownEnd = false;

  try {
    const res = await api(`/puzzles/${id}/state`, { method: 'POST', body: { actions: store.user ? [] : localActions() } });
    view = res.view;
  } catch (e) {
    if (e.status === 401 || e.status === 402) return lockedNotice(el, e.message);
    throw e;
  }

  const titleEl = h('div.puzzle-title', { 'aria-label': 'Article title' });
  const textEl = h('div.puzzle-text');
  const scoreEl = h('div.scorebox');
  const topScoreEl = h('div.scorebox.score-top'); // shown above the article on narrow screens instead
  const historyEl = h('ul.history', { 'aria-label': 'Revealed and guessed words' });
  const input = h('input', { type: 'text', placeholder: 'Guess a word…', 'aria-label': 'Guess a word', autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false', maxlength: 60 });
  const guessBtn = h('button.btn', { type: 'submit' }, 'Guess');
  const giveUpBtn = h('button.btn.secondary', { type: 'button', on: { click: confirmGiveUp } }, 'Give up');
  const form = h('form.guess-bar', { on: { submit: onGuess } }, input, guessBtn, giveUpBtn);
  const headEl = h('div.doc-head');

  el.append(
    h(
      'div.doc',
      headEl,
      topScoreEl,
      h('div.play', h('div', titleEl, legend(), textEl), h('aside.side', scoreEl, h('h3', 'Words'), historyEl)),
      form,
    ),
  );

  function onWord(tok, btn) {
    if (view.finished) return;
    if (tok.t) {
      showWordTip(btn, tok, { note: 'Title words can only be revealed by guessing them.' });
    } else if (tok.m) {
      showWordTip(btn, tok, { note: 'This word would give away the title, so it can only be revealed by guessing it.' });
    } else {
      showWordTip(btn, tok, { actions: [{ label: 'Reveal', onClick: () => act({ type: 'reveal', id: tok.i }) }] });
    }
  }

  function render() {
    clear(headEl, h('span', `File #${view.puzzleId}`), h('span', `Category: ${view.category}`), h('span', fmtDate(view.date)));
    clear(titleEl, renderTokens(view.title, { onWord }));
    clear(textEl, renderTokens(view.text, { onWord }));
    const score = () => [
      h('div', view.finished ? 'Final score' : 'Score'),
      h('div.score-line', h('span.big', { 'aria-live': 'polite' }, String(view.score)), h('span.small.muted', ' out of 1000')),
      h('div.small.muted', `Wrong guesses: ${view.wrongGuesses}`),
      !store.user && !view.finished ? h('p.small', h('button.link', { type: 'button', on: { click: () => openLogin('Log in to save your stats and streaks.') } }, 'Log in'), ' to track your stats.') : null,
    ];
    clear(topScoreEl, score());
    clear(scoreEl, score());
    clear(
      historyEl,
      view.history.length
        ? [...view.history].reverse().map((it) =>
            h(
              'li',
              h('span', { class: it.kind === 'wrong' ? 'wrong' : it.kind === 'correct' ? 'correct' : '' }, it.word),
              h('span.muted', it.kind === 'wrong' ? 'not found' : it.kind === 'correct' ? `guessed ×${it.count}` : `revealed ×${it.count}`),
            ),
          )
        : h('li.muted', 'Nothing yet.'),
    );
    input.disabled = guessBtn.disabled = giveUpBtn.disabled = view.finished;
    if (view.finished) {
      form.replaceChildren(h('span', view.won ? 'File solved.' : 'File closed.'), h('button.btn', { type: 'button', on: { click: showEnd } }, 'Show results'));
      if (!shownEnd) {
        shownEnd = true;
        showEnd();
      }
    }
  }

  async function act(action) {
    if (busy) return;
    busy = true;
    closeTip();
    try {
      const res = await api(`/puzzles/${id}/action`, {
        method: 'POST',
        body: { action, actions: store.user ? undefined : localActions() },
      });
      if (!res.saved && res.actions) localStorage.setItem(storeKey, JSON.stringify(res.actions));
      view = res.view;
      const ev = res.event;
      if (ev.status === 'wrong') toast(`"${ev.word}" is not in the file. −2 points.`, 'err');
      else if (ev.status === 'correct') toast(`"${ev.word}" found${ev.count ? ` ×${ev.count}` : ''}${ev.titleHit ? ' — in the title!' : ''}.`);
      else if (ev.message) toast(ev.message, 'warn');
      render();
    } catch (e) {
      toast(e.message, 'err');
      if (e.status === 409) location.reload();
    } finally {
      busy = false;
    }
  }

  function onGuess(e) {
    e.preventDefault();
    const word = input.value.trim();
    if (!word) return;
    input.value = '';
    act({ type: 'guess', word }).then(() => input.focus());
  }

  function confirmGiveUp() {
    modal((close) => [
      h('h2', 'Close this file?'),
      h('p', 'Giving up reveals the whole article and scores 0.'),
      h('div.row', h('button.btn.danger', { type: 'button', on: { click: () => { close(); act({ type: 'giveup' }); } } }, 'Give up'), h('button.btn.secondary', { type: 'button', on: { click: close } }, 'Keep playing')),
    ], { label: 'Confirm give up' });
  }

  function showEnd() {
    modal((close) => {
      const copyBtn = h('button.btn', {
        type: 'button',
        on: {
          click: async () => {
            try {
              await navigator.clipboard.writeText(view.share);
              copyBtn.textContent = 'Copied!';
            } catch {
              toast('Copy failed — select the text above instead.', 'err');
            }
          },
        },
      }, 'Copy result');
      return [
        h('span.stamp', view.won ? 'Declassified' : 'Case closed'),
        h('h2', { style: { marginTop: '1rem' } }, view.answer),
        h('p', h('a', { href: view.wikiUrl, target: '_blank', rel: 'noopener' }, 'Read the full article on Wikipedia ↗')),
        h('div.final-score', `${view.score}`, h('span.muted', { style: { fontSize: '1rem' } }, ' / 1000')),
        h('pre.share-preview', view.share),
        h('div.row', copyBtn, h('button.btn.secondary', { type: 'button', on: { click: close } }, 'Close')),
        leaderboardSection(),
        !store.user ? h('p.small', 'Want stats and streaks? ', h('button.link', { type: 'button', on: { click: () => { close(); openLogin(); } } }, 'Create an account'), '.') : null,
      ];
    }, { label: 'Results' });
  }

  /** Today's leaderboard; the section stays empty for archive puzzles. */
  function leaderboardSection() {
    const box = h('section.leaderboard', { 'aria-label': 'Today\'s leaderboard', 'aria-busy': 'true' }, h('p.small.muted', 'Loading leaderboard…'));
    api(`/puzzles/${id}/leaderboard`, { method: 'POST', body: { actions: store.user ? undefined : localActions() } })
      .then((lb) => {
        box.removeAttribute('aria-busy');
        clear(box, h('h3', 'Today\'s leaderboard'), h('div.lb-wrap', rankBox(lb.me), leaderboardTable(lb)));
      })
      .catch(() => box.remove());
    return box;
  }

  function rankBox(me) {
    return h('div.lb-rank',
      h('div.small', 'Your rank'),
      h('div.big', `#${me.rank}`),
      h('div.small.muted', `of ${me.players} player${me.players === 1 ? '' : 's'}`),
      me.guest ? h('p.small', { style: { margin: '0.5rem 0 0' } }, 'Guest scores aren\'t listed. Log in to appear on the board.') : null);
  }

  function leaderboardTable({ entries, me }) {
    const row = (e) => h(`tr${e.me || e.you ? '.me' : ''}`,
      h('td', `#${e.rank}`),
      h('td', h('span', { 'aria-hidden': 'true' }, e.avatar ? `${e.avatar} ` : ''), e.name, e.me ? h('span.muted', ' (you)') : null),
      h('td.num', String(e.score)));
    const rows = entries.map(row);
    // Show the player under the top ten if they are not in it.
    if (!me.listed) {
      if (entries.length) rows.push(h('tr.gap', h('td', { colspan: 3, 'aria-hidden': 'true' }, '⋮')));
      rows.push(row({ rank: me.rank, avatar: me.avatar, name: me.guest ? 'You (guest)' : me.name, score: me.score, me: !me.guest, you: true }));
    }
    return h('table.lb-table',
      h('thead', h('tr', h('th', 'Rank'), h('th', 'Agent'), h('th.num', 'Score'))),
      h('tbody', rows));
  }

  render();
  if (!view.finished) input.focus();
}

function lockedNotice(el, message) {
  el.append(
    h(
      'div.doc',
      h('span.stamp', 'Restricted'),
      h('h1', { style: { marginTop: '1rem' } }, 'Archive access'),
      h('p', message),
      store.user
        ? h('a.btn', { href: '#/profile' }, 'Subscribe')
        : h('button.btn', { type: 'button', on: { click: () => openLogin() } }, 'Log in'),
    ),
  );
}

export { lockedNotice };
