import { clear, h, modal, toast } from '../ui.js';
import { store } from '../store.js';
import { closeTip, legend, renderTokens, showWordTip } from '../puzzleView.js';
import { openLogin } from '../app.js';

export function h2hView(el) {
  const socket = store.socket;
  let game = null;
  let games = [];
  let sortBy = 'rated';
  let deadline = null; // performance.now() timestamp
  let deadlineTotal = 0;
  let lastRenderedKey = '';
  let draft = ''; // keeps a half-typed guess across re-renders
  const lastStrikes = []; // to flash a strike the moment it is added

  const root = h('div.doc');
  el.append(root);

  let summaryShownFor = null; // the game whose end-of-game popup has been shown
  const onState = (v) => {
    const justEnded = v?.status === 'finished' && game?.id === v.id && game.status !== 'finished';
    game = v;
    if (v?.round?.deadlineIn != null) {
      deadline = performance.now() + v.round.deadlineIn;
      const key = `${v.round.index}|${v.round.phase}|${v.round.turn}|${v.round.buzzer}`;
      if (key !== lastRenderedKey || v.round.deadlineIn > deadlineTotal) deadlineTotal = v.round.deadlineIn;
      lastRenderedKey = key;
    } else {
      deadline = null;
    }
    render();
    if (justEnded && summaryShownFor !== v.id && !(v.result?.aborted && !v.history?.length)) {
      summaryShownFor = v.id;
      store.refreshUser(); // the new rating shows in the header too
      showSummary(v);
    }
  };
  let gamesTotal = 0;
  let gamesBox = null; // the open-games list while the lobby is on screen
  let subscribed = false;
  // Only players looking at the lobby receive its updates, not players in a game.
  const subscribe = (on) => {
    if (on === subscribed) return;
    subscribed = on;
    socket.emit(on ? 'lobby:subscribe' : 'lobby:unsubscribe');
  };
  const onGames = (data) => {
    games = Array.isArray(data) ? data : data?.games || [];
    gamesTotal = Array.isArray(data) ? games.length : data?.total ?? games.length;
    // Update just the list, so a busy lobby does not reset the create-game form.
    if (gamesBox?.isConnected) fillGames();
    else if (!game || game.status === 'finished') render();
  };
  const onNotice = ({ message }) => toast(message, 'warn');
  const onConnect = () => {
    subscribed = false;
    if (!game || game.status === 'finished') subscribe(true);
    socket.emit('game:sync');
  };

  socket.on('game:state', onState);
  socket.on('lobby:games', onGames);
  socket.on('game:notice', onNotice);
  socket.on('connect', onConnect);
  if (socket.connected) onConnect();

  const timerInt = setInterval(updateTimer, 200);
  const keyHandler = (e) => {
    if (e.code !== 'Space' || !game?.round || game.round.kind !== 'blitz') return;
    if (e.target.closest('input, textarea, button, select')) return;
    e.preventDefault();
    socket.emit('game:buzz');
  };
  document.addEventListener('keydown', keyHandler);

  function render() {
    closeTip();
    gamesBox = null;
    if (game && (game.status !== 'finished' || game.round || game.result)) {
      if (game.status === 'waiting') {
        subscribe(false);
        return renderWaiting();
      }
      if (game.status === 'finished' && game.result?.aborted && !game.round) {
        toast(game.result.aborted);
        game = null;
        return showLobby();
      }
      // A finished game stays on screen; the lobby updates start again only on return to it.
      subscribe(false);
      return renderGame();
    }
    showLobby();
  }

  function showLobby() {
    renderLobby();
    subscribe(true);
  }

  // ---------------- lobby ----------------

  function renderLobby() {
    const loggedIn = !!store.user;
    const cats = store.config.categories || [];
    const err = h('p.error', { role: 'alert' });
    const catBoxes = cats.map((c) => h('label.check', h('input', { type: 'checkbox', name: 'cat', value: c, checked: true }), c));
    const catFieldset = h('fieldset', h('legend', 'Categories (unrated games)'), catBoxes);
    const turnFieldset = h('fieldset', h('legend', 'Time per move'), h('label.sr-only', { for: 'turnSeconds' }, 'Seconds per move (standard mode)'),
      h('select', { id: 'turnSeconds', name: 'turnSeconds' }, [20, 30, 60].map((s) => h('option', { value: s, selected: s === 20 }, `${s} seconds`))));
    const form = h(
      'form',
      {
        on: {
          submit: (e) => {
            e.preventDefault();
            const f = e.target.elements;
            const rated = f.rated.value === 'rated';
            socket.emit(
              'game:create',
              {
                isPublic: f.visibility.value === 'public',
                rated,
                mode: f.mode.value,
                turnSeconds: Number(f.turnSeconds.value),
                rounds: Number(f.rounds.value),
                categories: rated ? undefined : [...f.cat].filter((c) => c.checked).map((c) => c.value),
              },
              (res) => {
                if (res?.error) err.textContent = res.error;
              },
            );
          },
          change: (e) => {
            if (e.target.name === 'rated') catFieldset.disabled = e.target.value === 'rated';
            if (e.target.name === 'mode') turnFieldset.disabled = e.target.value === 'blitz'; // blitz has no turns
          },
        },
      },
      h('div.row',
        radioGroup('Visibility', 'visibility', [['public', 'Public — anyone can join'], ['private', 'Private — join code']], 'public'),
        radioGroup('Mode', 'mode', [['standard', 'Standard (turns)'], ['blitz', 'Blitz (buzzer)']], 'standard'),
        radioGroup('Rating', 'rated', [['unrated', 'Unrated'], ['rated', loggedIn ? 'Rated' : 'Rated (log in)']], 'unrated', loggedIn ? [] : ['rated']),
        h('fieldset', h('legend', 'Rounds'), h('label.sr-only', { for: 'rounds' }, 'Number of rounds'),
          h('select', { id: 'rounds', name: 'rounds' }, [1, 2, 3, 4, 5, 6, 7, 8].map((n) => h('option', { value: n, selected: n === 3 }, String(n))))),
        turnFieldset,
      ),
      catFieldset,
      h('p.small.muted', 'Rated games use a different category every round.'),
      h('button.btn', { type: 'submit' }, 'Create game'),
      err,
    );

    const joinErr = h('p.error', { role: 'alert' });
    const joinForm = h(
      'form.row',
      {
        on: {
          submit: (e) => {
            e.preventDefault();
            socket.emit('game:join', { code: e.target.elements.code.value }, (res) => {
              if (res?.error) joinErr.textContent = res.error;
            });
          },
        },
      },
      h('label', { for: 'code' }, 'Join code'),
      h('input', { id: 'code', name: 'code', type: 'text', maxlength: 4, minlength: 4, required: true, style: { width: '7ch', textTransform: 'uppercase' }, autocomplete: 'off' }),
      h('button.btn', { type: 'submit' }, 'Join'),
    );

    const sortSel = h(
      'select',
      { id: 'sort', on: { change: (e) => { sortBy = e.target.value; fillGames(); } } },
      [['rated', 'Rated first'], ['unrated', 'Unrated first'], ['high', 'Opponent rating: high to low'], ['low', 'Opponent rating: low to high']].map(([v, l]) =>
        h('option', { value: v, selected: v === sortBy }, l),
      ),
    );
    const box = h('div');

    clear(
      root,
      h('div.doc-head', h('span', 'Head-to-head'), h('span', `${store.online} online`)),
      h('h1', 'Head-to-head'),
      !loggedIn ? h('p.small', 'Playing as a guest (unrated only). ', h('button.link', { type: 'button', on: { click: () => openLogin() } }, 'Log in'), ' for rated games.') : null,
      h('section', h('h2', 'Open games'), h('div.row', h('label', { for: 'sort' }, 'Sort'), sortSel), box),
      h('section', { style: { marginTop: '1.5rem' } }, h('h2', 'Join a private game'), joinForm, joinErr),
      h('section', { style: { marginTop: '1.5rem' } }, h('h2', 'Create a game'), form),
      rulesSummary(),
    );
    gamesBox = box;
    fillGames();
  }

  /** Redraws only the open-games list, leaving the forms below it as the player left them. */
  function fillGames() {
    if (!gamesBox) return;
    const sorted = [...games].sort((a, b) => {
      const ra = a.host.rating ?? -1;
      const rb = b.host.rating ?? -1;
      if (sortBy === 'rated') return Number(b.rated) - Number(a.rated) || rb - ra;
      if (sortBy === 'unrated') return Number(a.rated) - Number(b.rated) || rb - ra;
      if (sortBy === 'high') return rb - ra;
      if (sortBy === 'low') return ra - rb;
      return 0;
    });
    clear(
      gamesBox,
      sorted.length
        ? h('table.lobby-list',
            h('thead', h('tr', h('th', 'Opponent'), h('th', 'Rating'), h('th', 'Type'), h('th', 'Rounds'), h('th', h('span.sr-only', 'Join')))),
            h('tbody', sorted.map((g) => h('tr',
              h('td', h('span', { 'aria-hidden': 'true' }, g.host.avatar), ' ', g.host.name),
              h('td', g.host.rating ?? 'guest'),
              h('td', `${g.rated ? 'Rated' : 'Unrated'} · ${g.mode}${g.turnSeconds ? ` · ${g.turnSeconds}s/move` : ''}`),
              h('td', g.rounds),
              h('td', h('button.btn.small', {
                type: 'button',
                on: { click: () => socket.emit('game:join', { id: g.id }, (res) => res?.error && toast(res.error, 'err')) },
              }, 'Join')),
            ))))
        : h('p.muted', 'No open games. Create one below.'),
      gamesTotal > games.length ? h('p.small.muted', `Showing the ${games.length} newest of ${gamesTotal} open games.`) : null,
    );
  }

  function radioGroup(title, name, options, checked, disabled = []) {
    return h('fieldset', h('legend', title), options.map(([v, l]) =>
      h('label.check', h('input', { type: 'radio', name, value: v, checked: v === checked, disabled: disabled.includes(v) }), l)));
  }

  function renderWaiting() {
    clear(
      root,
      h('div.doc-head', h('span', 'Head-to-head'), h('span', `${game.rated ? 'Rated' : 'Unrated'} · ${game.mode}${game.mode === 'standard' ? ` · ${game.turnSeconds}s per move` : ''} · ${game.rounds} round${game.rounds > 1 ? 's' : ''}`)),
      h('h1', 'Waiting for an opponent…'),
      game.code
        ? [h('p', 'Share this join code:'), h('p.code', { 'aria-label': `Join code ${game.code.split('').join(' ')}` }, game.code)]
        : h('p', 'Your game is listed in the public lobby.'),
      h('button.btn.secondary', { type: 'button', on: { click: () => socket.emit('game:leave') } }, 'Cancel game'),
    );
  }

  // ---------------- game ----------------

  function renderGame() {
    const g = game;
    const r = g.round;
    const me = g.you;
    const opp = 1 - me;
    const name = (i) => (i === me ? 'You' : g.players[i]?.name || 'Opponent');
    const playing = g.status === 'playing';

    const playerBox = (i) => {
      const p = g.players[i];
      if (!p) return h('div.player', 'Waiting…');
      const active = r && playing && ((r.kind === 'standard' && r.turn === i && r.phase !== 'over' && r.phase !== 'intro') || (r.kind === 'blitz' && r.buzzer === i));
      return h(
        `div.player${i === 1 ? '.right' : ''}${active ? '.active' : ''}`,
        h('span.avatar', { 'aria-hidden': 'true' }, p.avatar),
        h('div',
          h('div', h('b', p.name), i === me ? ' (you)' : '', p.connected ? '' : ' — disconnected'),
          h('div.meta', p.guest ? 'guest' : `rating ${p.rating}`),
          r?.kind === 'standard' ? strikeMeter(p.strikes, i) : null),
        h('div.pts', { 'aria-label': `${p.score} points` }, String(p.score)),
      );
    };

    // Three strike slots; a slot that just filled flashes.
    function strikeMeter(n, i) {
      const before = lastStrikes[i] ?? n;
      lastStrikes[i] = n;
      return h('div.strikes', { role: 'img', 'aria-label': `${n} of 3 strikes` },
        h('span.strikes-label', 'Strikes'),
        [0, 1, 2].map((k) => h(`span.strike${k < n ? '.on' : ''}${k < n && k >= before ? '.new' : ''}`, { 'aria-hidden': 'true' }, k < n ? '✖' : '')));
    }

    const myTurn = r && r.kind === 'standard' && r.turn === me;
    const canGuess = playing && r && ((r.kind === 'standard' && myTurn && r.phase === 'turn') || (r.kind === 'blitz' && r.buzzer === me && (r.phase === 'buzzed' || r.phase === 'finalBuzzed')));

    const onWord = (tok, btn) => {
      if (!playing || !r) return;
      if (tok.t) return showWordTip(btn, tok, { note: 'Title words can only be revealed by guessing.' });
      if (tok.m) return showWordTip(btn, tok, { note: 'This word would give away the title, so it can only be revealed by guessing.' });
      if (r.kind === 'standard' && myTurn && r.phase === 'turn' && !r.finalTurns) {
        return showWordTip(btn, tok, { note: 'Revealing ends your turn.', actions: [{ label: 'Reveal', onClick: () => socket.emit('game:reveal', { id: tok.i }) }] });
      }
      if (r.kind === 'standard' && myTurn && r.phase === 'strikeReveal') {
        return showWordTip(btn, tok, { actions: [{ label: 'Reveal this word', onClick: () => socket.emit('game:strikeReveal', { id: tok.i }) }] });
      }
      showWordTip(btn, tok, {});
    };

    const input = h('input', { type: 'text', placeholder: canGuess ? 'Guess a word…' : 'Wait…', 'aria-label': 'Guess a word', autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false', maxlength: 60, disabled: !canGuess, value: canGuess ? draft : '', on: { input: (e) => (draft = e.target.value) } });
    const guessForm = h(
      'form.guess-bar',
      {
        on: {
          submit: (e) => {
            e.preventDefault();
            const word = input.value.trim();
            if (!word) return;
            input.value = '';
            draft = '';
            socket.emit('game:guess', { word });
          },
        },
      },
      r?.kind === 'blitz' && playing
        ? h('button.btn.buzz', {
            type: 'button',
            disabled: !(r.phase === 'running' && r.lockedOut !== me) && !(r.phase === 'final' && !r.finalUsed[me]),
            on: { click: () => socket.emit('game:buzz') },
          }, 'BUZZ')
        : null,
      input,
      h('button.btn', { type: 'submit', disabled: !canGuess }, 'Guess'),
      r?.kind === 'standard' && playing ? h('button.btn.secondary', { type: 'button', disabled: !(myTurn && r.canPass), on: { click: () => socket.emit('game:pass') } }, 'Pass') : null,
      playing ? h('button.btn.secondary', { type: 'button', on: { click: confirmResign } }, 'Resign') : null,
    );

    const timer = h('div.timer', { 'aria-hidden': 'true' }, h('div#timer-fill', { style: { width: '0%' } }));
    const timeText = h('span#timer-text');

    clear(
      root,
      h('div.doc-head',
        h('span', r ? (r.tiebreak ? 'Tiebreaker (blitz)' : `Round ${r.index + 1} of ${g.rounds}`) : 'Starting…'),
        r ? h('span', `Category: ${r.category}`) : null,
        h('span', `${g.rated ? 'Rated' : 'Unrated'} · ${g.mode}${g.mode === 'standard' ? ` · ${g.turnSeconds}s/move` : ''}`)),
      h('div.scoreboard', playerBox(0), h('div.vs', 'vs'), playerBox(1)),
      r ? phaseBanner(g, r, me, opp, name, timeText) : null,
      r && deadline ? timer : null,
      r ? h('div.play',
            h('div',
              h('div.small.muted', `Puzzle value: ${r.value} pts · non-title words left: ${r.nonTitleLeft}`),
              h('div.puzzle-title', renderTokens(r.title, { onWord })),
              legend(),
              h('div.puzzle-text', renderTokens(r.text, { onWord }))),
            h('aside.side', h('h3', 'Activity'), h('ul.log', { 'aria-live': 'polite' }, [...r.log].reverse().map((e) => h('li', describe(e, name)))))) : null,
      g.status === 'finished' ? resultPanel(g, me) : guessForm,
    );
    updateTimer();
    if (canGuess) input.focus();
  }

  function phaseBanner(g, r, me, opp, name, timeText) {
    let text;
    let mine = false;
    let extra = null;
    if (g.status === 'finished') {
      text = 'Game over.';
      if (r.answer) extra = h('span', 'Last answer: ', h('a', { href: r.wikiUrl, target: '_blank', rel: 'noopener' }, r.answer));
    } else if (r.phase === 'intro') {
      text = r.kind === 'blitz'
        ? 'Get ready — words start revealing in a moment.'
        : `${r.coinFlip ? 'Coin flip: ' : ''}${name(r.starter)} ${r.starter === me ? 'start' : 'starts'} this round.`;
    } else if (r.phase === 'over') {
      text = r.winner === null ? 'Nobody solved it.' : `${name(r.winner)} solved it for ${r.value} points!`;
      // A break only happens when another round follows (the game ends at once otherwise).
      const nextIsTiebreak = r.index + 1 >= g.rounds;
      const iAmReady = r.ready?.[me];
      const theyAreReady = r.ready?.[opp];
      extra = h('span.row', { style: { gap: '0.6rem' } },
        h('span', 'Answer: ', h('a', { href: r.wikiUrl, target: '_blank', rel: 'noopener' }, r.answer)),
        r.ready
          ? h('button.btn.small', { type: 'button', disabled: iAmReady, on: { click: () => socket.emit('game:ready') } },
              iAmReady ? 'Waiting for opponent…' : nextIsTiebreak ? 'Start tiebreaker now' : 'Next round now')
          : null,
        theyAreReady && !iAmReady ? h('span.small', `${name(opp)} is ready.`) : null);
    } else if (r.kind === 'standard') {
      if (r.phase === 'strikeReveal') {
        mine = r.turn === me;
        text = mine ? 'Your opponent got a third strike: click a word to reveal it, or skip.' : `${name(r.turn)} may reveal a word (third strike).`;
        if (mine) extra = h('button.btn.small', { type: 'button', on: { click: () => socket.emit('game:strikeReveal', { id: null }) } }, 'Skip');
      } else {
        mine = r.turn === me;
        text = mine
          ? r.correctThisTurn
            ? `Correct! Keep going${r.bonusesLeft > 0 ? '' : ' (only title words reset the clock now)'}, reveal a word, or pass.`
            : 'Your turn: guess a word, or click a black bar to reveal it.'
          : `${name(r.turn)}'s turn.`;
      }
      if (r.finalTurns) {
        extra = h('span.small', `Every non-title word is out. Final turns left — you: ${r.finalTurns[me]}, them: ${r.finalTurns[opp]}`);
      }
    } else {
      if (r.phase === 'running') {
        text = r.lockedOut === me ? 'Words are being revealed. You must wait for your opponent to buzz.' : 'Words are being revealed. Buzz in (space bar) when you know the title!';
      } else if (r.phase === 'final') {
        text = `Last chance! Each player may buzz once.${r.finalUsed[me] ? ' (You have used yours.)' : ''}`;
      } else {
        mine = r.buzzer === me;
        text = mine ? 'You buzzed in — guess every title word!' : `${name(r.buzzer)} buzzed in.`;
      }
    }
    return h(`div.phase${mine ? '.mine' : ''}`, h('span', { role: 'status' }, text), extra, timeText);
  }

  function updateTimer() {
    const fill = document.getElementById('timer-fill');
    const txt = document.getElementById('timer-text');
    if (!deadline) {
      if (txt) txt.textContent = '';
      return;
    }
    const left = Math.max(0, deadline - performance.now());
    if (fill) {
      fill.style.width = `${deadlineTotal ? (100 * left) / deadlineTotal : 0}%`;
      fill.parentElement.classList.toggle('low', left < 5000);
    }
    if (txt) txt.textContent = `${Math.ceil(left / 1000)}s`;
  }

  function resultPanel(g, me) {
    const res = g.result || {};
    let headline;
    if (res.aborted) headline = res.aborted;
    else if (res.draw) headline = 'Draw.';
    else headline = res.winner === me ? 'You win!' : 'You lose.';
    const forfeit = res.forfeit !== undefined ? (res.forfeit === me ? 'You forfeited.' : `${g.players[res.forfeit]?.name} ${res.disconnected ? 'disconnected' : 'resigned'}.`) : null;
    const change = res.ratingChanges ? res.ratingChanges[me] : null;
    return h(
      'div.guess-bar',
      h('span.stamp', headline),
      forfeit ? h('span', forfeit) : null,
      change !== null && change !== undefined ? h('span', `Rating ${change >= 0 ? '+' : ''}${change}`) : null,
      h('button.btn.secondary', { type: 'button', on: { click: () => showSummary(g) } }, 'Game summary'),
      h('button.btn', { type: 'button', on: { click: backToLobby } }, 'Back to lobby'),
    );
  }

  const backToLobby = () => {
    game = null;
    store.refreshUser();
    render();
  };

  /** The end-of-game popup: who won, round by round, and the rating change. */
  function showSummary(g) {
    const me = g.you;
    const opp = 1 - me;
    const res = g.result || {};
    let headline;
    if (res.aborted) headline = 'Game cancelled';
    else if (res.draw) headline = 'Draw';
    else headline = res.winner === me ? 'You win!' : 'You lose';
    let how = null;
    if (res.aborted) how = res.aborted;
    else if (res.forfeit !== undefined) {
      how = res.forfeit === me
        ? (res.disconnected ? 'You were disconnected and forfeited the game.' : 'You resigned.')
        : `${g.players[res.forfeit]?.name} ${res.disconnected ? 'disconnected and forfeited' : 'resigned'}.`;
    }
    const who = (i) => (i === me ? 'You' : g.players[i]?.name || 'Opponent');
    const player = (i) => {
      const p = g.players[i];
      return h(`div.sum-player${!res.draw && res.winner === i ? '.won' : ''}`,
        h('span.avatar', { 'aria-hidden': 'true' }, p?.avatar || ''),
        h('div.sum-name', who(i)),
        h('div.sum-score', { 'aria-label': `${p?.score ?? 0} points` }, String(p?.score ?? 0)));
    };
    const roundName = (x) => (x.tiebreak ? 'Tiebreak' : `Round ${x.index + 1}`);
    const rounds = (g.history || []).length
      ? h('table.sum-table',
          h('thead', h('tr', h('th', 'Round'), h('th', 'Answer'), h('th', 'Won by'), h('th.num', 'Points'))),
          h('tbody', g.history.map((x) => h('tr',
            h('td', roundName(x), h('div.small.muted', x.category)),
            h('td', h('a', { href: x.wikiUrl, target: '_blank', rel: 'noopener' }, x.answer)),
            h('td', x.unfinished ? 'Not finished' : x.winner === null ? 'Nobody' : who(x.winner)),
            h('td.num', x.value ? `+${x.value}` : '—')))))
      : null;

    // Ratings: each player's rating before the game, the change and the new rating.
    let ratings;
    if (!g.rated) ratings = h('p.small.muted', 'Unrated game: ratings do not change.');
    else if (!res.ratingChanges) ratings = h('p.small.muted', 'Ratings are unchanged.');
    else {
      const line = (i) => {
        const before = g.players[i]?.rating;
        const delta = res.ratingChanges[i] ?? 0;
        const sign = delta > 0 ? '+' : delta < 0 ? '−' : '±';
        return h('tr',
          h('td', who(i)),
          h('td.num', before ?? '—'),
          h(`td.num.delta${delta > 0 ? '.up' : delta < 0 ? '.down' : ''}`, `${sign}${Math.abs(delta)}`),
          h('td.num', h('b', before != null ? before + delta : '—')));
      };
      ratings = h('table.sum-table.sum-ratings',
        h('caption', `${g.mode === 'blitz' ? 'Blitz' : 'Standard'} rating`),
        h('thead', h('tr', h('th', 'Player'), h('th.num', 'Before'), h('th.num', 'Change'), h('th.num', 'After'))),
        h('tbody', line(me), line(opp)));
    }

    modal((close) => [
      h('div.sum-head', h(`span.stamp.big${res.winner === me && !res.draw ? '' : '.muted-stamp'}`, headline)),
      how ? h('p.sum-how', how) : null,
      h('div.sum-score-row', player(me), h('div.vs', 'vs'), player(opp)),
      rounds,
      ratings,
      h('div.row.sum-actions',
        h('button.btn', { type: 'button', on: { click: () => { close(); backToLobby(); } } }, 'Back to lobby'),
        h('button.btn.secondary', { type: 'button', on: { click: close } }, 'View the board')),
    ], { label: 'Game summary' });
  }

  function confirmResign() {
    modal((close) => [
      h('h2', 'Resign this game?'),
      h('p', 'Your opponent will be awarded the win.'),
      h('div.row',
        h('button.btn.danger', { type: 'button', on: { click: () => { close(); socket.emit('game:resign'); } } }, 'Resign'),
        h('button.btn.secondary', { type: 'button', on: { click: close } }, 'Keep playing')),
    ], { label: 'Confirm resign' });
  }

  render();

  return () => {
    clearInterval(timerInt);
    document.removeEventListener('keydown', keyHandler);
    socket.off('game:state', onState);
    socket.off('lobby:games', onGames);
    socket.off('game:notice', onNotice);
    socket.off('connect', onConnect);
    socket.emit('lobby:unsubscribe');
  };
}

function describe(e, name) {
  const who = e.who === null || e.who === undefined ? '' : name(e.who);
  const n = e.count ? ` ×${e.count}` : '';
  switch (e.kind) {
    case 'reveal': return `${who} revealed "${e.word}"${n}.`;
    case 'strikeReveal': return `${who} revealed "${e.word}"${n} (strike bonus).`;
    case 'wrong': return `${who} guessed "${e.word}" — not found.`;
    case 'correct': return `${who} guessed "${e.word}"${n}.`;
    case 'titleCorrect': return `${who} found title word "${e.word}"!`;
    case 'notTitle': return `${who} guessed "${e.word}" — not a title word.`;
    case 'timeout': return `${who} ran out of time (strike).`;
    case 'thirdStrike': return `${who} reached three strikes.`;
    case 'pass': return `${who} passed.`;
    case 'endgame': return 'All non-title words revealed: two final turns each.';
    case 'buzz': return `${who} buzzed in.`;
    case 'buzzTimeout': return `${who} ran out of time.`;
    case 'finalWindow': return 'Every non-title word is out: 15 seconds, one buzz each.';
    case 'solved': return `${who} solved "${e.word}" for ${e.value} points.`;
    case 'unsolved': return `Unsolved. It was "${e.word}".`;
    default: return e.kind;
  }
}

function rulesSummary() {
  return h(
    'section',
    { style: { marginTop: '2rem' } },
    h('h2', 'Rules of engagement'),
    h('h3', 'Standard'),
    h('ul',
      h('li', 'Take turns. Each turn you have 20, 30 or 60 seconds (the host chooses) to reveal a word (ends your turn) or guess a word.'),
      h('li', 'A correct title word gives you another action. A correct non-title word does too, up to twice per turn.'),
      h('li', 'After a correct guess you may pass. A wrong guess or running out of time is a strike; on a third strike your opponent may reveal a word for you.'),
      h('li', 'Solve the title to win the puzzle\'s value: 100 + up to 900 points, depending on how little was revealed.')),
    h('h3', 'Blitz'),
    h('ul',
      h('li', 'A word is revealed every second. Buzz in to stop the clock, then guess every title word within 15 seconds.'),
      h('li', 'Miss, and you must wait for your opponent to buzz before you can buzz again.'),
      h('li', 'When every non-title word is out, each player gets one last buzz within 15 seconds.')),
    h('p.small.muted', 'Tied games go to a blitz tiebreaker.'),
  );
}
