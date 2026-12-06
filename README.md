# 巡讲字幕安全网关

一个供巡讲编审和播放器在同一台电脑使用的回环服务。编审通过带签名的请求提交、核对和批准定时字幕。播放器只接收同一会场当前已批准的内容。替换和撤下字幕都会推进会场的播放序号。断线恢复时按最新状态更新，超过增量窗口时替换整个本地快照。

使用 Node.js 22.23.4 和 npm 10.9.9。项目使用 Node 内置 SQLite 和加密模块，没有第三方依赖。运行 `npm test`、`npm run build`、`npm run acceptance`、`npm run pairing-demo`。验收会启动真实回环服务，并用合成字幕实办审核、断线恢复、撤稿和设备停用；配对演练会启动真实回环服务与丢回复代理，实办临时屏配对、丢回执重试、冒领拒绝和跨场转场。

## 启动

`node bin/main.js --help` 列出命令。用 `provision` 生成独立密钥及公用目录，用 `init` 建库，然后用 `serve` 启动。服务仅监听 127.0.0.1，启动时输出包含端口的 URL。操作系统上能读取应用文件或拦截本机通信的主体处在信任边界内。请在受控目录中存储文件，分配相应的凭据，不把回环服务转发到其他网络。

`provision` 的 JSON 输入包含 `version: 1`、`service`、`rooms`、`principals`。会场包含 `id`、`durationMs`、`retention`，其中 retention 是最大增量位置数。每位使用人包含 `id`、`name` 和 `grants`。`name` 代表同一责任人，多个凭据可用同一责任人标识。每项授权含 `room`、`role`、`from`、`until`，时间为 UTC 毫秒戳。角色有 writer、reviewer、player、operator。创建目录时，密钥文件只有所有者读写，完成后才出现公共目录。一个会场内的编审应分给不同责任人。

## 办理

`submit` 对指定动作签名，签名覆盖目录指纹、时间、身份、房间、操作标识和输入。相同写操作可用新签名重试，原操作标识和输入须一致；重试仍需要当前授权。所有房间内的时间区间均左闭右开。

- writer 用 `draft` 送稿，输入 `cue`、`base`、`startMs`、`endMs`、`text`，base 为所引用的前一稿修订号，新字幕从 0 开始。
- reviewer 用 `inspect` 或 `readiness` 看精确修订，再用 `decide` 提交 `cue`、`revision`、`digest` 和 `decision`。自己所属责任人的稿子不可审，准备批准的字幕不可与其他可见字幕重叠。决定为 publish 或 reject。用 `rundown` 按 `status`、`after`、`limit` 查看待办和当前情况，第一页 after 为 null，状态可填 any。
- operator 可用 `withdraw` 撤下当前指定的 `cue`、`revision`，或用 `block` 按 `principal` 和 `reason` 停用某会场的凭据。原因可用 lost-device、end-of-duty 或 administrative。停用会阻止该凭据在本房间继续办理，以及审发尚未发布的该凭据草稿。已发布字幕须按内容撤下。
- player 通过 `playback` 命令为一个房间同步独立状态文件。指定 `--at` 可同步后输出节目时点的字幕与下一次变动时间。网关按房间返回快照或对旧位置的收敛变更，已撤下字幕不会在增量中回放。机器暂不可达时同步命令不输出旧字幕，新一轮成功同步才产生可播放结果。若播放器进程异常退出并留下状态锁文件，操作员可在确认无进程使用该文件后清理锁。
- 仍持办理权限的工作人员可用 `receipt` 在同一会场查自己的 `original` 操作的提交结果。operator 可用 `audit` 或 `delivery` 从 `after` 位置查 `limit` 条记录，初始位置为 0。记录含摘要和决定，不含字幕正文。用 `verify` 的 `head` 输入独立保存的账本末端摘要，或填 null 返回当前校验结果。

## 临时屏现场配对与转场

演出当晚才借出的临时屏没有常驻会场账号，但持有自己的 Ed25519 设备密钥。配对是**按会场、按办理实例、有期限**的：资格证明同时绑定已确认的设备公钥、会场和本次配对实例；知道会场名、持有旧播放光标或旧目录都不能代替资格。

