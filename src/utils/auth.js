import { db } from '../db/db';

const LEGACY_SALT = 'petrol_pump_secure_offline_salt_v1';
const SESSION_KEY = 'PP_AUTH_SESSION';
const REMEMBER_USER_KEY = 'PP_REMEMBERED_USERNAME';
const PBKDF2_ITERATIONS = 100000;

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

function fromHex(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
  }
  return bytes;
}

/**
 * Computes a salted PBKDF2-SHA256 password hash (100% offline via Web Crypto API).
 * Format: pbkdf2$<iterations>$<saltHex>$<hashHex>
 */
export async function hashPassword(password) {
  if (!password) return '';
  const saltBytes = new Uint8Array(16);
  crypto.getRandomValues(saltBytes);
  const saltHex = toHex(saltBytes);

  const encoder = new TextEncoder();
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    encoder.encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );

  const derivedBits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations: PBKDF2_ITERATIONS,
      hash: 'SHA-256'
    },
    keyMaterial,
    256
  );

  return `pbkdf2$${PBKDF2_ITERATIONS}$${saltHex}$${toHex(derivedBits)}`;
}

/**
 * Verifies a plaintext password against a stored PBKDF2 (or legacy SHA-256) hash.
 */
export async function verifyPassword(password, storedHash) {
  if (!password || !storedHash) return false;
  const encoder = new TextEncoder();

  if (storedHash.startsWith('pbkdf2$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 4) return false;
    const iterations = parseInt(parts[1], 10) || PBKDF2_ITERATIONS;
    const saltBytes = fromHex(parts[2]);
    const expectedHex = parts[3];

    const keyMaterial = await crypto.subtle.importKey(
      'raw',
      encoder.encode(password),
      { name: 'PBKDF2' },
      false,
      ['deriveBits']
    );

    const derivedBits = await crypto.subtle.deriveBits(
      {
        name: 'PBKDF2',
        salt: saltBytes,
        iterations,
        hash: 'SHA-256'
      },
      keyMaterial,
      256
    );

    return toHex(derivedBits) === expectedHex;
  }

  // Legacy SHA-256 fallback for previously stored hashes
  const data = encoder.encode(password + LEGACY_SALT);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return toHex(hashBuffer) === storedHash;
}

/**
 * Checks whether at least one user account already exists on this system.
 */
export async function hasAnyUsers() {
  const count = await db.users.count();
  return count > 0;
}

/**
 * One-time system setup: creates the initial Administrator account.
 * Can only be executed when no users exist in the local database.
 */
export async function registerFirstAdmin({ username, password, name }) {
  const cleanUser = username?.trim().toLowerCase();
  if (!cleanUser || cleanUser.length < 3) {
    throw new Error('Username must be at least 3 characters long.');
  }
  if (!password || password.length < 4) {
    throw new Error('Password must be at least 4 characters long.');
  }

  const existingCount = await db.users.count();
  if (existingCount > 0) {
    throw new Error('Initial setup is already completed on this system. Please sign in.');
  }

  const passwordHash = await hashPassword(password);
  const newUserId = await db.users.add({
    username: cleanUser,
    passwordHash,
    name: name?.trim() || cleanUser,
    role: 'Administrator',
    status: 'Active',
    createdAt: new Date().toISOString()
  });

  return {
    id: newUserId,
    username: cleanUser,
    name: name?.trim() || cleanUser,
    role: 'Administrator',
    loginTime: new Date().toISOString()
  };
}

/**
 * Updates the current user's username and/or password after verifying current password.
 */
export async function updateUserCredentials(userId, { currentPassword, newUsername, newPassword }) {
  if (!userId) {
    throw new Error('Active user session not found.');
  }
  if (!currentPassword) {
    throw new Error('Please enter your current password to confirm changes.');
  }

  const user = await db.users.get(userId);
  if (!user) {
    throw new Error('User account not found.');
  }

  const isCurrentValid = await verifyPassword(currentPassword, user.passwordHash);
  if (!isCurrentValid) {
    throw new Error('Current password is incorrect.');
  }

  const updates = {};

  if (newUsername && newUsername.trim()) {
    const cleanNew = newUsername.trim().toLowerCase();
    if (cleanNew.length < 3) {
      throw new Error('New username must be at least 3 characters long.');
    }
    if (cleanNew !== user.username.toLowerCase()) {
      const collision = await db.users.where('username').equalsIgnoreCase(cleanNew).first();
      if (collision && collision.id !== user.id) {
        throw new Error('This username is already taken.');
      }
      updates.username = cleanNew;
    }
  }

  if (newPassword) {
    if (newPassword.length < 4) {
      throw new Error('New password must be at least 4 characters long.');
    }
    updates.passwordHash = await hashPassword(newPassword);
  }

  if (Object.keys(updates).length === 0) {
    throw new Error('No changes to update.');
  }

  updates.updatedAt = new Date().toISOString();
  await db.users.update(user.id, updates);

  const updatedSession = {
    id: user.id,
    username: updates.username || user.username,
    name: user.name || updates.username || user.username,
    role: user.role || 'Administrator',
    loginTime: new Date().toISOString()
  };

  setSessionUser(updatedSession, false);
  return updatedSession;
}

/**
 * Authenticates a user offline using Dexie DB.
 */
export async function authenticateUser(username, password) {
  if (!username?.trim() || !password) {
    throw new Error('Please enter both username and password.');
  }

  const cleanUser = username.trim().toLowerCase();
  const user = await db.users.where('username').equalsIgnoreCase(cleanUser).first();

  if (!user) {
    throw new Error('User not found. Check username or contact administrator.');
  }

  if (user.status !== 'Active') {
    throw new Error('This account has been deactivated. Contact administrator.');
  }

  const isValid = await verifyPassword(password, user.passwordHash);
  if (!isValid) {
    throw new Error('Invalid password. Please check your credentials.');
  }

  // Transparently upgrade legacy SHA-256 hash to salted PBKDF2 on successful login
  if (!user.passwordHash?.startsWith('pbkdf2$')) {
    const upgradedHash = await hashPassword(password);
    await db.users.update(user.id, { passwordHash: upgradedHash });
  }

  return {
    id: user.id,
    username: user.username,
    name: user.name || user.username,
    role: user.role || 'Staff',
    loginTime: new Date().toISOString()
  };
}

/**
 * Session persistence helpers
 */
export function setSessionUser(user, remember = false) {
  const json = JSON.stringify(user);
  sessionStorage.setItem(SESSION_KEY, json);
  if (remember) {
    localStorage.setItem(REMEMBER_USER_KEY, user.username);
  } else {
    localStorage.removeItem(REMEMBER_USER_KEY);
  }
}

export function getSessionUser() {
  try {
    // Clean up any old localStorage session so new browser/app starts always require login
    localStorage.removeItem(SESSION_KEY);
    const raw = sessionStorage.getItem(SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function clearSessionUser() {
  sessionStorage.removeItem(SESSION_KEY);
  localStorage.removeItem(SESSION_KEY);
}

export function getRememberedUsername() {
  return localStorage.getItem(REMEMBER_USER_KEY) || '';
}
