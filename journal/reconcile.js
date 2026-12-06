import { insist, json, stable } from '../protocol/value.js';
import { loadEdition } from '../programme/edition.js';
import { verifyAudit } from './audit.js';

function agreement(value, message) {
  insist(value, 'ledger-projection', message, 500);
}

function historicalGrant(trust, room, name, role, at, blocked) {
  const principal = trust.principals.get(name)?.record;
  return !blocked.has(name) && principal?.grants.some(item => item.room === room &&
    item.role === role && item.from <= at && at < item.until);
}

function verifiedActor(trust, room, entry, blocked, roles) {
  const role = roles[entry.event];
  if (role) {
    agreement(historicalGrant(trust, room, entry.actor, role, entry.occurred, blocked),
      'Audited actor lacked the required programme role at the recorded time');
  }
}

const eventRoles = Object.freeze({ draft: 'writer', publish: 'reviewer', reject: 'reviewer',
  withdraw: 'operator', 'access-blocked': 'operator',
  'pair-applied': 'operator', 'pair-confirmed': 'operator', 'pair-closed': 'operator' });

const pairingOperationRoles = Object.freeze({
  'pair-apply': 'operator', 'pair-confirm': 'operator', 'pair-close': 'operator',
  'pair-transition': 'operator',
});

function pairingRow(q, id) {
  return q.get('SELECT * FROM pairings WHERE id=?', id);
}

function confirmPairApplied(q, entry) {
  const row = pairingRow(q, entry.reference);
  const d = entry.details;
  agreement(!!row && row.room === entry.room && row.created_by === entry.actor &&
    row.created_at === entry.occurred && row.apply_operation === d.operation &&
    row.device_id === d.deviceId && row.device_key === d.deviceKey &&
    row.label === d.label && row.expires_at === d.expiresAt,
  'Pairing application differs from its ledger event');
}

function confirmPairConfirmed(q, entry) {
  const row = pairingRow(q, entry.reference);
  agreement(row && row.room === entry.room && row.confirmed_by === entry.actor &&
    row.confirmed_at === entry.occurred && row.confirm_operation === entry.details.operation &&
    row.device_id === entry.details.deviceId && row.device_key === entry.details.deviceKey &&
    row.expires_at === entry.details.until && ['confirmed', 'active', 'closed'].includes(row.status),
  'Pairing confirmation differs from its ledger event');
}

function confirmPairClaimed(q, entry, claimed) {
  const row = pairingRow(q, entry.reference);
  agreement(!!row && row.room === entry.room && row.device_id === entry.actor &&
    row.claim_at === entry.occurred && row.claim_count >= 1 &&
    ['active', 'closed'].includes(row.status),
  'Device claim differs from its ledger event');
  claimed.add(entry.reference);
}

function confirmPairClosed(q, entry) {
  const row = pairingRow(q, entry.reference);
  const d = entry.details;
  agreement(row && row.room === entry.room && row.status === 'closed' && row.closed_at === entry.occurred &&
    row.close_reason === d.reason && row.close_operation === d.operation &&
    (row.successor ?? null) === (d.successor ?? null),
  'Pairing closure differs from its ledger event');
  if (d.successor !== null && d.successor !== undefined) {
    const successor = pairingRow(q, d.successor);
    agreement(successor && successor.device_id === row.device_id,
      'Transition successor is missing or bound to another device');
  }
}

function reviewedAt(q, room, cue, revision) {
  const entry = q.get('SELECT decided FROM reviews WHERE room=? AND cue=? AND revision=?', room, cue, revision);
  return entry?.decided ?? null;
}

function confirmEditor(q, trust, entry, room, previous) {
  const version = entry.details.revision;
  const edition = loadEdition(q, room, entry.reference, version);
  const author = trust.principals.get(entry.actor)?.record;
  agreement(trust.principals.has(edition.author) && edition.author === entry.actor && edition.owner === author?.name &&
    version === (previous?.latest ?? 0) + 1 && edition.created === entry.occurred && edition.digest === entry.details.digest,
  'Draft event does not match successive stored revisions');
  return { latest: version, published: previous?.published ?? null };
}

function confirmDecision(q, trust, entry, room, projected) {
  const { revision, digest } = entry.details;
  const edition = loadEdition(q, room, entry.reference, revision);
  const record = q.get('SELECT * FROM reviews WHERE room=? AND cue=? AND revision=?', room, entry.reference, revision);
  const actor = trust.principals.get(entry.actor)?.record;
  agreement(actor && edition.owner !== actor.name && record?.reviewer === entry.actor && record.digest === digest &&
    record.disposition === entry.event && record.decided === entry.occurred && projected?.latest === revision,
  'Review does not match the latest draft and recorded reviewer');
}

function verifyPosition(q, room, entry, sequence, revision) {
  const output = q.get('SELECT * FROM output WHERE room=? AND sequence=?', room, sequence);
  agreement(entry.details.sequence === sequence && output?.cue === entry.reference &&
    output.revision === revision && output.occurred === entry.occurred,
  'Publication event does not match the stored playback position');
}

