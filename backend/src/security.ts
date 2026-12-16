import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt) as (p: string, s: Buffer, n: number) => Promise<Buffer>;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await scryptAsync(password, salt, 64)).toString('hex')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hash] = stored.split(':');
  const actual = await scryptAsync(password, Buffer.from(salt, 'hex'), 64);
  return timingSafeEqual(actual, Buffer.from(hash, 'hex'));
}

export const newToken = () => randomBytes(32).toString('base64url');
export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

export const ROLES = ['OWNER', 'MANAGER', 'RECEPTION', 'HOUSEKEEPING', 'ACCOUNTANT'] as const;
export type Role = (typeof ROLES)[number];

const PERMISSIONS = {
  'dashboard:read':     ['OWNER', 'MANAGER', 'RECEPTION', 'ACCOUNTANT'],
  'room:read':          ['OWNER', 'MANAGER', 'RECEPTION', 'HOUSEKEEPING', 'ACCOUNTANT'],
  'room:manage':        ['OWNER', 'MANAGER'],
  'guest:read':         ['OWNER', 'MANAGER', 'RECEPTION'],
  'guest:write':        ['OWNER', 'MANAGER', 'RECEPTION'],
  'reservation:read':   ['OWNER', 'MANAGER', 'RECEPTION', 'ACCOUNTANT'],
  'reservation:write':  ['OWNER', 'MANAGER', 'RECEPTION'],
  'folio:write':        ['OWNER', 'MANAGER', 'RECEPTION', 'ACCOUNTANT'],
  'folio:refund':       ['OWNER', 'MANAGER', 'ACCOUNTANT'],
  'checkout:unpaid':    ['OWNER', 'MANAGER'],
  'finance:read':       ['OWNER', 'MANAGER', 'ACCOUNTANT'],
  'analytics:read':     ['OWNER', 'MANAGER', 'ACCOUNTANT'],
  'housekeeping:read':  ['OWNER', 'MANAGER', 'RECEPTION', 'HOUSEKEEPING'],
  'housekeeping:work':  ['OWNER', 'MANAGER', 'HOUSEKEEPING'],
  'housekeeping:assign':['OWNER', 'MANAGER'],
  'staff:manage':       ['OWNER'],
  'settings:manage':    ['OWNER'],
  'billing:manage':     ['OWNER'],
  'rates:manage':       ['OWNER', 'MANAGER'],
  'restriction:override': ['OWNER', 'MANAGER'],
  'audit:read':         ['OWNER', 'MANAGER', 'ACCOUNTANT'],
  'audit:close':        ['OWNER', 'MANAGER', 'ACCOUNTANT'],
  'audit:override':     ['OWNER'],
} satisfies Record<string, Role[]>;

export type Permission = keyof typeof PERMISSIONS;
export const permissionsFor = (role: Role) => (Object.keys(PERMISSIONS) as Permission[]).filter((p) => can(role, p));
export const can = (role: Role, permission: Permission) => (PERMISSIONS[permission] as Role[]).includes(role);
