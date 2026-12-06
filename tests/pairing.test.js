import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { syncDevicePlayer } from '../console/player.js';
import { frame } from '../console/frame.js';
import { signRequest } from '../protocol/request.js';
import { caption, createFixture, MAIN, publish, SIDE } from './harness.js';

const execute = promisify(execFile);
const executable = fileURLToPath(new URL('../bin/main.js', import.meta.url));

function deviceIdentity(id) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    principal: id,
    key: privateKey,
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
  };
}

function deviceEnvelope(scene, signer, room, action, payload, op, timestamp = scene.clock()) {
  return signRequest({
    version: 1, directory: scene.trust.digest, principal: signer.principal,
    room, action, operation: op, issuedAt: timestamp, payload,
  }, signer.key);
}

function deviceAct(scene, signer, room, action, payload, op, timestamp) {
  return scene.api.request(deviceEnvelope(scene, signer, room, action, payload, op, timestamp), action);
}

function applyPair(scene, actor, room, device, op, extra = {}) {
  return scene.act('manager', room, 'pair-apply', {
    deviceId: device.principal, deviceKey: device.publicKey, label: 'Synthetic borrowed screen',
    ttlMs: 300_000, ...extra,
  }, op);
}

test('on-site pairing binds the confirmed device, venue and handling instance and only one application is fulfilled', t => {
  const scene = createFixture(t);
  publish(scene, caption('old-line', 0, 0, 4000, 'Old venue synthetic line'), MAIN);
  publish(scene, caption('next-line', 0, 0, 5000, 'Next venue synthetic line'), SIDE);
  const device = deviceIdentity('temp-screen-01');
  const intruder = deviceIdentity('other-terminal-02');

  const applied = applyPair(scene, device, MAIN, device, 'apply-a');
  const P_A = applied.result.pairing.id;
  assert.match(P_A, /^pair-[0-9a-f]{24}$/u);
  assert.equal(applied.result.pairing.status, 'pending');
  assert.equal(applied.result.pairing.deviceKey, device.publicKey);

  // A guessed/unknown handling instance is not a qualification, even with the room name known.
  assert.throws(() => deviceAct(scene, device, MAIN, 'device-playback',
    { after: null, token: null, pairing: 'pair-0123456789abcdef01234567' }, 'pb-bogus'),
  { code: 'pairing-missing' });

  const confirmed = scene.act('manager', MAIN, 'pair-confirm', { pairing: P_A }, 'confirm-a');
  assert.equal(confirmed.result.pairing.status, 'confirmed');
  assert.equal(confirmed.result.credential.pairing, P_A);
  assert.equal(confirmed.result.credential.deviceId, device.principal);
  assert.equal(confirmed.result.credential.room, MAIN);
  assert.match(confirmed.result.credential.binding, /^[0-9a-f]{64}$/u);

  // Retrying the same signed handling returns the same approval (replay), never a second instance.
  const replay = scene.act('manager', MAIN, 'pair-confirm', { pairing: P_A }, 'confirm-a');
  assert.equal(replay.replay, true);
  assert.deepEqual(replay.result, confirmed.result);
  assert.equal(scene.act('manager', MAIN, 'pair-list', { status: 'any', device: null, after: 0, limit: 32 }, 'list-a').result.items
    .filter(item => item.id === P_A).length, 1);
  // A fresh confirmation operation for the same application is rejected: it was fulfilled once.
  assert.throws(() => scene.act('manager', MAIN, 'pair-confirm', { pairing: P_A }, 'confirm-a-again'),
    { code: 'pairing-state' });

  // Another terminal with its own key cannot claim the approval bound to screen 01.
  assert.throws(() => deviceAct(scene, intruder, MAIN, 'pair-claim', { pairing: P_A }, 'claim-intruder'),
    { code: 'pair-device-mismatch' });
  assert.throws(() => deviceAct(scene, intruder, MAIN, 'device-playback',
    { after: null, token: null, pairing: P_A }, 'pb-intruder'), { code: 'pair-device-mismatch' });
  // A registered staff player account (even with a valid room grant and old cursor) is not the device proof.
  const staffPacket = scene.envelope('screen', MAIN, 'device-playback',
    { after: null, token: null, pairing: P_A }, 'pb-staff-as-device');
  assert.throws(() => scene.api.request(staffPacket, 'device-playback'), { code: 'pair-device-mismatch' });

  const claimed = deviceAct(scene, device, MAIN, 'pair-claim', { pairing: P_A }, 'claim-a');
  assert.equal(claimed.result.pairing.status, 'active');
  assert.equal(claimed.result.claimed, true);
  const playback = deviceAct(scene, device, MAIN, 'device-playback',
    { after: null, token: null, pairing: P_A }, 'pb-a-1');
  assert.equal(playback.result.mode, 'replace');
  assert.equal(playback.result.captions[0].text, 'Old venue synthetic line');
  assert.equal(playback.result.pairing.status, 'active');
  // The same device key cannot present a MAIN pairing under the SIDE room:
  // the signed room and the pairing's venue must agree.
  assert.throws(() => deviceAct(scene, device, SIDE, 'device-playback',
    { after: null, token: null, pairing: P_A }, 'pb-cross-room'), { code: 'pair-room-binding' });
  // A cursor copied from elsewhere is only a position token; a bad token is
  // rejected even though the device pairing itself is valid.
  assert.throws(() => deviceAct(scene, device, MAIN, 'device-playback',
    { after: 1, token: '0'.repeat(64), pairing: P_A }, 'pb-bad-cursor'), { code: 'cursor' });

  // The same screen has two pending applications at the next venue; exactly one is confirmed.
  const P_B1 = applyPair(scene, device, SIDE, device, 'apply-b1', { label: 'Next venue first application' }).result.pairing.id;
  const P_B2 = applyPair(scene, device, SIDE, device, 'apply-b2', { label: 'Next venue confirmed application' }).result.pairing.id;
  assert.notEqual(P_B1, P_B2);
  const confirmedB2 = scene.act('manager', SIDE, 'pair-confirm', { pairing: P_B2 }, 'confirm-b2');
  assert.equal(confirmedB2.result.pairing.status, 'confirmed');

  // New venue not ready (target still pending): transition is refused and only the old link is active.
  assert.throws(() => scene.act('manager', MAIN, 'pair-transition', { from: P_A, to: P_B1 }, 'transition-b1'),
    { code: 'successor-not-ready' });
  assert.throws(() => deviceAct(scene, device, SIDE, 'pair-claim', { pairing: P_B2 }, 'claim-b2-early'),
    { code: 'pairing-transition-required' });
  const listOld = scene.act('manager', MAIN, 'pair-list',
    { status: 'any', device: device.principal, after: 0, limit: 32 }, 'list-old').result;
  const listNext = scene.act('manager', SIDE, 'pair-list',
    { status: 'any', device: device.principal, after: 0, limit: 32 }, 'list-next').result;
  const connected = [...listOld.items, ...listNext.items].filter(item => item.effectiveStatus === 'active');
  assert.deepEqual(connected.map(item => item.id), [P_A]);
  assert.equal(listNext.items.find(item => item.id === P_B1).effectiveStatus, 'pending');
  assert.equal(listNext.items.find(item => item.id === P_B2).effectiveStatus, 'confirmed');

  // Actual cutover: old pairing closed with successor linkage, target keeps predecessor.
  const transition = scene.act('manager', MAIN, 'pair-transition', { from: P_A, to: P_B2 }, 'transition-cut');
  assert.equal(transition.result.transition.from.status, 'closed');
  assert.equal(transition.result.transition.from.closeReason, 'transition');
  assert.equal(transition.result.transition.from.successor, P_B2);
  assert.equal(transition.result.transition.to.id, P_B2);
  assert.equal(transition.result.transition.to.predecessor, P_A);

  // The old instance now returns an explicit empty closure instead of captions.
  const closure = deviceAct(scene, device, MAIN, 'device-playback',
    { after: playback.result.cursor.after, token: playback.result.cursor.token, pairing: P_A }, 'pb-a-close');
  assert.equal(closure.result.mode, 'closed');
  assert.equal(closure.result.reason, 'pairing-closed');
  assert.deepEqual(closure.result.captions, []);
  const closureAgain = deviceAct(scene, device, MAIN, 'device-playback',
    { after: closure.result.cursor.after, token: closure.result.cursor.token, pairing: P_A }, 'pb-a-close-2');
  assert.equal(closureAgain.result.mode, 'closed');
  assert.deepEqual(closureAgain.result.captions, []);
  // A closed pairing cannot be claimed again.
  assert.throws(() => deviceAct(scene, device, MAIN, 'pair-claim', { pairing: P_A }, 'claim-a-again'),
    { code: 'pairing-closed' });

  // The fulfilled next application is the one that activates and serves the new venue.
  const claimB = deviceAct(scene, device, SIDE, 'pair-claim', { pairing: P_B2 }, 'claim-b2');
  assert.equal(claimB.result.pairing.status, 'active');
  const nextPlayback = deviceAct(scene, device, SIDE, 'device-playback',
    { after: null, token: null, pairing: P_B2 }, 'pb-b-1');
  assert.equal(nextPlayback.result.captions[0].text, 'Next venue synthetic line');

  // Both room ledgers verify with pairing counts and the independent anchors match.
  const verifyOld = scene.audit(MAIN);
  assert.equal(verifyOld.pairings, 1);
  const verifyNext = scene.audit(SIDE);
  assert.equal(verifyNext.pairings, 2);
  const anchoredOld = scene.act('manager', MAIN, 'verify', { head: verifyOld.head }, 'verify-old-anchor').result;
  assert.equal(anchoredOld.head, verifyOld.head);
  const anchoredNext = scene.act('manager', SIDE, 'verify', { head: verifyNext.head }, 'verify-next-anchor').result;
  assert.equal(anchoredNext.head, verifyNext.head);

  // Staff handling records expose exactly which application was honored.
  const nextPage = scene.act('manager', SIDE, 'audit', { after: 0, limit: 64 }, 'audit-next').result;
  const events = nextPage.events.map(event => event.event + ':' + event.reference);
  assert.ok(events.includes('pair-applied:' + P_B1));
  assert.ok(events.includes('pair-applied:' + P_B2));
  assert.ok(events.includes('pair-confirmed:' + P_B2));
  assert.ok(events.includes('pair-claimed:' + P_B2));
  assert.ok(!events.some(event => event === 'pair-confirmed:' + P_B1));
  const oldPage = scene.act('manager', MAIN, 'audit', { after: 0, limit: 64 }, 'audit-old').result;
  assert.ok(oldPage.events.some(event => event.event === 'pair-closed' &&
    event.details.successor === P_B2 && event.details.reason === 'transition'));

  // The lost-confirmation recovery path via the staff receipt returns the original credential.
  const receipt = scene.act('manager', MAIN, 'receipt', { original: 'confirm-a' }, 'receipt-confirm-a').result;
  assert.equal(receipt.action, 'pair-confirm');
  assert.equal(receipt.result.credential.pairing, P_A);

  // Pairing management stays inside the operator role and the named room scope.
  assert.throws(() => scene.act('editor', MAIN, 'pair-apply',
    { deviceId: device.principal, deviceKey: device.publicKey, label: 'x', ttlMs: 60_000 }, 'apply-by-writer'),
  { code: 'forbidden' });
  assert.throws(() => scene.act('other-screen', MAIN, 'pair-list',
    { status: 'any', device: null, after: 0, limit: 16 }, 'list-by-player'), { code: 'forbidden' });
});

