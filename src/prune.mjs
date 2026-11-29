// Deletes saved spot-check results older than 3 days.
import fs from 'node:fs';
const dir = new URL('../state/spot/', import.meta.url);
for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
  try { const at = JSON.parse(fs.readFileSync(new URL(f, dir), 'utf8')).checkedAtMs || 0; if (Date.now() - at > 3 * 864e5) fs.unlinkSync(new URL(f, dir)); } catch { fs.unlinkSync(new URL(f, dir)); }
}
