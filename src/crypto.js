const encoder = new TextEncoder();
const decoder = new TextDecoder();
const b64 = bytes => { let s=''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const b64url = bytes => b64(bytes).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const unb64url = s => { const x=s.replace(/-/g,'+').replace(/_/g,'/'); return unb64(x + '='.repeat((4-x.length%4)%4)); };
export async function encryptMessage(plaintext) {
  const key = await crypto.subtle.generateKey({name:'AES-GCM',length:256}, true, ['encrypt','decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM',iv}, key, encoder.encode(plaintext)));
  const rawKey = new Uint8Array(await crypto.subtle.exportKey('raw', key));
  return {ciphertext:b64(ciphertext), iv:b64(iv), keyFragment:b64url(rawKey)};
}
export async function decryptMessage(encrypted, fragment) {
  const raw = unb64url(fragment);
  if (raw.length !== 32) throw new Error('The secure link does not contain a valid 256-bit key. Open the original complete link.');
  const key = await crypto.subtle.importKey('raw', raw, {name:'AES-GCM'}, false, ['decrypt']);
  const clear = await crypto.subtle.decrypt({name:'AES-GCM',iv:unb64(encrypted.iv)}, key, unb64(encrypted.ciphertext));
  return decoder.decode(clear);
}
