import { createPublicKey, randomBytes } from 'node:crypto';
import { append } from '../journal/audit.js';
import { activePrincipal } from './access.js';
import { permit } from '../protocol/directory.js';
import { authenticateDevice, parseDocument } from '../protocol/request.js';
import { decode, digest, enumOf, insist, integer, shape, slug, when, Rejection } from '../protocol/value.js';
import { playback, playbackHead } from './playback.js';

export const PAIRING_ID = /^pair-[0-9a-f]{24}$/u;
export const PAIRING_TTL_MIN = 60_000;
export const PAIRING_TTL_MAX = 8 * 60 * 60 * 1000;
const LABEL_MAX = 80;

function requirePairingId(value) {
  insist(typeof value === 'string' && PAIRING_ID.test(value), 'pairing-identifier',
    'Pairing identifier must be a server-issued pairing instance');
  return value;
}

// A temporary screen brings its own Ed25519 key; it never enters the static
// directory because the venue has no permanent account.
export function devicePublicKey(value) {
  const bytes = decode(value, 44, 'device public key');
  let key;
  try {
    key = createPublicKey({ key: bytes, type: 'spki', format: 'der' });
  } catch {
    insist(false, 'public-key', 'Invalid device public key');
  }
  insist(key.asymmetricKeyType === 'ed25519' &&
    key.export({ type: 'spki', format: 'der' }).equals(bytes),
    'public-key', 'Expected a canonical Ed25519 device public key');
  return key;
}

function labelText(value) {
  insist(typeof value === 'string' && value.trim() === value && value.length >= 1 &&
    value.length <= LABEL_MAX && !/[\p{Cc}\p{Cf}<>]/u.test(value),
    'pairing-label', 'Pairing label must be bounded plain text');
  return value;
}

export function pairingView(row, now) {
  const effectiveStatus = row.status === 'active' && now >= row.expires_at ? 'expired' : row.status;
  return {
    id: row.id,
    room: row.room,
    deviceId: row.device_id,
    deviceKey: row.device_key,
    label: row.label,
    status: row.status,
    effectiveStatus,
    createdBy: row.created_by,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    applyOperation: row.apply_operation,
    confirmedBy: row.confirmed_by ?? null,
    confirmedAt: row.confirmed_at ?? null,
    confirmOperation: row.confirm_operation ?? null,
    claimedAt: row.claim_at ?? null,
    claimCount: row.claim_count,
    closedAt: row.closed_at ?? null,
    closeReason: row.close_reason ?? null,
    closeOperation: row.close_operation ?? null,
    successor: row.successor ?? null,
    predecessor: row.predecessor ?? null,
  };
}

// The credential handed to the screen names exactly the confirmed device,
// venue and handling instance and carries a canonical binding digest. The
// device still has to sign every request with its own key.
function credential(row, trust) {
  return {
    pairing: row.id,
    room: row.room,
    deviceId: row.device_id,
    status: row.status,
    from: row.confirmed_at ?? row.created_at,
    until: row.expires_at,
    binding: digest(['tour-captions.pairing-credential.v1', trust.digest, row.room, row.id,
      row.device_id, row.device_key, row.expires_at]),
  };
}

function load(q, id, roomId = null) {
  const row = q.get('SELECT * FROM pairings WHERE id=?', id);
  insist(row && (roomId === null || row.room === roomId), 'pairing-missing',
    'Pairing instance does not exist in this room', 404);
  return row;
}

// Locate the pairing named in the signed payload first (the id is inside the
// signed document), load its bound key, then verify the device signature and
// every binding. Knowing the room name or an old cursor never reaches here.
export function resolveDeviceProof(q, raw, trust, actionName, now) {
  shape(raw, ['document', 'signature'], 'signed device request');
  const document = parseDocument(raw.document);
  const pairingId = document.payload?.pairing;
  insist(typeof pairingId === 'string' && PAIRING_ID.test(pairingId),
    'pairing-binding', 'Device request must bind one pairing handling instance', 401);
  const row = q.get('SELECT * FROM pairings WHERE id=?', pairingId);
  insist(row, 'pairing-missing', 'Pairing instance is unknown to this service', 404);
  const pairing = { ...row, publicKey: devicePublicKey(row.device_key) };
  return authenticateDevice(raw, trust, actionName, now, pairing);
}

