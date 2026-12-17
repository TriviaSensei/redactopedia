# Redactopedia

A redacted-encyclopedia guessing game: a daily single-player puzzle, a paid
archive, and real-time head-to-head play (standard and blitz).

- Backend: Node.js (Express 5), Socket.IO, MongoDB (official driver)
- Frontend: vanilla JS modules, no build step (`public/`)

## Running locally

```sh
npm install
npm start            # http://localhost:3000 (uses config.env)
npm test             # unit tests (puzzle engine, head-to-head rules)
node test/smoke.mjs  # end-to-end test on an in-memory MongoDB (needs internet for Wikipedia)
node test/demo-server.mjs  # try the UI on a throwaway in-memory DB (admin password: demo)
npm run load         # load test: ~850 simulated players on an in-memory DB (see "Capacity")
```

The admin page is at `/admin` (password: `ADMIN_PASSWORD`). Approving a puzzle gives it
the next puzzle number and the next free date (today if today has none).

Scheduling (`server/game/schedule.js`):
- Two days in a row never share a category. Whenever puzzles are approved, edited or
  unapproved (and at startup and each midnight), upcoming puzzles swap *content*
  between days so each puzzle number stays tied to its date. Today and past days never
  change. The order is otherwise kept as close to the approval order as possible.
- If a day arrives with no approved puzzle, the longest-waiting queue candidate whose
  category differs from the neighbouring days is approved automatically (marked
  `autoApproved: true`). If the queue is empty, it is refilled from Wikipedia first.
  Set `AUTO_APPROVE_DAILY=false` to turn this off.
- Unapproving a puzzle that hasn't run yet sends it back to the queue, and later
  puzzles move up a day.

See `config.env.example` for every setting. Optional ones: `JWT_SECRET`,
`PUBLIC_URL`, `GOOGLE_CLIENT_ID`, `STRIPE_SECRET_KEY`, `STRIPE_PRICE_ID`,
`STRIPE_WEBHOOK_SECRET` (point a Stripe webhook at `/api/stripe/webhook` with the
`checkout.session.completed` and `customer.subscription.*` events).

## Things you can edit

| What | Where |
|---|---|
| "Always revealed" words (rules 1a-1f) | `server/config/wordLists.json`: `alwaysRevealed` shows even in titles; `commonRevealed` shows unless the word is in the title |
| Candidate generator: obscurity threshold, blocked titles, sensitive terms, category mapping | `server/config/generator.json` |
| Hand-picked candidate titles (representation) | `server/config/seedCandidates.json` |
| Timers and limits for head-to-head | constants at the top of `server/h2h/match.js` |

## Data model

The four requested collections, plus four supporting ones:

- **Users**: as specified, plus `displayNameLower` (case-insensitive uniqueness),
  `passwordHash` or `googleId`, and `lastPlayDate`/`lastWinDate` (to keep streaks).
  Ratings start at 1200 (K = 32).
- **Subscriptions**: `userId`, `subscriptionId` (Stripe), `expirationDate`, plus `customerId` and `status`.
  One document per user, updated in place when they resubscribe, so `Users.subscriptionId` never changes.
- **Puzzles**: integer `_id` = puzzle number; `category`, `title`, `text`, `date`
  (`YYYY-MM-DD` in New York time), `approved`, and `overrides` (`forceRedact`, `forceReveal`, and optionally `important`: when absent, important words are detected automatically; when present, even empty, the list is used as is).
- **DailyResults**: `userId`, `puzzleId`, `score` (null until finished), plus the
  game's action log so a game can be resumed on any device.
