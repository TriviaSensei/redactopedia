import { api, clear, h, modal, toast } from './ui.js';
import { connectSocket, store } from './store.js';
import { homeView } from './views/home.js';
import { playView } from './views/play.js';
import { archiveView } from './views/archive.js';
import { profileView } from './views/profile.js';
import { h2hView } from './views/h2h.js';
import { closeTip } from './puzzleView.js';

const routes = [
  [/^\/?$/, homeView],
  [/^\/daily$/, (el) => playView(el, { daily: true })],
  [/^\/puzzle\/(\d+)$/, (el, [, id]) => playView(el, { id: Number(id) })],
  [/^\/archive$/, archiveView],
  [/^\/profile$/, profileView],
  [/^\/h2h$/, h2hView],
];

const app = document.getElementById('app');
let cleanup = null;

async function route() {
  closeTip();
  cleanup?.();
  cleanup = null;
  const path = location.pathname.replace(/(.)\/+$/, '$1') || '/';
  const match = routes.find(([re]) => re.test(path));
  clear(app);
  if (!match) {
    app.append(h('div.doc', h('h1', 'File not found'), h('p', h('a', { href: '/' }, 'Return to headquarters'))));
    return;
  }
  try {
    cleanup = (await match[1](app, path.match(match[0]))) || null;
  } catch (e) {
    console.error(e);
    clear(app, h('div.doc', h('h1', 'Something went wrong'), h('p.error', e.message)));
  }
  app.focus({ preventScroll: true });
}

function renderHeader() {
  const el = document.getElementById('header-right');
  const u = store.user;
  clear(
    el,
    h('span.online-pill', { title: 'Players online now' }, h('span.online-dot', { 'aria-hidden': 'true' }), `${store.online} online`),
    u
      ? [
          h('a', { href: '/profile', 'aria-label': `Profile: ${u.displayName}` }, h('span', { 'aria-hidden': 'true' }, u.avatar), ' ', u.displayName),
          h('button.link', { type: 'button', on: { click: logout } }, 'Log out'),
        ]
      : h('button.btn.small.secondary', { type: 'button', style: { color: '#f3eedf', borderColor: '#f3eedf' }, on: { click: () => openLogin() } }, 'Log in / Sign up'),
  );
}

function renderFooter() {
  const c = store.config;
  clear(
    document.getElementById('footer'),
    h('p', 'Puzzle text is adapted from Wikipedia (CC BY-SA 4.0). Word matching uses ',
      h('a', { href: 'https://github.com/michmech/lemmatization-lists', rel: 'noopener', target: '_blank' }, 'lemmatization-lists'),
      ' (ODbL).'),
    c.donateLink ? h('p', h('a', { href: c.donateLink, rel: 'noopener', target: '_blank' }, 'Support Redactopedia')) : null,
  );
}

async function logout() {
  await api('/auth/logout', { method: 'POST' });
  await store.refreshUser();
  toast('Logged out.');
  route();
}