- `device-key --output <密钥文件> [--id <设备标识>]` 在屏上生成设备密钥对，私钥文件以 0600 写入，标准输出给出 `deviceId` 与 SPKI 公钥。设备不写入 `directory.json`，其公钥由场务在配对申请中登记。
- 场务仍用 `submit` 签名，以本会场 operator 授权调用新动作（时间区间同样左闭右开）：
  - `pair-apply`：输入 `deviceId`、`deviceKey`、`label`、`ttlMs`（60000–28800000）。服务端生成 `pair-<24 位十六进制>` 配对办理实例，状态 `pending`。同一设备可以同时存在多份待核申请。
  - `pair-confirm`：输入 `pairing`，把该实例从 `pending` 变为 `confirmed`，返回 `pairing` 视图和含 `binding` 摘要的 `credential`。同一份申请只能兑现一次；用相同 `--operation` 和相同输入（可用新签名、新签发时间）重试走既有幂等回放，返回同一份批准，不会生成第二实例。确认回执丢失后，工作人员可重发同一操作，或用 `receipt --input {"original":"<确认操作标识>"}` 找回原始结果；`pair-list` 与房间 `audit` 记录载明被绑定的是哪台设备、是否已领取。
  - `pair-list`：输入 `status`（`any`/`pending`/`confirmed`/`active`/`closed`）、`device`（可 null）、`after`（偏移）、`limit`，按会场分页；`effectiveStatus` 会把超过 `expiresAt` 的 active 显示为 `expired`。
  - `pair-close`：输入 `pairing`、`reason`（`transition`/`end-of-show`/`administrative`）、`successor`（可 null），显式收口一个配对。
  - `pair-transition`：输入 `from`、`to`。要求 `from` 是本会场当前 `active` 配对、`to` 是同一设备且已 `confirmed` 的下一会场配对；`to` 仍 `pending` 时返回 `successor-not-ready`，原场保持唯一接通。跨会场转场要求该 operator 在两个会场都有有效 operator 授权且未被停用。成功后 `from` 置 `closed`（reason=`transition`，记录 `successor`），`to` 记录 `predecessor`。
- 设备侧用 `pair-claim` 与 `device-playback`，凭据是 `device-key` 生成的私钥文件（`--device-credentials`），不是目录凭据：
  - `pair-claim --room <会场> --operation <操作标识> --device-credentials <设备密钥文件> --input {"pairing":"<配对实例>"}`：设备签名证明持有登记私钥，`confirmed`→`active` 并记录 `claimAt`。若同一设备已有其他 `active` 配对，返回 `pairing-transition-required`，因此新场未就绪或旧场未收口时不可能两场同时接通。另一台设备（不同 `deviceId` 或不同密钥）领取同一实例返回 `pair-device-mismatch`。
  - `device-playback` 参数与 `playback` 类似，但额外需要 `--device-credentials` 和 `--pairing`，状态文件是该配对专属的设备快照。请求签名覆盖 `payload.pairing`，服务端按配对行登记的设备公钥验签，并校验设备、会场、实例与有效期；字幕快照/增量仍复用房间播放序号与光标绑定。配对被关闭后，同步返回 `mode:"closed"` 的空快照；客户端把本地状态文件原子改写为 `closed:true`、`captions:[]` 的墓碑并清除已缓存正文，之后重复同步仍只得到 closed，旧场读取明确终止。
- 配对生命周期事件 `pair-applied`、`pair-confirmed`、`pair-claimed`、`pair-closed` 进入对应会场的哈希链；`verify` 会逐项核对配对行、事件与操作记录，并在结果中返回 `pairings` 计数。转场的跨场链接保存在配对行的 `successor`/`predecessor` 与旧场 `pair-closed` 事件详情中。
- `npm run pairing-demo`（`bin/pairing-demo.js`，可加 `--report <路径>`）在临时目录用真实回环 HTTP 和一次性丢回复代理完成：两会场发布字幕 → 设备密钥 → 旧场配对确认（回执经代理丢失，客户端收到 ECONNRESET）→ 同操作重试得到 replay → 真机领取 → 另一终端冒领被拒且不落盘 → 播放器读旧场并渲染 → 新场两份待核申请只确认一份 → 未就绪转场与提前领取分别被拒 → 实际转场 → 旧场末次 closed 读取与缓存墓碑 → 新场同步渲染 → `pair-list`/`audit`/`verify`/`receipt` 核对。脚本退出码 0 表示全部步骤通过，并写出 JSON 报告。

服务存储保留旧稿与发布沿革。HTTP 应答均声明不缓存，客户端状态文件是本机播放快照，已经查看或复制过的文本仍由原持有者管理。撤下操作控制后续同步。请在目录、公钥及新生成的文件分发完成后再使用合成数据验收。
