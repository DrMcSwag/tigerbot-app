// Private alert details (phone channel, email) never sit in this public repo in readable form.
// The app locks them with the public key in pubkey.json; only the engine, holding the TIGERBOT_KEY secret, can open them.
import crypto from 'node:crypto';

const INFO = Buffer.from('tigerbot-alert-v1');
function keyFromPass(pass) {
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(crypto.scryptSync(String(pass), 'tigerbot-v1', 32, { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 }));
  return ecdh;
}
export function publicKey(pass) { return keyFromPass(pass).getPublicKey().toString('base64url'); }

// Returns the unlocked object, or null when there is nothing to open or it cannot be opened.
export function open(blob, pass = process.env.TIGERBOT_KEY) {
  try {
    if (!pass || !blob || !String(blob).startsWith('v1.')) return null;
    const buf = Buffer.from(String(blob).slice(3), 'base64url');
    const eph = buf.subarray(0, 65), iv = buf.subarray(65, 77), ct = buf.subarray(77, buf.length - 16), tag = buf.subarray(buf.length - 16);
    const key = Buffer.from(crypto.hkdfSync('sha256', keyFromPass(pass).computeSecret(eph), eph, INFO, 32));
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv); d.setAuthTag(tag);
    return JSON.parse(Buffer.concat([d.update(ct), d.final()]).toString('utf8'));
  } catch { return null; }
}

if (process.argv[2] === 'pubkey') {
  if (!process.env.TIGERBOT_KEY) { console.error('TIGERBOT_KEY secret is not set.'); process.exit(1); }
  console.log(JSON.stringify({ v: 1, key: publicKey(process.env.TIGERBOT_KEY) }));
}
