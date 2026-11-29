// Prints how many watches are live right now (optionally: for one owner). No dependencies, so workflows can call it before installing anything.
import fs from 'node:fs';
import { nowCT, expandDates } from './util.mjs';
const doc = JSON.parse(fs.readFileSync(new URL(`../${process.env.TIGERBOT_WATCHES || 'watches.json'}`, import.meta.url), 'utf8'));
const now = nowCT(); const owner = process.argv[2];
console.log((doc.watches || []).filter((w) => w.active && !(w.until && now >= w.until) && expandDates(w.dates).some((d) => d >= now.slice(0, 10)) && (!owner || (w.owner || 'owner') === owner)).length);
