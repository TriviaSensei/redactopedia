import { api, clear, fmtDate, h, toast } from './ui.js';
import { legend, nestTokens, renderTokens } from './puzzleView.js';

const app = document.getElementById('app');
const logoutBtn = document.getElementById('logout');
let categories = [];
let tab = 'queue';

logoutBtn.addEventListener('click', async () => {
	await api('/admin/logout', { method: 'POST' });
	location.reload();
});

async function start() {
	try {
		({ categories } = await api('/admin/session'));
	} catch {
		return renderLogin();
	}
	logoutBtn.hidden = false;
	renderShell();
}

function renderLogin() {
	const err = h('p.error', { role: 'alert' });
	clear(
		app,
		h(
			'div.doc',
			{ style: { maxWidth: '460px', margin: '0 auto' } },
			h('h1', 'Admin access'),
			h(
				'form',
				{
					on: {
						submit: async (e) => {
							e.preventDefault();
							try {
								await api('/admin/login', {
									method: 'POST',
									body: { password: e.target.elements.pw.value },
								});
								start();
							} catch (ex) {
								err.textContent = ex.message;
							}
						},
					},
				},
				h(
					'div.field',
					h('label', { for: 'pw' }, 'Password'),
					h('input', {
						id: 'pw',
						name: 'pw',
						type: 'password',
						required: true,
						autocomplete: 'current-password',
					}),
				),
				h('button.btn', { type: 'submit' }, 'Enter'),
				err,
			),
		),
	);
	app.querySelector('input').focus();
}

function renderShell() {
	const tabs = h(
		'div.tabs',
		{ role: 'tablist' },
		['queue', 'puzzles'].map((t) =>
			h(
				'button',
				{
					type: 'button',
					role: 'tab',
					'aria-selected': String(t === tab),
					on: {
						click: () => {
							tab = t;
							renderShell();
						},
					},
				},
				t === 'queue' ? 'Approval queue' : 'Approved puzzles',
			),
		),
	);
	const body = h('div');
	clear(app, h('div.doc', tabs, body));
	if (tab === 'queue') queueTab(body);
	else puzzlesTab(body);
}

// ---------------- queue ----------------

