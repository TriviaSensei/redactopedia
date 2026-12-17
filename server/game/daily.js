import { config } from '../config.js';
import { modelFor, PuzzleState } from './puzzle.js';

export const WRONG_GUESS_PENALTY = 2;

/**
 * A daily/archive game is fully described by its puzzle plus the ordered list
 * of actions taken, so the server can rebuild it at any time:
 *   { type: 'reveal', id } | { type: 'guess', word } | { type: 'giveup' }
 * Only actions that changed the game are kept in the log.
 */
export class DailyGame {
	constructor(puzzle) {
		this.puzzle = puzzle;
		this.state = new PuzzleState(modelFor(puzzle));
		this.wrongGuesses = 0;
		this.history = []; // what the player sees in the "words" list
		this.actions = [];
		this.finished = false;
		this.won = false;
		this.gaveUp = false;
	}

	static replay(puzzle, actions = []) {
		const g = new DailyGame(puzzle);
		for (const a of actions) g.apply(a);
		return g;
	}

	currentScore() {
		const raw =
			1000 * this.state.ratio() - WRONG_GUESS_PENALTY * this.wrongGuesses;
		return Math.max(0, Math.round(raw));
	}

	finalScore() {
		if (!this.finished || !this.won) return 0;
		return Math.max(1, this.currentScore()); // a solve is always positive
	}

	/** Applies one action; returns an event describing what happened. */
	apply(action) {
		if (this.finished)
			return { status: 'invalid', message: 'This game is over.' };
		let ev;
		if (action?.type === 'reveal') {
			ev = this.state.reveal(Number(action.id));
			if (ev.status === 'revealed') {
				this.actions.push({ type: 'reveal', id: Number(action.id) });
				this.history.push({
					kind: 'revealed',
					word: ev.word,
					count: ev.ids.length,
				});
			}
		} else if (action?.type === 'guess') {
			ev = this.state.guess(action.word);
			if (ev.status === 'correct' || ev.status === 'wrong') {
				this.actions.push({ type: 'guess', word: ev.word });
				if (ev.status === 'wrong') this.wrongGuesses += 1;
				this.history.push({
					kind: ev.status,
					word: ev.word,
					count: ev.count || 0,
				});
			}
		} else if (action?.type === 'giveup') {
			this.actions.push({ type: 'giveup' });
			this.gaveUp = true;
			this.finish(false);
			return { status: 'gaveup' };
		} else {
			return { status: 'invalid', message: 'Unknown action.' };
		}

		if (this.state.titleSolved()) this.finish(true);
		else if (this.currentScore() <= 0) this.finish(false);
		return ev;
	}

	finish(won) {
		this.finished = true;
		this.won = won;
		this.state.revealAll();
	}

	view(highlight = []) {
		const v = {
			puzzleId: this.puzzle._id,
			category: this.puzzle.category,
			date: this.puzzle.date,
			...this.state.view(highlight),
			score: this.finished ? this.finalScore() : this.currentScore(),
			wrongGuesses: this.wrongGuesses,
			history: this.history,
			finished: this.finished,
			won: this.won,
		};
		if (this.finished) {
			v.answer = this.puzzle.title;
			v.wikiUrl = wikiUrl(this.puzzle.wikiTitle || this.puzzle.title);
			v.share = shareText(this.puzzle._id, v.score, this.puzzle.date);
		}
		return v;
	}
}

export function wikiUrl(title) {
	return `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`;
}

const GREEN = '🟩';
const BLACK = '⬛';
function remainderSquare(rem) {
	if (rem === 0) return '';
	if (rem < 25 && rem > 0) return '🟥';
	if (rem < 50) return '🟧';
	if (rem < 75) return '🟨';
	return '🟦';
}

/** "2026-12-10" -> "December 10, 2026" (the puzzle's own calendar date, whatever the server's time zone). */
export function shareDate(date) {
	if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return '';
	return new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', {
		timeZone: 'UTC',
		year: 'numeric',
		month: 'long',
		day: 'numeric',
	});
}

export function shareText(puzzleNumber, score, date) {
	const greens = Math.floor(score / 100);
	const row =
		GREEN.repeat(greens) +
		remainderSquare(score % 100) +
		BLACK.repeat(Math.floor((1000 - score) / 100));
	const when = shareDate(date);
	return `Redactopedia #${puzzleNumber}\n${when ? `${when}\n` : ''}${score} points\n${row}\n${config.publicUrl}`;
}
