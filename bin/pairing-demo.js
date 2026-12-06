#!/usr/bin/env node
// 合成现场配对与转场演练（无第三方依赖）。
//
// 流程：
//   1. 用 provision 建立两个会场与场务账号，启动真实回环网关；
//   2. 两台临时屏各自生成设备密钥（CLI device-key）；
//   3. 场务为旧会场开立配对申请并现场确认；确认回执经“丢回复代理”丢失，
//      随后用同一办理操作重试，拿到同一份批准（replay）；
//   4. 另一台终端持自己的密钥尝试领取同一配对，被设备绑定拒绝；
//   5. 播放器用真实 CLI 同步旧会场并渲染字幕，缓存落在受管状态文件；
//   6. 同一屏在新会场同时存在两份待核申请，只确认其中一份；
//      新场未就绪时转场被拒、提前领取被拒，在场务记录中只有一条 active；
//   7. 执行实际转场：旧配对收口（末次读取得到 closed 墓碑、本地缓存清空），
//      新配对领取并同步，渲染下一场字幕；
//   8. 检查本地可播结果、双方场务的 pair-list / audit / verify / receipt 记录。
//
// 用法：node bin/pairing-demo.js [--report PATH]
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer, request as httpRequest } from 'node:http';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localDocument } from '../console/files.js';
import { provision } from '../console/provision.js';
import { listen } from '../gateway/http.js';
import { createService, service } from '../gateway/service.js';
import { directory } from '../protocol/directory.js';
import { stable } from '../protocol/value.js';

const mainJs = fileURLToPath(new URL('./main.js', import.meta.url));
const OLD_ROOM = 'hall-old';
const NEXT_ROOM = 'hall-next';
const DEVICE_ID = 'temp-screen-01';
const INTRUDER_ID = 'other-terminal-02';

function option(name) {
  const argv = process.argv.slice(2);
  const at = argv.indexOf(name);
  if (at === -1) return null;
  return argv[at + 1] ?? null;
}

function writeJson(path, value, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, stable(value) + '\n', { mode });
}

function parseJsonLine(text) {
  // Node's SQLite experimental warning is written to stderr as plain lines;
  // the CLI's own error report is the final JSON line.
  for (const line of text.split('\n').map(item => item.trim()).reverse()) {
    if (line.startsWith('{')) {
      try {
        return JSON.parse(line);
      } catch {
        // keep looking for an earlier JSON line
      }
    }
  }
  return null;
}

function runCli(args) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [mainJs, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => resolve({ code: -1, stdout, stderr, json: null, error: { code: 'spawn-error', message: error.message } }));
    child.on('exit', code => {
      resolve({
        code,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        json: parseJsonLine(stdout),
        error: parseJsonLine(stderr),
      });
    });
  });
}

function expectFailure(result, code) {
  assert.notEqual(result.code, 0, `Expected CLI failure (${code}) but got success: ${result.stdout}`);
  assert.equal(result.error?.code, code,
    `Expected error code ${code}, got ${result.error?.code} / ${result.stderr}`);
  return { code: result.error.code, message: result.error.message };
}