async function queueTab(body) {
	let { items } = await api('/admin/queue');
	let selected = items[0]?._id || null;

	const listEl = h('ul.queue-list', { 'aria-label': 'Candidates' });
	const editor = h('div');
	const countEl = h('span');
	const fillBtn = h(
		'button.btn.small',
		{ type: 'button', on: { click: fill } },
		'Fetch 20 candidates',
	);

	const addForm = h(
		'form.row',
		{
			on: {
				submit: async (e) => {
					e.preventDefault();
					const f = e.target.elements;
					try {
						const { item } = await api('/admin/queue/add', {
							method: 'POST',
							body: { title: f.title.value, category: f.category.value },
						});
						f.title.value = '';
						items.push(item);
						selected = item._id;
						renderList();
						renderEditor();
					} catch (ex) {
						toast(ex.message, 'err');
					}
				},
			},
		},
		h('label.sr-only', { for: 'add-title' }, 'Wikipedia title'),
		h('input', {
			id: 'add-title',
			name: 'title',
			type: 'text',
			placeholder: 'Exact Wikipedia title',
			required: true,
		}),
		h('label.sr-only', { for: 'add-cat' }, 'Category'),
		categorySelect('category', 'Lifestyle', 'add-cat'),
		h('button.btn.small', { type: 'submit' }, 'Add'),
	);

	clear(
		body,
		h('div.row.spread', h('h2', 'Approval queue ', countEl), fillBtn),
		h(
			'p.small.muted',
			"Candidates come from Wikipedia's Vital Articles plus a curated representation list, filtered for obscurity and sensitive topics. Rejected titles are not suggested again for 6 months.",
		),
		addForm,
		h('div.admin-grid', { style: { marginTop: '1rem' } }, listEl, editor),
	);

	async function fill() {
		fillBtn.disabled = true;
		fillBtn.textContent = 'Fetching…';
		try {
			const res = await api('/admin/queue/fill', {
				method: 'POST',
				body: { count: 20 },
			});
			toast(res.message);
			({ items } = await api('/admin/queue'));
			if (!selected) selected = items[0]?._id || null;
			renderList();
			renderEditor();
		} catch (e) {
			toast(e.message, 'err');
		} finally {
			fillBtn.disabled = false;
			fillBtn.textContent = 'Fetch 20 candidates';
		}
	}

	function renderList() {
		countEl.textContent = `(${items.length}/100)`;
		clear(
			listEl,
			items.length
				? items.map((it) =>
						h(
							'li',
							h(
								'button',
								{
									type: 'button',
									'aria-current': String(it._id === selected),
									on: {
										click: () => {
											selected = it._id;
											renderList();
											renderEditor();
										},
									},
								},
								h('b', it.title),
								h('br'),
								h('span.small', it.category),
							),
						),
					)
				: h('li.muted', { style: { padding: '0.5rem' } }, 'Queue is empty.'),
		);
	}

	// Remembered between candidates.
	const poolSelect = h(
		'select',
		{ 'aria-label': 'Group' },
		h('option', { value: 'auto' }, 'Auto group (keeps the split)'),
		h('option', { value: 'daily' }, 'Daily'),
		h('option', { value: 'h2h' }, 'Head-to-head'),
	);

	function renderEditor() {
		const it = items.find((i) => i._id === selected);
		if (!it) return clear(editor, h('p.muted', 'Select a candidate.'));
		puzzleEditor(editor, it, {
			titleEditable: true,
			buttons: (getFields) => [
				poolSelect,
				h(
					'button.btn',
					{
						type: 'button',
						on: {
							click: async () => {
								const res = await api(`/admin/queue/${it._id}/approve`, {
									method: 'POST',
									body: { ...getFields(), pool: poolSelect.value },
								});
								toast(
									res.pool === 'h2h'
										? `Approved for head-to-head as H2H #${res.puzzle._id}.`.trim()
										: `Approved as daily #${res.puzzle._id}, scheduled ${fmtDate(res.puzzle.date)}.${scheduleNote(res.schedule)}`,
								);
								next(it);
							},
						},
					},
					'Approve',
				),
				h(
					'button.btn.danger',
					{
						type: 'button',
						on: {
							click: async () => {
								await api(`/admin/queue/${it._id}/reject`, { method: 'POST' });
								toast(`Rejected "${it.title}".`);
								next(it);
							},
						},
					},
					'Reject',
				),
				h(
					'button.btn.secondary',
					{
						type: 'button',
						on: {
							click: async () => {
								const { item } = await api(`/admin/queue/${it._id}`, {
									method: 'PUT',
									body: getFields(),
								});
								Object.assign(it, item);
								toast('Saved.');
								renderList();
							},
						},
					},
					'Save draft',
				),
			],
		});
	}

	function next(it) {
		const idx = items.indexOf(it);
		items.splice(idx, 1);
		selected = items[Math.min(idx, items.length - 1)]?._id || null;
		renderList();
		renderEditor();
	}

	renderList();
	renderEditor();
}

function scheduleNote(s) {
	if (!s) return '';
	let note = s.moved
		? ` ${s.moved} scheduled puzzle${s.moved === 1 ? '' : 's'} swapped days so the category changes every day.`
		: '';
	if (s.clashes)
		note += ` Warning: ${s.clashes} pair${s.clashes === 1 ? '' : 's'} of days still share a category (too many puzzles in one category).`;
	return note;
}

// ---------------- approved puzzles ----------------