export function applyPairing(q, trust, room, proof, now) {
  const raw = shape(proof.document.payload, ['deviceId', 'deviceKey', 'label', 'ttlMs'], 'pairing application');
  const deviceId = slug(raw.deviceId, 'device identifier');
  devicePublicKey(raw.deviceKey);
  const label = labelText(raw.label);
  const ttlMs = integer(raw.ttlMs, PAIRING_TTL_MIN, PAIRING_TTL_MAX, 'pairing time limit');
  const expiresAt = when(now + ttlMs, 'pairing expiry');
  const id = 'pair-' + randomBytes(12).toString('hex');
  q.run(`INSERT INTO pairings (id,room,device_id,device_key,label,status,created_by,created_at,
      expires_at,apply_operation,apply_fingerprint) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    id, room.id, deviceId, raw.deviceKey, label, 'pending', proof.document.principal, now,
    expiresAt, proof.document.operation, proof.fingerprint);
  append(q, room.id, now, proof.document.principal, 'pair-applied', id, {
    operation: proof.document.operation, deviceId, deviceKey: raw.deviceKey, label, ttlMs, expiresAt,
  });
  return { pairing: pairingView(load(q, id), now) };
}

export function confirmPairing(q, trust, room, proof, now) {
  const raw = shape(proof.document.payload, ['pairing'], 'pairing confirmation');
  const id = requirePairingId(raw.pairing);
  const row = load(q, id, room.id);
  insist(row.status === 'pending', 'pairing-state',
    'This pairing application was already decided; one application can be fulfilled once', 409);
  insist(now < row.expires_at, 'pairing-expired', 'Pairing application has reached its time limit', 409);
  q.run(`UPDATE pairings SET status='confirmed', confirmed_by=?, confirmed_at=?,
      confirm_operation=?, confirm_fingerprint=? WHERE id=?`,
    proof.document.principal, now, proof.document.operation, proof.fingerprint, id);
  append(q, room.id, now, proof.document.principal, 'pair-confirmed', id, {
    operation: proof.document.operation, deviceId: row.device_id, deviceKey: row.device_key,
    until: row.expires_at,
  });
  const updated = load(q, id);
  return { pairing: pairingView(updated, now), credential: credential(updated, trust) };
}

export function claimPairing(q, trust, proof, now) {
  const raw = shape(proof.document.payload, ['pairing'], 'device claim');
  const id = requirePairingId(raw.pairing);
  const row = proof.pairing;
  insist(row.id === id, 'pairing-binding', 'Claim names a different pairing instance');
  if (row.status === 'confirmed') {
    insist(now < row.expires_at, 'pairing-expired', 'Pairing confirmation has reached its time limit', 403);
    const busy = q.get(`SELECT id FROM pairings WHERE device_id=? AND status='active' AND id<>?`,
      row.device_id, id);
    insist(!busy, 'pairing-transition-required',
      'This device still has an active pairing at another venue; close or transition it first', 409);
    q.run(`UPDATE pairings SET status='active', claim_at=?, claim_count=claim_count+1 WHERE id=?`, now, id);
    append(q, row.room, now, row.device_id, 'pair-claimed', id, {
      operation: proof.document.operation, deviceId: row.device_id, at: now,
    });
    const updated = load(q, id);
    return { pairing: pairingView(updated, now), credential: credential(updated, trust), claimed: true };
  }
  if (row.status === 'active') {
    // A repeated claim under a fresh operation is a harmless re-delivery.
    q.run('UPDATE pairings SET claim_count=claim_count+1 WHERE id=?', id);
    return { pairing: pairingView(row, now), credential: credential(row, trust), claimed: false, alreadyActive: true };
  }
  if (row.status === 'closed') throw new Rejection('pairing-closed', 'This pairing was closed by the venue transition', 409);
  throw new Rejection('pairing-not-confirmed', 'Pairing is not confirmed and ready for the device to claim', 409);
}

export function closePairing(q, trust, room, proof, now) {
  const raw = shape(proof.document.payload, ['pairing', 'reason', 'successor'], 'pairing closure');
  const id = requirePairingId(raw.pairing);
  const reason = enumOf(raw.reason, ['transition', 'end-of-show', 'administrative'], 'close reason');
  const successor = raw.successor === null ? null : requirePairingId(raw.successor);
  const row = load(q, id, room.id);
  insist(row.status === 'active' || row.status === 'confirmed', 'pairing-state',
    'Only an open pairing can be closed', 409);
  if (successor) {
    const next = load(q, successor);
    insist(next.device_id === row.device_id, 'pairing-successor',
      'The successor pairing must belong to the same device', 409);
  }
  q.run(`UPDATE pairings SET status='closed', closed_at=?, close_reason=?, close_operation=?, successor=?
      WHERE id=?`, now, reason, proof.document.operation, successor, id);
  append(q, room.id, now, proof.document.principal, 'pair-closed', id, {
    operation: proof.document.operation, reason, successor,
  });
  return { pairing: pairingView(load(q, id), now) };
}

// Cut over a device from the old venue to a ready, confirmed successor in one
// transaction. A pending successor means the new venue is not ready and the
// old connection stays the single active one.
export function transitionPairing(q, trust, room, proof, now) {
  const raw = shape(proof.document.payload, ['from', 'to'], 'pairing transition');
  const fromId = requirePairingId(raw.from);
  const toId = requirePairingId(raw.to);
  const from = load(q, fromId, room.id);
  insist(from.status === 'active', 'pairing-state',
    'Only the device’s current connected pairing can be transitioned', 409);
  const to = load(q, toId);
  insist(to.device_id === from.device_id, 'pairing-device',
    'Transition target is bound to a different device', 409);
  insist(to.status === 'confirmed', 'successor-not-ready',
    'The next venue pairing is not confirmed yet; keep the current venue connected', 409);
  insist(now < to.expires_at, 'pairing-expired', 'The next venue pairing has reached its time limit', 403);
  const targetRoom = trust.rooms.get(to.room);
  insist(targetRoom, 'room', 'Unknown successor venue', 404);
  permit(proof.identity, to.room, 'operator', proof.document.issuedAt, now);
  activePrincipal(q, to.room, proof.document.principal);
  q.run(`UPDATE pairings SET status='closed', closed_at=?, close_reason='transition',
      close_operation=?, successor=? WHERE id=?`, now, proof.document.operation, toId, fromId);
  q.run('UPDATE pairings SET predecessor=? WHERE id=? AND predecessor IS NULL', fromId, toId);
  append(q, from.room, now, proof.document.principal, 'pair-closed', fromId, {
    operation: proof.document.operation, reason: 'transition', successor: toId, toRoom: to.room,
  });
  return { transition: { from: pairingView(load(q, fromId), now), to: pairingView(load(q, toId), now), closedAt: now } };
}

export function listPairings(q, room, raw, now) {
  const criteria = shape(raw, ['status', 'device', 'after', 'limit'], 'pairing list');
  const status = enumOf(criteria.status, ['any', 'pending', 'confirmed', 'active', 'closed'], 'pairing status');
  const device = criteria.device === null ? null : slug(criteria.device, 'device filter');
  const after = integer(criteria.after, 0, Number.MAX_SAFE_INTEGER, 'pairing offset');
  const limit = integer(criteria.limit, 1, 64, 'pairing page size');
  const where = ['room=?'];
  const args = [room.id];
  if (status !== 'any') {
    where.push('status=?');
    args.push(status);
  }
  if (device) {
    where.push('device_id=?');
    args.push(device);
  }
  const rows = q.all(`SELECT * FROM pairings WHERE ${where.join(' AND ')}
    ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, ...args, limit + 1, after);
  const hasMore = rows.length > limit;
  if (hasMore) rows.pop();
  return {
    room: room.id,
    items: rows.map(row => pairingView(row, now)),
    next: after + rows.length,
    hasMore,
  };
}

