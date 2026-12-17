// Runs the app against a throwaway in-memory MongoDB with one sample puzzle,
// for trying the UI without touching the real database: node test/demo-server.mjs
import { MongoMemoryServer } from 'mongodb-memory-server';

const mongo = await MongoMemoryServer.create();
process.env.DATABASE = `${mongo.getUri()}redactopedia_demo`;
process.env.PORT = process.env.DEMO_PORT || '3100';
process.env.ADMIN_PASSWORD = 'demo';
await import('../server/index.js');
const { db } = await import('../server/db.js');
const { today, addDays } = await import('../server/util/time.js');
const sample = [
  ['Frida Kahlo', 'Arts', 'Magdalena Carmen Frida Kahlo y Calderón (6 July 1907 – 13 July 1954) was a Mexican painter known for her many portraits, self-portraits, and works inspired by the nature and artifacts of Mexico. Inspired by the country\'s popular culture, she employed a naïve folk art style to explore questions of identity, postcolonialism, gender, class, and race in Mexican society.\n\nKahlo\'s work has been celebrated internationally as emblematic of Mexican national and indigenous traditions and by feminists for what is seen as its uncompromising depiction of the female experience and form.'],
  ['Coffee', 'Lifestyle', 'Coffee is a beverage brewed from roasted, ground coffee beans. Darkly colored, bitter, and slightly acidic, coffee has a stimulating effect on humans, primarily due to its caffeine content. It has the highest sales in the world market for hot drinks.'],
];
await db.puzzles.insertMany(sample.map(([title, category, text], i) => ({
  _id: i + 1, title, titleLower: title.toLowerCase(), category, text,
  date: addDays(today(), i === 0 ? 0 : -1), approved: true, overrides: { forceRedact: [], forceReveal: [] },
})));
await db.counters.insertOne({ _id: 'puzzle', seq: sample.length });
console.log(`Demo ready: http://localhost:${process.env.PORT}  (admin password: demo)`);