/** Login / sign-up dialog. Resolves when closed. */
export function openLogin(message) {
  return new Promise((resolve) => {
    modal(
      (close) => {
        const err = h('p.error', { role: 'alert' });
        const body = h('div');
        const tabLogin = h('button', { type: 'button', role: 'tab' }, 'Log in');
        const tabSignup = h('button', { type: 'button', role: 'tab' }, 'Create account');
        const done = async (user) => {
          store.set({ user });
          await store.refreshUser();
          toast(`Welcome, ${user.displayName}.`);
          close();
          route();
        };
        const submit = (path, fields) => async (e) => {
          e.preventDefault();
          err.textContent = '';
          const data = Object.fromEntries(fields.map((f) => [f, e.target.elements[f].value]));
          try {
            const { user } = await api(path, { method: 'POST', body: data });
            await done(user);
          } catch (ex) {
            err.textContent = ex.message;
          }
        };
        const field = (name, label, type = 'text', extra = {}) =>
          h('div.field', h('label', { for: `f-${name}` }, label), h('input', { id: `f-${name}`, name, type, required: true, ...extra }));
        const show = (which) => {
          tabLogin.setAttribute('aria-selected', String(which === 'login'));
          tabSignup.setAttribute('aria-selected', String(which === 'signup'));
          err.textContent = '';
          clear(
            body,
            which === 'login'
              ? h('form', { on: { submit: submit('/auth/login', ['email', 'password']) } },
                  field('email', 'E-mail', 'email', { autocomplete: 'email' }),
                  field('password', 'Password', 'password', { autocomplete: 'current-password' }),
                  h('button.btn', { type: 'submit' }, 'Log in'))
              : h('form', { on: { submit: submit('/auth/signup', ['email', 'displayName', 'password']) } },
                  field('email', 'E-mail', 'email', { autocomplete: 'email' }),
                  field('displayName', 'Display name (3-20 letters, numbers, _ or -)', 'text', { minlength: 3, maxlength: 20, pattern: '[A-Za-z0-9_\\-]{3,20}' }),
                  field('password', 'Password (8+ characters)', 'password', { minlength: 8, autocomplete: 'new-password' }),
                  h('button.btn', { type: 'submit' }, 'Create account')),
          );
        };
        tabLogin.addEventListener('click', () => show('login'));
        tabSignup.addEventListener('click', () => show('signup'));
        show('login');

        const googleBox = h('div', { style: { marginTop: '1rem' } });
        if (store.config.googleClientId) {
          googleBox.append(h('p.small.muted', 'Or continue with Google:'), h('div#gsi-btn'));
          loadGoogle().then(() => {
            window.google.accounts.id.initialize({
              client_id: store.config.googleClientId,
              callback: async ({ credential }) => {
                try {
                  const { user } = await api('/auth/google', { method: 'POST', body: { credential } });
                  await done(user);
                } catch (ex) {
                  err.textContent = ex.message;
                }
              },
            });
            window.google.accounts.id.renderButton(document.getElementById('gsi-btn'), { theme: 'outline', size: 'large' });
          });
        }
        return [
          h('h2', 'Agent credentials'),
          message ? h('p', message) : null,
          h('div.tabs', { role: 'tablist' }, tabLogin, tabSignup),
          body,
          err,
          googleBox,
        ];
      },
      { label: 'Log in or create an account', onClose: resolve },
    );
  });
}

let googlePromise;
function loadGoogle() {
  googlePromise ||= new Promise((resolve, reject) => {
    const s = h('script', { src: 'https://accounts.google.com/gsi/client', async: true });
    s.onload = resolve;
    s.onerror = reject;
    document.head.append(s);
  });
  return googlePromise;
}

async function init() {
  const [cfg] = await Promise.all([api('/config'), store.refreshUser()]);
  store.set({ config: cfg, online: cfg.online });
  connectSocket();
  store.subscribe(renderHeader);
  renderHeader();
  renderFooter();
  // Old links used "#/daily"; move them to "/daily".
  if (location.hash.startsWith('#/')) history.replaceState(null, '', location.hash.slice(1));
  window.addEventListener('popstate', route);
  document.addEventListener('click', followLink);
  route();
}

/** Opens a page of the app without reloading it. */
export function navigate(to) {
  if (to !== location.pathname + location.search) history.pushState(null, '', to);
  window.scrollTo(0, 0);
  route();
}

// Same-site links switch pages in place; new tabs, downloads, other sites and "#app" anchors behave as usual.
function followLink(e) {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = e.target.closest?.('a[href]');
  if (!a || (a.target && a.target !== '_self') || a.hasAttribute('download')) return;
  const url = new URL(a.href, location.href);
  if (url.origin !== location.origin || url.pathname.startsWith('/admin') || url.pathname.startsWith('/api')) return;
  if (url.pathname === location.pathname && url.search === location.search && url.hash) return;
  e.preventDefault();
  navigate(url.pathname + url.search);
}

init();
