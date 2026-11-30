import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const USERNAME = /^[a-z][a-z0-9_-]{2,31}$/;
const ACCOUNT_DIR = 'data/accounts';

function derive(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => scrypt(password, salt, 64, (error, key) => {
    if (error) reject(error);
    else resolve(key);
  }));
}

export async function addAccount(username: string, dir = process.env.ACCOUNT_DATA_DIR || ACCOUNT_DIR): Promise<string> {
  if (!USERNAME.test(username)) throw new Error('账号须为 3–32 位小写字母、数字、下划线或连字符，并以字母开头');
  const password = randomBytes(24).toString('base64url');
  const salt = randomBytes(16).toString('hex');
  const hash = (await derive(password, salt)).toString('hex');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, `${username}.json`), JSON.stringify({ salt, hash }), { mode: 0o600, flag: 'wx' });
  return password;
}

export async function verifyAccount(username: string, password: string, dir = process.env.ACCOUNT_DATA_DIR || ACCOUNT_DIR): Promise<boolean> {
  let account: { salt: string; hash: string } | undefined;
  if (USERNAME.test(username)) {
    try {
      account = JSON.parse(await readFile(join(dir, `${username}.json`), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const key = await derive(password, account?.salt ?? 'unknown-account-salt');
  return timingSafeEqual(key, account ? Buffer.from(account.hash, 'hex') : Buffer.alloc(64)) && !!account;
}
