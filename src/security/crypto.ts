import { scrypt as nodeScrypt } from "node:crypto";

const SCRYPT_COST = 2 ** 13;
const SCRYPT_BLOCK_SIZE = 8;
const SCRYPT_PARALLELIZATION = 10;
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_KEY_BYTES = 32;
const SCRYPT_MAX_MEMORY_BYTES = 16 * 1024 * 1024;
const LEGACY_PBKDF2_MIN_ITERATIONS = 1;
const LEGACY_PBKDF2_MAX_ITERATIONS = 100_000;

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

function fromHex(value: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})+$/i.test(value)) return new Uint8Array();
  return new Uint8Array(value.match(/.{2}/g)!.map((byte) => Number.parseInt(byte, 16)));
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return toHex(new Uint8Array(digest));
}

export function randomToken(bytes = 32): string {
  const data = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...data)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function deriveScrypt(password: string, salt: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    nodeScrypt(password, salt, SCRYPT_KEY_BYTES, {
      N: SCRYPT_COST,
      r: SCRYPT_BLOCK_SIZE,
      p: SCRYPT_PARALLELIZATION,
      maxmem: SCRYPT_MAX_MEMORY_BYTES,
    }, (error, derived) => {
      if (error) reject(error);
      else resolve(new Uint8Array(derived));
    });
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(SCRYPT_SALT_BYTES));
  const derived = await deriveScrypt(password, salt);
  return `scrypt-v1$${SCRYPT_COST}$${SCRYPT_BLOCK_SIZE}$${SCRYPT_PARALLELIZATION}$${toHex(salt)}$${toHex(derived)}`;
}

async function verifyLegacyPbkdf2(password: string, stored: string): Promise<boolean> {
  const [scheme, iterationText, saltHex, digestHex, extra] = stored.split("$");
  if (scheme !== "pbkdf2-sha256" || !iterationText || !saltHex || !digestHex || extra !== undefined) return false;
  const iterations = Number(iterationText);
  // Cloudflare Workers rejects PBKDF2 iteration counts above 100,000.
  // Older higher-count records are rejected without invoking the unsupported runtime path.
  if (!Number.isSafeInteger(iterations) || iterations < LEGACY_PBKDF2_MIN_ITERATIONS || iterations > LEGACY_PBKDF2_MAX_ITERATIONS) return false;
  const saltBytes = fromHex(saltHex);
  const expected = fromHex(digestHex);
  if (saltBytes.length !== SCRYPT_SALT_BYTES || expected.length !== SCRYPT_KEY_BYTES) return false;
  const salt = new ArrayBuffer(saltBytes.byteLength);
  new Uint8Array(salt).set(saltBytes);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const derived = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    key,
    SCRYPT_KEY_BYTES * 8,
  );
  return constantTimeEqual(new Uint8Array(derived), expected);
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts[0] === "pbkdf2-sha256") return verifyLegacyPbkdf2(password, stored);
  if (parts.length !== 6 || parts[0] !== "scrypt-v1") return false;

  const cost = Number(parts[1]);
  const blockSize = Number(parts[2]);
  const parallelization = Number(parts[3]);
  if (!parts[4] || !parts[5]) return false;
  const saltBytes = fromHex(parts[4]);
  const expected = fromHex(parts[5]);
  if (cost !== SCRYPT_COST || blockSize !== SCRYPT_BLOCK_SIZE || parallelization !== SCRYPT_PARALLELIZATION) return false;
  if (saltBytes.length !== SCRYPT_SALT_BYTES || expected.length !== SCRYPT_KEY_BYTES) return false;
  const derived = await deriveScrypt(password, saltBytes);
  return constantTimeEqual(derived, expected);
}

export function constantTimeEqual(left: string | Uint8Array, right: string | Uint8Array): boolean {
  const a = typeof left === "string" ? new TextEncoder().encode(left) : left;
  const b = typeof right === "string" ? new TextEncoder().encode(right) : right;
  let mismatch = a.length ^ b.length;
  const max = Math.max(a.length, b.length);
  for (let index = 0; index < max; index += 1) mismatch |= (a[index] ?? 0) ^ (b[index] ?? 0);
  return mismatch === 0;
}