async function puzzlesTab(body) {
	const { items, h2h, counts, dailyShare, today } = await api('/admin/puzzles');
	const editor = h('div');
	const reload = () => puzzlesTab(body);

	const ratio = Math.round((1 - dailyShare) / dailyShare);
	const totals = (o) => Object.values(o).reduce((a, b) => a + b, 0);
	const splitTable = h(
		'table',
		h(
			'thead',
			h(
				'tr',
				h('th', 'Category'),
				h('th.num', 'Daily'),
				h('th.num', 'Head-to-head'),
			),
		),
		h(
			'tbody',
			categories.map((c) =>
				h(
					'tr',
					h('td', c),
					h('td.num', String(counts.daily[c] || 0)),
					h('td.num', String(counts.h2h[c] || 0)),
				),
			),
			h(
				'tr',
				h('td', h('b', 'Total')),
				h('td.num', h('b', String(totals(counts.daily)))),
				h('td.num', h('b', String(totals(counts.h2h)))),
			),
		),
	);

	const action = (label, fn) =>
		h(
			'button.btn.small.secondary',
			{ type: 'button', on: { click: fn } },
			label,
		);
	const dailyTable = h(
		'table',
		h(
			'thead',
			h(
				'tr',
				h('th', '#'),
				h('th', 'Date'),
				h('th', 'Title'),
				h('th', 'Category'),
				h('th', 'Status'),
				h('th', h('span.sr-only', 'Actions')),
			),
		),
		h(
			'tbody',
			items.map((p) =>
				h(
					'tr',
					h('td', p._id),
					h(
						'td',
						p.date
							? `${fmtDate(p.date)}${p.date === today ? ' (today)' : ''}`
							: '—',
					),
					h('td', p.title),
					h('td', p.category),
					h(
						'td',
						p.approved ? (p.date > today ? 'Scheduled' : 'Live') : 'Hidden',
					),
					h(
						'td.row',
						{ style: { gap: '0.3rem', flexWrap: 'nowrap' } },
						action('Edit', () => edit(p, 'daily')),
						p.approved && p.date > today
							? action('→ H2H', async () => {
									const r = await api(`/admin/puzzles/${p._id}/to-h2h`, {
										method: 'POST',
									});
									toast(
										`"${p.title}" moved to head-to-head; later days moved up.${scheduleNote(r.schedule)}`,
									);
									reload();
								})
							: null,
					),
				),
			),
		),
	);
	const h2hTable = h(
		'table',
		h(
			'thead',
			h(
				'tr',
				h('th', 'H2H #'),
				h('th', 'Title'),
				h('th', 'Category'),
				h('th', h('span.sr-only', 'Actions')),
			),
		),
		h(
			'tbody',
			h2h.map((p) =>
				h(
					'tr',
					h('td', p._id),
					h('td', p.title),
					h('td', p.category),
					h(
						'td.row',
						{ style: { gap: '0.3rem', flexWrap: 'nowrap' } },
						action('Edit', () => edit(p, 'h2h')),
						action('→ Daily', async () => {
							const r = await api(`/admin/h2h/${p._id}/to-daily`, {
								method: 'POST',
							});
							toast(
								`"${p.title}" is now daily #${r.puzzle._id}, ${fmtDate(r.puzzle.date)}.${scheduleNote(r.schedule)}`,
							);
							reload();
						}),
					),
				),
			),
		),
	);

	clear(
		body,
		h('h2', 'Approved puzzles'),
		h(
			'p.small.muted',
			`Daily and head-to-head puzzles are separate groups: head-to-head never uses daily puzzles. "Auto group" approvals keep about 1 daily for every ${ratio} head-to-head within each category.`,
		),
		h(
			'details',
			h(
				'summary',
				`Split by category: ${totals(counts.daily)} daily, ${totals(counts.h2h)} head-to-head`,
			),
			splitTable,
		),
		editor,
		h('h3', `Daily (${items.length})`),
		items.length ? dailyTable : h('p.muted', 'None yet.'),
		h('h3', `Head-to-head (${h2h.length})`),
		h2h.length ? h2hTable : h('p.muted', 'None yet.'),
	);

	function edit(p, pool) {
		const base =
			pool === 'h2h' ? `/admin/h2h/${p._id}` : `/admin/puzzles/${p._id}`;
		puzzleEditor(editor, p, {
			buttons: (getFields) => [
				h(
					'button.btn',
					{
						type: 'button',
						on: {
							click: async () => {
								const { item, schedule } = await api(base, {
									method: 'PUT',
									body: getFields(),
								});
								if (pool === 'h2h') {
									toast('Saved.');
								} else {
									toast(
										`Saved.${item._id !== p._id ? ` It moved to #${item._id}, ${fmtDate(item.date)}, so the category changes every day.` : scheduleNote(schedule)}`,
									);
									if (schedule?.moved) return reload();
								}
								Object.assign(p, item);
							},
						},
					},
					'Save',
				),
				h(
					'button.btn.secondary',
					{
						type: 'button',
						on: {
							click: async () => {
								const res = await api(base, {
									method: 'PUT',
									body: { approved: !p.approved },
								});
								toast(
									res.returnedToQueue
										? `"${p.title}" is back in the queue${pool === 'daily' ? '; later puzzles moved up a day' : ''}.`
										: p.approved
											? 'Hidden from play.'
											: 'Approved.',
								);
								reload();
							},
						},
					},
					pool === 'h2h' || p.date > today
						? 'Unapprove (back to queue)'
						: p.approved
							? 'Unapprove (hide)'
							: 'Re-approve',
				),
				h(
					'button.btn.secondary',
					{ type: 'button', on: { click: () => clear(editor) } },
					'Close',
				),
			],
		});
		editor.scrollIntoView({ behavior: 'smooth' });
	}
}
// ---------------- shared editor ----------------

