import { api, fmtDate, h, toast } from '../ui.js';
import { store } from '../store.js';
import { openLogin } from '../app.js';

export async function profileView(el) {
  const { user: u, avatars } = await api('/me');
  if (!u) {
    el.append(h('div.doc', h('h1', 'Agent profile'), h('p', 'Log in to see your profile.'), h('button.btn', { type: 'button', on: { click: () => openLogin() } }, 'Log in')));
    return;
  }
  if (new URLSearchParams(location.search).has('subscribed')) toast('Thanks for subscribing! It may take a moment to show up.');

  const rerender = async () => {
    await store.refreshUser();
    el.replaceChildren();
    profileView(el);
  };

  const nameMsg = h('p.small', { role: 'status' });
  const nameForm = h(
    'form.row',
    {
      on: {
        submit: async (e) => {
          e.preventDefault();
          try {
            await api('/me/displayName', { method: 'PATCH', body: { displayName: e.target.elements.displayName.value } });
            toast('Display name updated.');
            rerender();
          } catch (ex) {
            nameMsg.className = 'small error';
            nameMsg.textContent = ex.message;
          }
        },
      },
    },
    h('label.sr-only', { for: 'dn' }, 'New display name'),
    h('input', { id: 'dn', name: 'displayName', type: 'text', value: u.displayName, minlength: 3, maxlength: 20, required: true, pattern: '[A-Za-z0-9_\\-]{3,20}' }),
    h('button.btn.small', { type: 'submit' }, 'Change'),
  );

  const avatarRow = h(
    'div.avatars',
    { role: 'group', 'aria-label': 'Choose an avatar' },
    avatars.map((a) =>
      h('button', {
        type: 'button',
        'aria-pressed': String(a === u.avatar),
        'aria-label': `Avatar ${a}`,
        on: {
          click: async () => {
            await api('/me/avatar', { method: 'PATCH', body: { avatar: a } });
            rerender();
          },
        },
      }, a),
    ),
  );

  const paid = u.subscription.type === 'Paid';
  const subscribe = async (path) => {
    try {
      const { url } = await api(path, { method: 'POST' });
      location.href = url;
    } catch (e) {
      toast(e.message, 'err');
    }
  };

  const stat = (label, value) => h('div.stat', h('b', String(value)), h('span.small', label));
  const total = (w, l, d) => w + l + d;

  el.append(
    h(
      'div.doc',
      h('div.doc-head', h('span', 'Personnel file'), h('span', `Member since ${fmtDate(u.createdDate)}`)),
      h('div.row', h('span.avatar', { 'aria-hidden': 'true', style: { fontSize: '3rem' } }, u.avatar), h('div', h('h1', { style: { margin: 0 } }, u.displayName), h('div.muted', u.emailAddress))),

      h('h2', { style: { marginTop: '1.5rem' } }, 'Display name'),
      u.canChangeName ? nameForm : h('p', `You can change your display name again on ${fmtDate(u.nextNameChange)}.`),
      u.canChangeName ? h('p.small.muted', 'Display names can be changed once per week.') : null,
      nameMsg,

      h('h2', 'Avatar'),
      avatarRow,

      h('h2', { style: { marginTop: '1.5rem' } }, 'Subscription'),
      h('p', h('b', u.subscription.type), paid ? ` — renews or expires ${fmtDate(u.subscription.expirationDate)}` : u.subscription.expirationDate ? ` — expired ${fmtDate(u.subscription.expirationDate)}` : ''),
      paid
        ? h('button.btn.secondary', { type: 'button', on: { click: () => subscribe('/billing/portal') } }, 'Manage subscription')
        : store.config.billingEnabled
          ? h('button.btn', { type: 'button', on: { click: () => subscribe('/billing/subscribe') } }, 'Subscribe for archive access')
          : h('p.small.muted', 'Paid subscriptions (archive access) are coming soon.'),

      h('h2', { style: { marginTop: '1.5rem' } }, 'Daily puzzle'),
      h('div.stats',
        stat('Played', u.dailyGamesPlayed),
        stat('Play streak', u.playStreak),
        stat('Wins', u.dailyGamesWon),
        stat('Win streak', u.winStreak),
        stat('Win %', `${u.winPercentage}%`),
      ),

      h('h2', 'Head-to-head'),
      h('table',
        h('thead', h('tr', h('th', 'Mode'), h('th', 'Rating'), h('th', 'Wins'), h('th', 'Losses'), h('th', 'Draws'), h('th', 'Games'))),
        h('tbody',
          h('tr', h('td', 'Standard'), h('td', u.standardELO), h('td', u.standardWins), h('td', u.standardLosses), h('td', u.standardDraws), h('td', total(u.standardWins, u.standardLosses, u.standardDraws))),
          h('tr', h('td', 'Blitz'), h('td', u.blitzELO), h('td', u.blitzWins), h('td', u.blitzLosses), h('td', u.blitzDraws), h('td', total(u.blitzWins, u.blitzLosses, u.blitzDraws))),
        ),
      ),
    ),
  );
}