test('pairing time limit is enforced after the validity window closes', t => {
  const scene = createFixture(t);
  const device = deviceIdentity('expiring-screen');
  const P = applyPair(scene, device, MAIN, device, 'apply-expiry', { ttlMs: 60_000 }).result.pairing.id;
  scene.act('manager', MAIN, 'pair-confirm', { pairing: P }, 'confirm-expiry');
  deviceAct(scene, device, MAIN, 'pair-claim', { pairing: P }, 'claim-expiry');
  scene.step(60_001);
  assert.throws(() => deviceAct(scene, device, MAIN, 'device-playback',
    { after: null, token: null, pairing: P }, 'pb-expired'), { code: 'pairing-expired' });
  const listed = scene.act('manager', MAIN, 'pair-list',
    { status: 'active', device: device.principal, after: 0, limit: 16 }, 'list-expired').result;
  assert.equal(listed.items[0].effectiveStatus, 'expired');
});

test('device player sync over HTTP persists playable snapshots and closes the old room cache', async t => {
  const scene = createFixture(t, { now: Date.now() });
  const url = await scene.open();
  publish(scene, caption('old', 0, 0, 4000, 'HTTP old venue line'), MAIN);
  publish(scene, caption('new', 0, 0, 5000, 'HTTP next venue line'), SIDE);
  const device = deviceIdentity('http-screen-01');
  const signer = { ...device, directory: scene.trust.digest };
  const mainRoom = scene.trust.rooms.get(MAIN);
  const sideRoom = scene.trust.rooms.get(SIDE);

  const P_A = applyPair(scene, device, MAIN, device, 'http-apply-a', { ttlMs: 600_000 }).result.pairing.id;
  scene.act('manager', MAIN, 'pair-confirm', { pairing: P_A }, 'http-confirm-a');
  deviceAct(scene, device, MAIN, 'pair-claim', { pairing: P_A }, 'http-claim-a');

  // The managed player reads the old venue while the pairing is live and lands the cache.
  scene.set(Date.now());
  const oldFile = join(scene.base, 'device-old.json');
  const firstOld = await syncDevicePlayer(oldFile, url, signer, mainRoom, P_A, 'http-old-read');
  assert.equal(firstOld.mode, 'replace');
  assert.equal(firstOld.captions[0].text, 'HTTP old venue line');
  assert.equal(statSync(oldFile).mode & 0o777, 0o600);
  assert.equal(frame(firstOld, mainRoom, 2000).caption.text, 'HTTP old venue line');
  assert.ok(readFileSync(oldFile, 'utf8').includes('HTTP old venue line'));

  // New venue application is opened and confirmed, then the cutover closes the old instance.
  const P_B = applyPair(scene, device, SIDE, device, 'http-apply-b', { ttlMs: 600_000 }).result.pairing.id;
  scene.act('manager', SIDE, 'pair-confirm', { pairing: P_B }, 'http-confirm-b');
  scene.act('manager', MAIN, 'pair-transition', { from: P_A, to: P_B }, 'http-transition');

  // The final old-venue read is the explicit closure: the local cache becomes an empty tombstone.
  scene.set(Date.now());
  const closedSync = await syncDevicePlayer(oldFile, url, signer, mainRoom, P_A, 'http-old-close');
  assert.equal(closedSync.mode, 'closed');
  assert.equal(closedSync.closed, true);
  assert.deepEqual(closedSync.captions, []);
  const tombstone = readFileSync(oldFile, 'utf8');
  assert.ok(tombstone.includes('"closed":true'));
  assert.ok(!tombstone.includes('HTTP old venue line'));
  const secondOld = await syncDevicePlayer(oldFile, url, signer, mainRoom, P_A, 'http-old-closure-retry');
  assert.equal(secondOld.mode, 'closed');
  assert.deepEqual(secondOld.captions, []);

  // The successor device claim activates the new pairing and the next room sync is playable.
  deviceAct(scene, device, SIDE, 'pair-claim', { pairing: P_B }, 'http-claim-b');
  scene.set(Date.now());
  const newFile = join(scene.base, 'device-new.json');
  const freshNew = await syncDevicePlayer(newFile, url, signer, sideRoom, P_B, 'http-new-sync');
  assert.equal(freshNew.mode, 'replace');
  assert.equal(freshNew.captions[0].text, 'HTTP next venue line');
  const frameAt = frame(freshNew, sideRoom, 2500);
  assert.equal(frameAt.caption.cue, 'new');
  assert.equal(frameAt.caption.text, 'HTTP next venue line');
  assert.equal(frameAt.nextChangeAt, 5000);
  assert.equal(frame(freshNew, sideRoom, 5000).caption, null);
});

test('device-key CLI mints a private key file and prints the public binding', async t => {
  const scene = createFixture(t);
  const output = join(scene.base, 'cli-device.key.json');
  const { stdout } = await execute(process.execPath,
    [executable, 'device-key', '--output', output, '--id', 'cli-temp-screen'], { timeout: 5000 });
  const record = JSON.parse(stdout);
  assert.equal(record.deviceId, 'cli-temp-screen');
  assert.match(record.publicKey, /^[A-Za-z0-9_-]{59}$/u);
  assert.equal(statSync(output).mode & 0o777, 0o600);
  const wallet = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(wallet.kind, 'device-key');
  assert.equal(wallet.deviceId, 'cli-temp-screen');
  assert.match(wallet.key, /^[A-Za-z0-9_-]{64}$/u);
});