function categorySelect(name, value, id) {
	return h(
		'select',
		{ name, id },
		categories.map((c) => h('option', { value: c, selected: c === value }, c)),
	);
}

function puzzleEditor(container, it, { buttons, titleEditable = false }) {
	const titleInput = titleEditable
		? h('input', {
				id: 'ed-title',
				type: 'text',
				value: it.title,
				maxlength: 200,
				autocomplete: 'off',
				spellcheck: 'false',
			})
		: null;
	const currentTitle = () =>
		titleInput
			? titleInput.value.replace(/\s+/g, ' ').trim() || it.title
			: it.title;
	const cat = categorySelect('category', it.category, 'ed-cat');
	const text = h(
		'textarea',
		{ id: 'ed-text', spellcheck: true, rows: 20 },
		it.text,
	);
	const noSuggest = {
		autocomplete: 'off',
		autocorrect: 'off',
		autocapitalize: 'off',
		spellcheck: 'false',
	};
	const redact = h('input', {
		id: 'ed-redact',
		type: 'text',
		...noSuggest,
		value: (it.overrides?.forceRedact || []).join(', '),
	});
	const reveal = h('input', {
		id: 'ed-reveal',
		type: 'text',
		...noSuggest,
		value: (it.overrides?.forceReveal || []).join(', '),
	});
	// Important words are detected automatically until the list is edited by hand.
	let importantAuto = !Array.isArray(it.overrides?.important);
	const important = h('input', {
		id: 'ed-important',
		type: 'text',
		...noSuggest,
		style: { flex: '1' },
		placeholder: 'none',
		value: importantAuto ? '' : it.overrides.important.join(', '),
	});
	const importantMode = h('span.small.muted');
	const showMode = () =>
		(importantMode.textContent = importantAuto
			? ' (detected automatically; edit to set by hand)'
			: ' (set by hand)');
	const resetImportant = h(
		'button.btn.small.secondary',
		{
			type: 'button',
			on: {
				click: () => {
					importantAuto = true;
					refresh();
				},
			},
		},
		'Detect automatically',
	);
	important.addEventListener('input', () => {
		importantAuto = false;
	});
	const chars = h('span.small.muted');
	const preview = h('div.preview', {
		style: {
			border: '1px dashed var(--ink-soft)',
			padding: '0.75rem',
			background: '#fffdf6',
		},
	});
	// Player view: redacted words become blank bars, exactly as in the game.
	let asPlayer = localStorage.getItem('rp_admin_player_view') === '1';
	let lastView = null;
	const playerToggle = h(
		'label.small',
		{ style: { fontWeight: 'normal', marginLeft: '1rem' } },
		h('input', {
			type: 'checkbox',
			checked: asPlayer,
			on: {
				change: (e) => {
					asPlayer = e.target.checked;
					localStorage.setItem('rp_admin_player_view', asPlayer ? '1' : '0');
					drawPreview();
				},
			},
		}),
		' Show as players see it (hide redacted words)',
	);
	const previewKey = h('span.small.muted');

	function drawPreview() {
		previewKey.textContent = asPlayer
			? ''
			: '(black = redacted, red = title word, blue = important word)';
		const v = lastView;
		if (!v) return;
		if (asPlayer) {
			let n = 0;
			const toGame = (toks) =>
				toks.map((t) =>
					t.s !== undefined || t.g !== undefined
						? t
						: t.r
							? {
									i: n++,
									n: t.w.length,
									t: t.t || undefined,
									m: t.m || undefined,
								}
							: { w: t.w },
				);
			clear(
				preview,
				h('div.puzzle-title', renderTokens(toGame(v.title))),
				legend(),
				h('div.puzzle-text', renderTokens(toGame(v.text))),
			);
			return;
		}
		const draw = (toks) =>
			nestTokens(toks, (t) =>
				t.s !== undefined
					? t.s
					: t.r
						? h(`span.r${t.t ? '.t' : t.m ? '.m' : ''}`, t.w)
						: t.w,
			);
		clear(
			preview,
			h(
				'div.puzzle-text',
				h('div', h('b', draw(v.title))),
				h('br'),
				draw(v.text),
			),
		);
	}

	const getFields = () => ({
		...(titleInput ? { title: currentTitle() } : {}),
		category: cat.value,
		text: text.value,
		overrides: {
			forceRedact: redact.value.split(','),
			forceReveal: reveal.value.split(','),
			...(importantAuto ? {} : { important: important.value.split(',') }),
		},
	});

	let timer;
	const refresh = () => {
		clearTimeout(timer);
		chars.textContent = `${text.value.length} characters`;
		showMode();
		timer = setTimeout(async () => {
			const f = getFields();
			const v = await api('/admin/preview', {
				method: 'POST',
				body: { title: currentTitle(), text: f.text, overrides: f.overrides },
			});
			if (importantAuto) important.value = v.autoImportant.join(', ');
			lastView = v;
			drawPreview();
		}, 300);
	};
	for (const el of [text, redact, reveal, important, titleInput].filter(
		Boolean,
	))
		el.addEventListener('input', refresh);

	const source = it.wikiTitle || it.title;
	const wiki = `https://en.wikipedia.org/wiki/${encodeURIComponent(source.replace(/ /g, '_'))}`;
	clear(
		container,
		h(
			'h2',
			it.title,
			' ',
			h(
				'a.small',
				{ href: wiki, target: '_blank', rel: 'noopener' },
				'Wikipedia ↗',
			),
		),
		source !== it.title
			? h('p.small.muted', `Wikipedia article: ${source}`)
			: null,
		titleInput
			? h(
					'div.field',
					h(
						'label',
						{ for: 'ed-title' },
						'Title (the answer players must guess; the Wikipedia link keeps the original article)',
					),
					titleInput,
				)
			: null,
		h(
			'p.small.muted',
			it.monthlyViews
				? `~${it.monthlyViews.toLocaleString()} views/month · `
				: '',
			it.gender && it.gender !== 'unknown'
				? `pronouns suggest ${it.gender} subject · `
				: '',
			it.date ? `runs ${fmtDate(it.date)}` : '',
		),
		h('div.row', h('label', { for: 'ed-cat' }, 'Category'), cat),
		h('div.field', h('label', { for: 'ed-text' }, 'Puzzle text ', chars), text),
		h(
			'div.field',
			h(
				'label',
				{ for: 'ed-redact' },
				'Always redact (comma-separated words that would otherwise show)',
			),
			redact,
		),
		h(
			'div.field',
			h(
				'label',
				{ for: 'ed-reveal' },
				'Always reveal (comma-separated words that would otherwise be redacted)',
			),
			reveal,
		),
		h(
			'div.field',
			h(
				'label',
				{ for: 'ed-important' },
				'Important words (comma-separated; not title words, but they give one away, so they can only be revealed by guessing)',
				importantMode,
			),
			h('div.row', important, resetImportant),
		),
		h('h3', 'Preview ', previewKey, playerToggle),
		preview,
		h('div.row', { style: { margin: '1rem 0' } }, buttons(getFields)),
		it.sourceText
			? h(
					'details',
					h('summary', 'Full Wikipedia introduction'),
					h('p.small', { style: { whiteSpace: 'pre-wrap' } }, it.sourceText),
				)
			: null,
	);
	refresh();
}

start();