// Device playback reuses the room snapshot/delta machinery. A closed pairing
// receives exactly one terminal closure response shape (the client turns the
// local snapshot into a closed tombstone with no captions); afterwards no
// content is ever served under that instance again.
export function devicePlayback(q, trust, proof, now) {
  const pairing = proof.pairing;
  const raw = shape(proof.document.payload, ['after', 'token', 'pairing'], 'device playback cursor');
  insist(raw.pairing === pairing.id, 'pairing-binding',
    'Playback request is bound to a different pairing instance', 401);
  const binding = trust.digest;
  const cursor = playbackHead(q, proof.room, binding);
  if (pairing.status === 'closed') {
    return {
      room: proof.room.id, mode: 'closed', reason: 'pairing-closed', cursor, captions: [],
      pairing: { id: pairing.id, room: pairing.room, deviceId: pairing.device_id, status: 'closed' },
    };
  }
  insist(pairing.status === 'active', 'pairing-not-active',
    'Device pairing is not active; complete the on-site claim first', 409);
  insist(now < pairing.expires_at, 'pairing-expired', 'Device pairing has reached its time limit', 403);
  const response = playback(q, proof.room, binding, { after: raw.after, token: raw.token });
  return {
    ...response,
    pairing: { id: pairing.id, room: pairing.room, deviceId: pairing.device_id,
      status: 'active', until: pairing.expires_at },
  };
}
