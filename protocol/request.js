import { sign, verify } from 'node:crypto';
import { decode, digest, hex, insist, shape, slug, stable, when } from './value.js';

const DOMAIN = 'tour-captions.request.v1';
export const LIFETIME = 120_000;
export const LEAD = 1000;

function boundedPayload(payload) {
  const stack = [{ value: payload, depth: 0 }];
  let visited = 0;
  while (stack.length) {
    const { value, depth } = stack.pop();
    visited += 1;
    insist(visited <= 256 && depth <= 12, 'payload-complexity', 'Request payload is too complex');
    if (value === null || typeof value !== 'object') {
      insist(['boolean', 'string', 'number'].includes(typeof value) || value === null,
        'payload-type', 'Request payload must be JSON');
      continue;
    }
    for (const element of Object.values(value)) stack.push({ value: element, depth: depth + 1 });
  }
}

function body(raw) {
  shape(raw, ['version', 'directory', 'principal', 'operation', 'room', 'action', 'issuedAt', 'payload'], 'request');
  insist(raw.version === 1, 'version', 'Unknown request version');
  boundedPayload(raw.payload);
  return {
    version: 1, directory: hex(raw.directory, 'directory digest'),
    principal: slug(raw.principal, 'principal'), operation: slug(raw.operation, 'operation'),
    room: slug(raw.room, 'room'), action: slug(raw.action, 'request action'),
    issuedAt: when(raw.issuedAt, 'issue time'), payload: raw.payload,
  };
}

export function parseDocument(raw) {
  return body(raw);
}

function signingBytes(document) {
  return Buffer.from(stable([DOMAIN, document]));
}

export function signRequest(raw, key) {
  insist(key?.type === 'private' && key.asymmetricKeyType === 'ed25519', 'key', 'An Ed25519 private key is required');
  const document = body(raw);
  return { document, signature: sign(null, signingBytes(document), key).toString('base64url') };
}

export function operationFingerprint(document) {
  return digest(['tour-captions.operation.v1', document.directory, document.principal,
    document.operation, document.room, document.action, document.payload]);
}

export function authenticate(raw, trust, action, now) {
  shape(raw, ['document', 'signature'], 'signed request');
  const document = body(raw.document);
  insist(document.directory === trust.digest && document.action === action,
    'binding', 'Request does not identify this service and action', 401);
  const identity = trust.principals.get(document.principal);
  insist(identity, 'principal', 'Unknown request principal', 401);
  const signature = decode(raw.signature, 64, 'signature');
  insist(verify(null, signingBytes(document), identity.publicKey, signature),
    'signature', 'Request signature is invalid', 401);
  when(now, 'server time');
  insist(document.issuedAt <= now + LEAD && now - document.issuedAt <= LIFETIME,
    'request-time', 'The request is outside its admissible time window', 401);
  const room = trust.rooms.get(document.room);
  insist(room, 'room', 'Unknown programme room', 404);
  const fingerprint = operationFingerprint(document);
  return { document, fingerprint, identity, room };
}

// Device requests are signed by a temporary screen's own key, which is not a
// directory principal. The pairing row already binds that key to one device,
// one venue and one handling instance; the signed document must agree with
// every binding before the signature is checked against the stored key.
export function authenticateDevice(raw, trust, action, now, pairing) {
  shape(raw, ['document', 'signature'], 'signed device request');
  const document = body(raw.document);
  insist(document.directory === trust.digest && document.action === action,
    'binding', 'Request does not identify this service and action', 401);
  insist(document.principal === pairing.device_id,
    'pair-device-mismatch', 'Request is signed by a device other than the confirmed one', 403);
  insist(document.room === pairing.room,
    'pair-room-binding', 'Pairing is bound to another venue', 401);
  const signature = decode(raw.signature, 64, 'signature');
  insist(verify(null, signingBytes(document), pairing.publicKey, signature),
    'pair-device-mismatch', 'Device signature does not match the confirmed device key', 403);
  when(now, 'server time');
  insist(document.issuedAt <= now + LEAD && now - document.issuedAt <= LIFETIME,
    'request-time', 'The request is outside its admissible time window', 401);
  const room = trust.rooms.get(document.room);
  insist(room, 'room', 'Unknown programme room', 404);
  const fingerprint = operationFingerprint(document);
  return { document, fingerprint, room, pairing, kind: 'device' };
}
