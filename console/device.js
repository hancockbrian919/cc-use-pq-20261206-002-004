import { createPrivateKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { decode, insist, shape, slug, stable } from '../protocol/value.js';

function writeNew(path, value) {
  writeFileSync(path, stable(value) + '\n', { flag: 'wx', mode: 0o600 });
}

// A borrowed temporary screen mints its own device key. The private file is
// owned by the local operator; the public key is what staff register in a
// pairing application. The device is never added to the service directory.
export function provisionDevice(output, requestedId) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const deviceId = slug(requestedId ?? 'tmp-' + randomBytes(6).toString('hex'), 'device identifier');
  const record = {
    version: 1,
    kind: 'device-key',
    deviceId,
    key: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
  };
  mkdirSync(dirname(output), { recursive: true, mode: 0o700 });
  writeNew(output, record);
  return {
    deviceId,
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    keyFile: output,
  };
}

export function deviceCredentials(raw, trust) {
  shape(raw, ['version', 'kind', 'deviceId', 'key'], 'device credentials');
  insist(raw.version === 1 && raw.kind === 'device-key', 'device-credential',
    'Expected a temporary device key file');
  const deviceId = slug(raw.deviceId, 'device identifier');
  const bytes = decode(raw.key, 48, 'device private key');
  let key;
  try {
    key = createPrivateKey({ key: bytes, format: 'der', type: 'pkcs8' });
  } catch {
    insist(false, 'key', 'Stored device key is invalid');
  }
  insist(key.asymmetricKeyType === 'ed25519' &&
    key.export({ format: 'der', type: 'pkcs8' }).equals(bytes),
    'key', 'Expected canonical Ed25519 device key');
  // The directory digest binds this device wallet to the same gateway service
  // whose pairing rows name the matching public key.
  return { principal: deviceId, key, directory: trust.digest, deviceId };
}
