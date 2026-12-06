# 配对与转场合成演练记录

本目录保存 `npm run pairing-demo`（`bin/pairing-demo.js`）的一次真实运行证据。

- `pairing-demo-run.log`：完整控制台实录（18 个步骤全部 ✓，退出码 0）。
- `pairing-demo-report.json`：结构化报告，含每步结果、配对实例 ID、设备公钥、两会场审计事件、`verify` 账本校验结果、场务 `pair-list`/`receipt` 记录，以及两个播放器状态文件的可播内容与收口状态。

复现：

```sh
npm run pairing-demo -- --report reports/pairing-demo-report.json
```

脚本在系统临时目录新建独立工作目录（含 `materials/` 目录凭据、`devices/` 设备密钥、`gateway.db`、`screen-hall-old.json` 与 `screen-hall-next.json`），启动仅监听 127.0.0.1 的真实回环网关，并在客户端与网关之间放置一次性丢回复代理（指定 `pair-confirm` 操作的响应在代理处被销毁，客户端收到 `ECONNRESET`）。

演练覆盖的要求点：

1. 临时屏用 `device-key` 自持 Ed25519 密钥，场务用 operator 签名 `pair-apply`/`pair-confirm` 完成有期限现场配对；资格绑定设备、会场与 `pair-<hex>` 办理实例。
2. 确认回执丢失后，用同一 `--operation` 与同一输入重试，服务端幂等回放（`replay:true`），返回同一配对与凭证；也可用 `receipt` 找回原始确认结果。
3. 另一台终端持自己的密钥执行 `pair-claim` 与 `device-playback`，均得到 `pair-device-mismatch`，且不产生本地快照。
4. 播放器先用旧配对同步并在 `--at` 时点渲染旧会场字幕（缓存 0600 落盘）。
5. 同一屏在新会场有两份同时待核申请（P_B1、P_B2），只确认 P_B2；指向 P_B1 的转场被 `successor-not-ready` 拒绝，旧配对仍为唯一 active；旧配对未收口时提前领取 P_B2 被 `pairing-transition-required` 拒绝。
6. `pair-transition` 完成实际转场：旧配对 P_A 置 `closed`（successor=P_B2），P_B2 记录 predecessor=P_A。
7. 旧场末次 `device-playback` 返回 `mode:"closed"`，本地状态文件改写为 `closed:true`、空字幕墓碑（旧正文清除），重复同步仍为 closed；新场领取 P_B2 后同步并在 `--at 3000` 渲染下一场中文字幕。
8. 两会场 `verify` 哈希链校验通过（old events=12 pairings=1；next events=12 pairings=2），`audit` 可查 `pair-applied/pair-confirmed/pair-claimed/pair-closed` 全部事件，最终状态 P_A=closed、P_B1=pending（未兑现）、P_B2=active。