function verifyControl(q, room, entry, blocked) {
  const row = q.get('SELECT * FROM blocked WHERE room=? AND principal=?', room, entry.reference);
  agreement(!blocked.has(entry.reference) && row?.operator === entry.actor &&
    row.reason === entry.details.reason && row.occurred === entry.occurred, 'Access block differs from its ledger event');
  blocked.add(entry.reference);
}

function verifyOperation(q, room, entry) {
  const info = q.get('SELECT room,fingerprint,result,action,occurred FROM operations WHERE principal=? AND operation=?',
    entry.actor, entry.reference);
  agreement(info?.room === room && info.fingerprint === entry.details.fingerprint &&
    info.action === entry.details.action && info.occurred === entry.occurred &&
    info.result === stable(entry.details.result), 'Recorded operation differs from its original result');
}

export function reconcile(q, trust, room, anchor) {
  const cues = new Map();
  const blocked = new Set();
  const claimed = new Set();
  const totals = { editions: 0, reviews: 0, operations: 0, sequence: 0, pairings: 0 };
  const verified = verifyAudit(q, room, anchor, entry => {
    const current = cues.get(entry.reference);
    verifiedActor(trust, room, entry, blocked, eventRoles);
    switch (entry.event) {
      case 'draft':
        cues.set(entry.reference, confirmEditor(q, trust, entry, room, current));
        totals.editions++;
        break;
      case 'publish':
      case 'reject':
        agreement(!blocked.has(loadEdition(q, room, entry.reference, entry.details.revision).author),
          'Review used a draft from a principal already blocked in that room');
        confirmDecision(q, trust, entry, room, current);
        totals.reviews++;
        if (entry.event === 'publish') {
          verifyPosition(q, room, entry, ++totals.sequence, entry.details.revision);
          current.published = entry.details.revision;
        }
        break;
      case 'withdraw': {
        const edition = loadEdition(q, room, entry.reference, entry.details.revision);
        const decided = reviewedAt(q, room, entry.reference, entry.details.revision);
        agreement(current?.published === entry.details.revision && edition.digest === entry.details.digest &&
          decided !== null && decided <= entry.occurred,
          'Withdrawal was not for the published edition');
        verifyPosition(q, room, entry, ++totals.sequence, null);
        current.published = null;
        break;
      }
      case 'access-blocked':
        verifyControl(q, room, entry, blocked);
        break;
      case 'pair-applied':
        confirmPairApplied(q, entry);
        totals.pairings++;
        break;
      case 'pair-confirmed':
        confirmPairConfirmed(q, entry);
        break;
      case 'pair-claimed':
        confirmPairClaimed(q, entry, claimed);
        break;
      case 'pair-closed':
        confirmPairClosed(q, entry);
        break;
      case 'operation': {
        const actionName = entry.details.action;
        if (actionName === 'pair-claim') {
          verifyOperation(q, room, entry);
          const info = q.get('SELECT result FROM operations WHERE principal=? AND operation=?',
            entry.actor, entry.reference);
          const recorded = info && json(info.result, 'recorded claim result');
          agreement(recorded?.pairing?.id && claimed.has(recorded.pairing.id),
            'Device claim operation is not backed by its pairing claim event');
        } else {
          const role = pairingOperationRoles[actionName] ??
            { draft: 'writer', decide: 'reviewer', withdraw: 'operator', block: 'operator' }[actionName];
          agreement(historicalGrant(trust, room, entry.actor, role, entry.occurred, blocked),
            'Operation record does not have its original role');
          verifyOperation(q, room, entry);
        }
        totals.operations++;
        break;
      }
      default:
        agreement(false, 'Room ledger contains an unknown event');
    }
  });
  const rows = q.all('SELECT cue,latest,published FROM cues WHERE room=?', room);
  agreement(rows.length === cues.size && rows.every(row => {
    const known = cues.get(row.cue);
    return known?.latest === row.latest && known.published === row.published;
  }), 'Current cue state does not match recorded decisions');
  const counts = {
    editions: q.get('SELECT count(*) AS n FROM editions WHERE room=?', room).n,
    reviews: q.get('SELECT count(*) AS n FROM reviews WHERE room=?', room).n,
    operations: q.get('SELECT count(*) AS n FROM operations WHERE room=?', room).n,
    sequence: q.get('SELECT count(*) AS n FROM output WHERE room=?', room).n,
    pairings: q.get('SELECT count(*) AS n FROM pairings WHERE room=?', room).n,
  };
  agreement(blocked.size === q.get('SELECT count(*) AS n FROM blocked WHERE room=?', room).n &&
    stable(counts) === stable(totals) && q.get('SELECT sequence FROM rooms WHERE name=?', room)?.sequence === totals.sequence,
  'Store contains room data without verified ledger events');
  return { ...verified, ...totals, blocked: blocked.size, cues: cues.size };
}