- **HeadToHeadPuzzles** (suggested addition): approved puzzles reserved for head-to-head
  (and possibly free play later). Same fields as Puzzles but no date; numbered separately
  (H2H #1, #2, ...). Approving with "Auto group" sends a puzzle to daily or head-to-head so
  that, within each category, about `dailyShare` (`server/config/generator.json`, default
  0.25, i.e. 1 daily : 3 head-to-head) are daily. The admin can also pick a group, or move
  puzzles between groups (moving an upcoming daily puzzle closes the gap in the schedule).
- **PuzzleCandidates** (suggested addition): the approval queue (max 100). Candidates
  are kept apart from Puzzles so that unapproved items don't use up puzzle numbers.
- **RejectedTitles**: a TTL index removes each entry after 183 days, so the title can be suggested again.
- **HeadToHeadGames**: finished match records.
- **Counters**: the puzzle-number sequence.

## How the rules were interpreted

- **Matching** uses the lemmatization list (ODbL). Two words match if they share a
  lemma, after lower-casing, removing accents and a possessive `'s`. Numbers match by
  value (`1,000` = `1000`, `3` ≠ `3.14`); `1990s` and `4th` count as ordinary words.
- **Title words** are words in the article text that match any redacted title word.
- **Important words** are other words that would give a title word away (`givesAway` in `server/game/puzzle.js`). They can only be revealed by guessing, and their letters are left out of the score calculation, like title words. In head-to-head they are not counted as "non-title words left", so the endgame starts once every clickable word is revealed.
  Both the title line and these words are drawn as striped red bars.
- **Score**: only letters uncovered with **Reveal** (or by automatic reveals) lower
  the score. Letters uncovered by correct guesses never count against you.
  Repeating a guess, or guessing a word that is already showing, gives a warning and nothing else.
- **Daily streaks** count only games played on the puzzle's own date. Signed-out
  players can play today's puzzle; their progress is kept in the browser.
- **Head-to-head standard**: after a player has used both non-title bonus actions, a
  correct non-title guess still reveals the word, but the clock keeps running. Strikes
  reset each round. The free reveal after a third strike is offered before the
  opponent's turn starts, has the normal 20 seconds, and can be skipped. A player who is
  disconnected for 45 seconds forfeits.
- **Blitz**: guessing a word that isn't in the title ends the buzz, but the word is still revealed if it appears in the article.
  The final window is 15 seconds (III.7 says 15 seconds, while III.5.iii mentions a
  "10-second" timer; I used 15). The final window pauses while someone is buzzed in.
- **Puzzles for head-to-head** come only from the head-to-head group (HeadToHeadPuzzles),
  never from daily puzzles. Rated games use a different category each round, so only
  categories that have head-to-head puzzles are offered.
- The spec's create-game line "The game creator may choose whether the game is…" was
  cut off; I took it to mean standard vs. blitz.

## Deploying (AWS)

Set the variables above as environment variables, with `NODE_ENV=production`, so that
cookies are marked Secure. Head-to-head games are kept in memory, so run one instance,
or use sticky sessions plus a Socket.IO adapter if you scale out. The app trusts one
proxy hop, which covers an ALB.

## Capacity

`test/load.mjs` starts the server in its own process on an in-memory database and plays
against it with simulated players: head-to-head pairs, daily-puzzle solvers, lobby
watchers and open games. It prints response times and how busy the server was. Options
are listed at the top of the file, for example
`node test/load.mjs --h2h=2000 --daily=1000 --think=2000`; add `--profile=1` to save a
CPU profile in `test/profiles/`.

Measured on a development PC (Dec 2026), with a move every ~3 s per player:

| Players at once | Server busy | Head-to-head move, p95 | Daily request, p95 |
|---|---|---|---|
| 850   | 16%  | 2.5 ms | 7.5 ms |
| 3,500 (a move every ~2 s) | 97% | 177 ms | 559 ms |

One instance therefore stays fast up to roughly 2,000–3,000 players at once. Beyond
that, scale out as described under "Deploying". To keep a busy lobby cheap, the open-game
list is sent at most once a second, only to players looking at the lobby, and lists the
100 newest games.

## Credits

Puzzle text is adapted from Wikipedia (CC BY-SA 4.0). Word matching uses
[michmech/lemmatization-lists](https://github.com/michmech/lemmatization-lists) (ODbL).