async function main() {
  const reportArg = option('--report');
  const work = mkdtempSync(join(tmpdir(), 'tour-pairing-demo-'));
  const materials = join(work, 'materials');
  const devices = join(work, 'devices');
  const inputs = join(work, 'inputs');
  mkdirSync(devices, { mode: 0o700 });
  mkdirSync(inputs);
  const dbPath = join(work, 'gateway.db');
  const oldState = join(work, 'screen-hall-old.json');
  const nextState = join(work, 'screen-hall-next.json');
  const intruderState = join(work, 'intruder-state.json');
  const reportPath = reportArg ?? join(work, 'pairing-demo-report.json');

  const planTime = Date.now();
  const plan = {
    version: 1,
    service: 'field-pairing-demo',
    rooms: [
      { id: OLD_ROOM, durationMs: 120_000, retention: 8 },
      { id: NEXT_ROOM, durationMs: 120_000, retention: 8 },
    ],
    principals: [
      { id: 'editor', name: 'tour-editor', grants: [OLD_ROOM, NEXT_ROOM].map(room => ({ room, role: 'writer', from: planTime - 60_000, until: planTime + 7_200_000 })) },
      { id: 'reviewer', name: 'tour-reviewer', grants: [OLD_ROOM, NEXT_ROOM].map(room => ({ room, role: 'reviewer', from: planTime - 60_000, until: planTime + 7_200_000 })) },
      { id: 'manager', name: 'duty-manager', grants: [OLD_ROOM, NEXT_ROOM].map(room => ({ room, role: 'operator', from: planTime - 60_000, until: planTime + 7_200_000 })) },
      { id: 'resident-screen', name: 'resident-screen', grants: [OLD_ROOM, NEXT_ROOM].map(room => ({ room, role: 'player', from: planTime - 60_000, until: planTime + 7_200_000 })) },
    ],
  };
  provision(plan, materials);
  const directoryFile = join(materials, 'directory.json');
  const trust = directory(localDocument(directoryFile));
  createService(dbPath, localDocument(directoryFile));
  const api = service(dbPath);
  const gateway = await listen(api);
  const gatewayPort = Number(new URL(gateway.url).port);

  // A one-shot reply-dropping proxy: forwards the request, lets the gateway
  // commit and answer, then destroys the client connection so the receipt is lost.
  let dropRule = null;
  const proxy = createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('error', () => { try { res.destroy(); } catch { /* already gone */ } });
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      let matched = false;
      if (dropRule) {
        try {
          const packet = JSON.parse(body.toString('utf8'));
          matched = packet?.document?.action === dropRule.action &&
            packet?.document?.operation === dropRule.operation;
        } catch { matched = false; }
      }
      const upstream = httpRequest({
        hostname: '127.0.0.1', port: gatewayPort, path: req.url, method: req.method,
        headers: { ...req.headers, host: gateway.authority },
      }, up => {
        if (dropRule && matched) {
          dropRule = null;
          up.destroy();
          res.destroy();
          req.socket?.destroy();
          return;
        }
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      });
      upstream.on('error', () => { try { res.destroy(); } catch { /* client gone */ } });
      upstream.end(body);
    });
  });
  await new Promise((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', resolve);
  });
  const url = 'http://127.0.0.1:' + proxy.address().port;

  const steps = [];
  const evidence = {
    generatedAt: new Date().toISOString(), workdir: work, reportPath,
    gatewayUrl: gateway.url, proxyUrl: url,
    rooms: { old: OLD_ROOM, next: NEXT_ROOM },
    devices: { [DEVICE_ID]: null, [INTRUDER_ID]: null },
    pairings: {}, captions: {}, records: {},
  };

  async function beat(beatId, title, fn) {
    const started = Date.now();
    try {
      const detail = (await fn()) ?? {};
      const record = { beat: beatId, title, ok: true, durationMs: Date.now() - started, ...detail };
      steps.push(record);
      process.stdout.write(`\n✓ [${beatId}] ${title}\n`);
      for (const line of detail.lines ?? []) process.stdout.write(`    ${line}\n`);
      return detail;
    } catch (error) {
      const record = {
        beat: beatId, title, ok: false, durationMs: Date.now() - started,
        error: { code: error?.code ?? 'failure', message: error?.message ?? String(error) },
      };
      steps.push(record);
      throw error;
    }
  }

  const credentialFile = id => join(materials, `${id}.credentials.json`);
  let inputSeq = 0;
  const inputFile = payload => {
    const path = join(inputs, `input-${String(++inputSeq).padStart(3, '0')}.json`);
    writeJson(path, payload);
    return path;
  };
  const staffSubmit = (id, room, operation, action, payloadOrPath, isPath = false) =>
    runCli(['submit', '--url', url, '--directory', directoryFile, '--credentials', credentialFile(id),
      '--room', room, '--operation', operation, '--action', action,
      '--input', isPath ? payloadOrPath : inputFile(payloadOrPath)]);
  const manager = (room, operation, action, payload) => staffSubmit('manager', room, operation, action, payload);

  try {
    process.stdout.write(`合成现场配对演练\n工作目录: ${work}\n网关: ${gateway.url}  丢回复代理: ${url}\n`);

    // --- 两台设备各自的密钥 -------------------------------------------------
    const key1 = await beat('device-keys', '临时屏与另一台终端分别生成自己的设备密钥', async () => {
      const a = await runCli(['device-key', '--output', join(devices, DEVICE_ID + '.key.json'), '--id', DEVICE_ID]);
      assert.equal(a.code, 0, a.stderr);
      const b = await runCli(['device-key', '--output', join(devices, INTRUDER_ID + '.key.json'), '--id', INTRUDER_ID]);
      assert.equal(b.code, 0, b.stderr);
      evidence.devices[DEVICE_ID] = { publicKey: a.json.publicKey, keyFile: join(devices, DEVICE_ID + '.key.json'), mode: statSync(join(devices, DEVICE_ID + '.key.json')).mode & 0o777 };
      evidence.devices[INTRUDER_ID] = { publicKey: b.json.publicKey, keyFile: join(devices, INTRUDER_ID + '.key.json') };
      return { lines: [`${DEVICE_ID} 公钥 ${a.json.publicKey.slice(0, 24)}…`, `${INTRUDER_ID} 公钥 ${b.json.publicKey.slice(0, 24)}…`, '设备私钥文件权限 0600'] };
    });

    // --- 两个会场各发布一条合成字幕 ---------------------------------------
    const OLD_TEXT = '旧会场：临时屏配对成功后取到的合成字幕';
    const NEXT_TEXT = '下一场：转场后凭本次配对取到的字幕';
    await beat('publish-content', '编审与审片在两个会场分别发布合成字幕', async () => {
      const oldDraft = await staffSubmit('editor', OLD_ROOM, 'old-draft-op', 'draft',
        { cue: 'old-welcome', base: 0, startMs: 0, endMs: 5000, text: OLD_TEXT });
      assert.equal(oldDraft.code, 0, oldDraft.stderr);
      const od = oldDraft.json.result;
      const oldDecide = await staffSubmit('reviewer', OLD_ROOM, 'old-approve-op', 'decide',
        { cue: od.cue, revision: od.revision, digest: od.digest, decision: 'publish' });
      assert.equal(oldDecide.code, 0, oldDecide.stderr);
      const nextDraft = await staffSubmit('editor', NEXT_ROOM, 'next-draft-op', 'draft',
        { cue: 'next-welcome', base: 0, startMs: 0, endMs: 6000, text: NEXT_TEXT });
      assert.equal(nextDraft.code, 0, nextDraft.stderr);
      const nd = nextDraft.json.result;
      const nextDecide = await staffSubmit('reviewer', NEXT_ROOM, 'next-approve-op', 'decide',
        { cue: nd.cue, revision: nd.revision, digest: nd.digest, decision: 'publish' });
      assert.equal(nextDecide.code, 0, nextDecide.stderr);
      evidence.captions[OLD_ROOM] = { cue: od.cue, revision: od.revision, sequence: oldDecide.json.result.sequence };
      evidence.captions[NEXT_ROOM] = { cue: nd.cue, revision: nd.revision, sequence: nextDecide.json.result.sequence };
      return { lines: [`${OLD_ROOM}: ${od.cue} rev${od.revision} 发布序号 ${oldDecide.json.result.sequence}`,
        `${NEXT_ROOM}: ${nd.cue} rev${nd.revision} 发布序号 ${nextDecide.json.result.sequence}`] };
    });

    // --- 1) 现场配对：开立申请 + 确认（回执丢失）+ 重试 --------------------
    const applyA = await beat('pair-old-apply', '① 场务现场核验设备密钥，为旧会场开立有期限配对申请', async () => {
      const r = await manager(OLD_ROOM, 'pair-old-apply-1', 'pair-apply', {
        deviceId: DEVICE_ID, deviceKey: evidence.devices[DEVICE_ID].publicKey,
        label: '巡演临时屏 01（旧会场当晚借用）', ttlMs: 3_600_000,
      });
      assert.equal(r.code, 0, r.stderr);
      const p = r.json.result.pairing;
      evidence.pairings.P_A = { id: p.id, status: p.status, credential: null };
      return { pairing: p, lines: [`pairingId=${p.id}`, `status=${p.status} 绑定设备=${p.deviceId} 会场=${p.room} 期限至=${p.expiresAt}`] };
    });
    const P_A = applyA.pairing.id;
    const confirmAInput = inputFile({ pairing: P_A });

    const lost = await beat('confirm-reply-lost', '② 发出确认后回执在传输中丢失（代理丢弃响应）', async () => {
      dropRule = { action: 'pair-confirm', operation: 'pair-old-confirm-1' };
      const r = await staffSubmit('manager', OLD_ROOM, 'pair-old-confirm-1', 'pair-confirm', confirmAInput, true);
      assert.notEqual(r.code, 0, '丢回复时 CLI 应当失败');
      assert.equal(r.json, null, '丢失响应时不应得到确认结果');
      const transportCode = r.error?.code ?? 'transport-error';
      assert.ok(dropRule === null, '丢回复代理应当已经消费本次规则');
      evidence.records.lostConfirmTransport = transportCode;
      return { lostCliCode: r.code, transportErrorCode: transportCode,
        lines: [`CLI 以退出码 ${r.code} 失败，传输错误码=${transportCode}`, '网关侧确认事务已提交（响应在代理处被丢弃）'] };
    });

    const retryA = await beat('confirm-retry', '③ 用同一办理操作与同一输入重试，拿回同一份批准（replay）', async () => {
      const r = await staffSubmit('manager', OLD_ROOM, 'pair-old-confirm-1', 'pair-confirm', confirmAInput, true);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.json.replay, true, '重试必须命中幂等回放而不是新建批准');
      assert.equal(r.json.result.pairing.id, P_A);
      assert.equal(r.json.result.credential.pairing, P_A);
      assert.equal(r.json.result.credential.deviceId, DEVICE_ID);
      assert.equal(r.json.result.credential.room, OLD_ROOM);
      evidence.pairings.P_A.credential = r.json.result.credential;
      return { replay: true, pairingId: P_A, credential: r.json.result.credential,
        lines: [`replay=true，返回的 pairingId 仍为 ${P_A}`, `资格绑定 ${r.json.result.credential.deviceId} @ ${r.json.result.credential.room}，until=${r.json.result.credential.until}`] };
    });

    // --- 真机领取 + 另一台终端尝试领取 ------------------------------------
    const claimAInput = inputFile({ pairing: P_A });
    const claimA = await beat('claim-real-device', '④ 已确认的这台屏用自己的密钥领取资格', async () => {
      const r = await runCli(['pair-claim', '--url', url, '--directory', directoryFile, '--room', OLD_ROOM,
        '--operation', 'claim-old-1', '--device-credentials', join(devices, DEVICE_ID + '.key.json'), '--input', claimAInput]);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.json.result.pairing.status, 'active');
      assert.equal(r.json.result.claimed, true);
      evidence.pairings.P_A.claimedAt = r.json.result.pairing.claimedAt;
      return { pairing: r.json.result.pairing, lines: [`${P_A} 状态 active，claimAt=${r.json.result.pairing.claimedAt}`] };
    });

    await beat('intruder-claim-rejected', '⑤ 另一台终端持自己的密钥尝试领取同一份批准，被设备绑定拒绝', async () => {
      const claim = await runCli(['pair-claim', '--url', url, '--directory', directoryFile, '--room', OLD_ROOM,
        '--operation', 'claim-intruder-1', '--device-credentials', join(devices, INTRUDER_ID + '.key.json'),
        '--input', inputFile({ pairing: P_A })]);
      const claimError = expectFailure(claim, 'pair-device-mismatch');
      const play = await runCli(['device-playback', '--url', url, '--directory', directoryFile, '--room', OLD_ROOM,
        '--operation', 'pb-intruder-1', '--state', intruderState,
        '--device-credentials', join(devices, INTRUDER_ID + '.key.json'), '--pairing', P_A]);
      const playError = expectFailure(play, 'pair-device-mismatch');
      assert.ok(!existsSync(intruderState), '被拒终端不得产生本地快照');
      evidence.records.intruder = { claim: claimError, playback: playError, stateCreated: existsSync(intruderState) };
      return { rejected: [claimError.code, playError.code], lines: ['pair-claim → pair-device-mismatch',
        'device-playback → pair-device-mismatch', '第二台终端拿不到资格，也没有落盘快照'] };
    });

    // --- 播放器继续读一次旧会场（带本地可播帧） ----------------------------
    const oldRead = await beat('old-venue-read', '⑥ 播放器用旧配对继续同步旧会场，并在节目时点渲染字幕', async () => {
      const r = await runCli(['device-playback', '--url', url, '--directory', directoryFile, '--room', OLD_ROOM,
        '--operation', 'old-poll-1', '--state', oldState,
        '--device-credentials', join(devices, DEVICE_ID + '.key.json'), '--pairing', P_A, '--at', '2500']);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.json.caption?.text, OLD_TEXT);
      assert.equal(r.json.nextChangeAt, 5000);
      const state = JSON.parse(readFileSync(oldState, 'utf8'));
      assert.equal(state.kind, 'tour-device-screen-v1');
      assert.equal(state.pairing, P_A);
      assert.ok(readFileSync(oldState, 'utf8').includes(OLD_TEXT));
      const mode = statSync(oldState).mode & 0o777;
      assert.equal(mode, 0o600);
      evidence.records.oldLocalCache = { file: oldState, mode, cues: state.captions.length, cursorAfter: state.cursor.after };
      return { frame: r.json, cacheCues: state.captions.length, fileMode: mode,
        lines: [`--at 2500 渲染: ${r.json.caption.text}`, `下次变动 ${r.json.nextChangeAt}ms；本地快照 ${oldState}（0600，${state.captions.length} 条）`] };
    });

    // --- 新会场：两份同时待核申请，只兑现其中一次 --------------------------
    const applyB1 = await beat('next-apply-first', '⑦ 同一屏在新会场产生第一份待核申请', async () => {
      const r = await manager(NEXT_ROOM, 'pair-next-apply-1', 'pair-apply', {
        deviceId: DEVICE_ID, deviceKey: evidence.devices[DEVICE_ID].publicKey,
        label: '下一场临时屏申请·第一次（现场复核前）', ttlMs: 3_600_000,
      });
      assert.equal(r.code, 0, r.stderr);
      evidence.pairings.P_B1 = { id: r.json.result.pairing.id, status: 'pending', credential: null };
      return { pairingId: evidence.pairings.P_B1.id, lines: [`${evidence.pairings.P_B1.id} pending`] };
    });
    const P_B1 = evidence.pairings.P_B1.id;

    const applyB2 = await beat('next-apply-chosen', '⑧ 现场复核后为同一屏开立第二份申请（本次采用的办理）', async () => {
      const r = await manager(NEXT_ROOM, 'pair-next-apply-2', 'pair-apply', {
        deviceId: DEVICE_ID, deviceKey: evidence.devices[DEVICE_ID].publicKey,
        label: '下一场临时屏申请·现场复核后采用', ttlMs: 3_600_000,
      });
      assert.equal(r.code, 0, r.stderr);
      evidence.pairings.P_B2 = { id: r.json.result.pairing.id, status: 'pending', credential: null };
      assert.notEqual(P_B1, evidence.pairings.P_B2.id);
      return { pairingId: evidence.pairings.P_B2.id, lines: [`${evidence.pairings.P_B2.id} pending（与第一份是不同办理实例）`] };
    });
    const P_B2 = evidence.pairings.P_B2.id;

    const confirmB2 = await beat('confirm-chosen-next', '⑨ 只确认第二份申请；第一份保持待核', async () => {
      const r = await manager(NEXT_ROOM, 'pair-next-confirm-2', 'pair-confirm', { pairing: P_B2 });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.json.result.pairing.status, 'confirmed');
      evidence.pairings.P_B2.credential = r.json.result.credential;
      return { pairing: r.json.result.pairing, lines: [`${P_B2} confirmed；${P_B1} 仍为 pending，未被兑现`] };
    });

    // --- 新场未就绪 / 双接通防护 ------------------------------------------
    await beat('transition-not-ready-guard', '⑩ 试图把转场指向仍待核的第一份申请：被拒，旧场仍唯一接通', async () => {
      const r = await manager(OLD_ROOM, 'transition-try-b1', 'pair-transition', { from: P_A, to: P_B1 });
      const error = expectFailure(r, 'successor-not-ready');
      const listOld = await manager(OLD_ROOM, 'list-old-before-cut', 'pair-list',
        { status: 'any', device: DEVICE_ID, after: 0, limit: 32 });
      assert.equal(listOld.code, 0, listOld.stderr);
      const listNext = await manager(NEXT_ROOM, 'list-next-before-cut', 'pair-list',
        { status: 'any', device: DEVICE_ID, after: 0, limit: 32 });
      assert.equal(listNext.code, 0, listNext.stderr);
      const all = [...listOld.json.result.items, ...listNext.json.result.items];
      const active = all.filter(item => item.effectiveStatus === 'active').map(item => item.id);
      assert.deepEqual(active, [P_A]);
      evidence.records.beforeCutLists = {
        old: listOld.json.result.items.map(p => ({ id: p.id, status: p.status, effective: p.effectiveStatus })),
        next: listNext.json.result.items.map(p => ({ id: p.id, status: p.status, effective: p.effectiveStatus })),
      };
      return { error: error.code, active, lines: ['pair-transition → successor-not-ready',
        `两会场记录中 effectiveStatus=active 的只有 ${P_A}，不会把两场都显示为已接通`] };
    });

    await beat('early-claim-guard', '⑪ 旧配对尚未收口时，设备提前领取新配对：被要求先转场', async () => {
      const r = await runCli(['pair-claim', '--url', url, '--directory', directoryFile, '--room', NEXT_ROOM,
        '--operation', 'claim-next-early', '--device-credentials', join(devices, DEVICE_ID + '.key.json'),
        '--input', inputFile({ pairing: P_B2 })]);
      const error = expectFailure(r, 'pairing-transition-required');
      return { error: error.code, lines: ['pair-claim → pairing-transition-required（一台屏同时只允许一个接通配对）'] };
    });

    // --- 实际转场 ----------------------------------------------------------
    const transition = await beat('actual-transition', '⑫ 执行实际转场：旧配对收口并链接到已就绪的新配对', async () => {
      const r = await manager(OLD_ROOM, 'transition-cutover-1', 'pair-transition', { from: P_A, to: P_B2 });
      assert.equal(r.code, 0, r.stderr);
      const t = r.json.result.transition;
      assert.equal(t.from.id, P_A);
      assert.equal(t.from.status, 'closed');
      assert.equal(t.from.closeReason, 'transition');
      assert.equal(t.from.successor, P_B2);
      assert.equal(t.to.id, P_B2);
      assert.equal(t.to.status, 'confirmed');
      assert.equal(t.to.predecessor, P_A);
      evidence.records.transition = t;
      return { transition: t, lines: [`${P_A} → closed(reason=transition, successor=${P_B2})`,
        `${P_B2} ← predecessor=${P_A}，仍待设备领取`] };
    });

    // --- 旧场末次读取：缓存明确收口 ---------------------------------------
    const closure = await beat('old-closure-read', '⑬ 播放器对旧会场做末次同步：收到 closed，本地缓存收成空墓碑', async () => {
      const r = await runCli(['device-playback', '--url', url, '--directory', directoryFile, '--room', OLD_ROOM,
        '--operation', 'old-closure-poll-1', '--state', oldState,
        '--device-credentials', join(devices, DEVICE_ID + '.key.json'), '--pairing', P_A]);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.json.mode, 'closed');
      assert.equal(r.json.closed, true);
      assert.deepEqual(r.json.captions, []);
      const onDisk = readFileSync(oldState, 'utf8');
      const tombstone = JSON.parse(onDisk);
      assert.equal(tombstone.closed, true);
      assert.deepEqual(tombstone.captions, []);
      assert.ok(!onDisk.includes(OLD_TEXT), '旧字幕正文必须从受管播放器缓存中清除');
      const retry = await runCli(['device-playback', '--url', url, '--directory', directoryFile, '--room', OLD_ROOM,
        '--operation', 'old-closure-poll-2', '--state', oldState,
        '--device-credentials', join(devices, DEVICE_ID + '.key.json'), '--pairing', P_A]);
      assert.equal(retry.code, 0, retry.stderr);
      assert.equal(retry.json.mode, 'closed');
      evidence.records.oldClosure = { mode: r.json.mode, tombstone: { closed: tombstone.closed, captions: tombstone.captions.length, fileMode: statSync(oldState).mode & 0o777 }, retryMode: retry.json.mode };
      return { closureMode: r.json.mode, retryMode: retry.json.mode, lines: ['末次同步 mode=closed，状态文件改写为 closed 墓碑且无字幕',
        `旧字幕正文已不在 ${oldState} 中；再次同步仍只得到 closed，旧场读取明确终止`] };
    });

    // --- 新场领取 + 同步 + 本地可播结果 ------------------------------------
    const claimNext = await beat('claim-next', '⑭ 设备在新会场领取本次兑现的申请', async () => {
      const r = await runCli(['pair-claim', '--url', url, '--directory', directoryFile, '--room', NEXT_ROOM,
        '--operation', 'claim-next-1', '--device-credentials', join(devices, DEVICE_ID + '.key.json'),
        '--input', inputFile({ pairing: P_B2 })]);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.json.result.pairing.status, 'active');
      evidence.pairings.P_B2.claimedAt = r.json.result.pairing.claimedAt;
      return { lines: [`${P_B2} active，claimAt=${r.json.result.pairing.claimedAt}`] };
    });

    const nextRead = await beat('next-venue-sync', '⑮ 播放器同步下一场并检查这一屏的本地可播结果', async () => {
      const r = await runCli(['device-playback', '--url', url, '--directory', directoryFile, '--room', NEXT_ROOM,
        '--operation', 'next-poll-1', '--state', nextState,
        '--device-credentials', join(devices, DEVICE_ID + '.key.json'), '--pairing', P_B2, '--at', '3000']);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.json.caption?.cue, 'next-welcome');
      assert.equal(r.json.caption?.text, NEXT_TEXT);
      assert.equal(r.json.nextChangeAt, 6000);
      const state = JSON.parse(readFileSync(nextState, 'utf8'));
      assert.equal(state.pairing, P_B2);
      assert.equal(state.closed, false);
      assert.ok(readFileSync(nextState, 'utf8').includes(NEXT_TEXT));
      const mode = statSync(nextState).mode & 0o777;
      assert.equal(mode, 0o600);
      evidence.records.nextLocalCache = { file: nextState, mode, cues: state.captions.map(c => ({ cue: c.cue, revision: c.revision, text: c.text })), frame: r.json };
      return { frame: r.json, lines: [`--at 3000 本屏可播: ${r.json.caption.text}`, `cue=${r.json.caption.cue} rev=${r.json.caption.revision}，下次变动 ${r.json.nextChangeAt}ms`,
        `本地快照 ${nextState}（0600）绑定 pairing=${P_B2}`] };
    });

    // --- 场务办理记录：pair-list / audit / verify / receipt ----------------
    const records = await beat('staff-records', '⑯ 场务核对办理记录：哪次申请兑现、账本是否完整、回执可否找回', async () => {
      const listOld = await manager(OLD_ROOM, 'list-old-final', 'pair-list', { status: 'any', device: null, after: 0, limit: 64 });
      assert.equal(listOld.code, 0, listOld.stderr);
      const listNext = await manager(NEXT_ROOM, 'list-next-final', 'pair-list', { status: 'any', device: null, after: 0, limit: 64 });
      assert.equal(listNext.code, 0, listNext.stderr);
      const auditOld = await manager(OLD_ROOM, 'audit-old-final', 'audit', { after: 0, limit: 64 });
      assert.equal(auditOld.code, 0, auditOld.stderr);
      const auditNext = await manager(NEXT_ROOM, 'audit-next-final', 'audit', { after: 0, limit: 64 });
      assert.equal(auditNext.code, 0, auditNext.stderr);
      const verifyOld = await manager(OLD_ROOM, 'verify-old-final', 'verify', { head: null });
      assert.equal(verifyOld.code, 0, verifyOld.stderr);
      const verifyNext = await manager(NEXT_ROOM, 'verify-next-final', 'verify', { head: null });
      assert.equal(verifyNext.code, 0, verifyNext.stderr);
      const receipt = await manager(OLD_ROOM, 'receipt-confirm-a', 'receipt', { original: 'pair-old-confirm-1' });
      assert.equal(receipt.code, 0, receipt.stderr);
      assert.equal(receipt.json.result.action, 'pair-confirm');
      assert.equal(receipt.json.result.result.credential.pairing, P_A);

      evidence.records.pairListOld = listOld.json.result.items;
      evidence.records.pairListNext = listNext.json.result.items;
      evidence.records.auditOldEvents = auditOld.json.result.events.map(e => ({ number: e.number, event: e.event, actor: e.actor, reference: e.reference, details: e.details }));
      evidence.records.auditNextEvents = auditNext.json.result.events.map(e => ({ number: e.number, event: e.event, actor: e.actor, reference: e.reference, details: e.details }));
      evidence.records.verifyOld = verifyOld.json.result;
      evidence.records.verifyNext = verifyNext.json.result;
      evidence.records.recoveredReceipt = receipt.json.result;

      const nextEvents = evidence.records.auditNextEvents.map(e => `${e.event}:${e.reference}`);
      assert.ok(nextEvents.includes(`pair-applied:${P_B1}`));
      assert.ok(nextEvents.includes(`pair-applied:${P_B2}`));
      assert.ok(nextEvents.includes(`pair-confirmed:${P_B2}`));
      assert.ok(nextEvents.includes(`pair-claimed:${P_B2}`));
      assert.ok(!nextEvents.includes(`pair-confirmed:${P_B1}`));
      const oldClose = evidence.records.auditOldEvents.find(e => e.event === 'pair-closed' && e.reference === P_A);
      assert.ok(oldClose && oldClose.details.successor === P_B2 && oldClose.details.reason === 'transition');
      assert.equal(verifyOld.json.result.pairings, 1);
      assert.equal(verifyNext.json.result.pairings, 2);

      const statusOf = id => [...listOld.json.result.items, ...listNext.json.result.items].find(p => p.id === id);
      const finalStates = {
        [P_A]: statusOf(P_A).status,
        [P_B1]: statusOf(P_B1).status,
        [P_B2]: statusOf(P_B2).status,
      };
      assert.deepEqual(finalStates, { [P_A]: 'closed', [P_B1]: 'pending', [P_B2]: 'active' });
      evidence.records.finalStates = finalStates;
      return { finalStates, verify: { old: verifyOld.json.result.head.slice(0, 16), next: verifyNext.json.result.head.slice(0, 16) },
        lines: [`最终状态: P_A=${finalStates[P_A]}（旧场已收口）, P_B1=${finalStates[P_B1]}（未兑现）, P_B2=${finalStates[P_B2]}（当前接通）`,
          `账本校验通过: old events=${verifyOld.json.result.events} pairings=${verifyOld.json.result.pairings}; next events=${verifyNext.json.result.events} pairings=${verifyNext.json.result.pairings}`,
          `receipt 找回 pair-old-confirm-1 → credential.pairing=${receipt.json.result.result.credential.pairing}`] };
    });

    // --- 汇总与报告 --------------------------------------------------------
    const passed = steps.filter(s => s.ok).length;
    const report = {
      result: 'PASS',
      passedBeats: passed,
      totalBeats: steps.length,
      evidence,
      steps,
    };
    writeJson(reportPath, report);
    if (reportArg && reportArg !== reportPath) writeJson(reportArg, report);
    process.stdout.write(`\n============================================================\n`);
    process.stdout.write(`合成演练完成：${passed}/${steps.length} 个步骤通过，结论 PASS\n`);
    process.stdout.write(`报告: ${reportPath}${reportArg && reportArg !== reportPath ? `\n副本: ${reportArg}` : ''}\n`);
    process.stdout.write(`工作目录（含设备密钥、状态文件、数据库）: ${work}\n`);
    process.stdout.write(`============================================================\n`);
    return report;
  } finally {
    await new Promise(resolve => proxy.close(resolve));
    await gateway.close();
    api.close();
  }
}

main().catch(error => {
  process.stderr.write(stable({ code: error?.code ?? 'pairing-demo-failed', message: error?.message ?? String(error) }) + '\n');
  process.exitCode = 1;
});
