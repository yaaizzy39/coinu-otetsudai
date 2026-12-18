// 「まとめ請求」タブ：複数ブロックの COINU 報酬（プレイヤー分・ロックオーナー分）を
// Etherscan の Write Contract でまとめて請求するための入力を作る。
//
// - 配分の値は、公式サイトの「マイナーごと」と同じ公開データ（r2 の summary.json）から全部の葉を組み直して作る。
//   組み直した Merkle ルートがチェーンの merkleRoot と一致したブロックだけを使う（一致すれば値と proof は正しい）
// - チェーンは公開のノード（eth_call）で読むだけ。秘密鍵は扱わず、取引も送らない
// - 送る前に eth_call で請求の取引をそのまま試し（シミュレーション）、通るものだけを Etherscan に入れる
// - Etherscan の Write ボタンはユーザーが押す
(() => {
  const L = CLAIMLIB;
  const $ = (id) => document.getElementById(id);

  const TOKEN_MINING = '0x65E28cd031a63DFeb4aCD9f921938aFb6faBFC2c';
  const ETH_LOCK = '0x44B0A97C560A96793B532c1157f373b27D8e73bf';
  const START_TIME = 1795248000; // ブロック0の応募開始（2026-11-21 17:00 JST）
  const BLOCK_INTERVAL = 345600; // 4日
  const MAX_BLOCK_NUM = 363;
  const MAX_LEAVES_PER_TX = 20; // 1つの取引に入れる葉の数の上限（多いときは取引を分ける）
  const R2 = 'https://r2.bitcoinu.org/';
  const RPCS = ['https://ethereum-rpc.publicnode.com', 'https://eth.drpc.org', 'https://1rpc.io/eth'];
  const ETHERSCAN_WRITE_URL = `https://etherscan.io/address/${TOKEN_MINING}#writeContract`;
  // ガス代を円で見せるための相場（Chainlink の価格フィード。どちらも小数8桁）
  const FEED_ETH_USD = '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419';
  const FEED_JPY_USD = '0xBcE206caE7f0ec07b545EddE332A47C2F75bbeb3';
  // ガス単価は「基本料金＋チップ（優先手数料）」。チップはウォレットが決めるので、低い場合とよくある初期値の2通りで見積もる
  const TIPS = [
    { label: 'チップ 0.05 gwei', wei: 50_000_000n },
    { label: 'チップ 2 gwei', wei: 2_000_000_000n },
  ];
  const SETTINGS_KEY = 'claimSettings';
  const LIFECYCLE_KEY = 'claimLifecycleCache'; // { [n]: ブロックの状態 }（請求期間が終わって、もう変わらないブロックだけ保存）
  const FILL_KEY = 'etherscanFill';
  const SIG = {
    claimBatch: 'claimBatch((uint256,string,address,uint256)[],bytes32[][])',
    claimLockRewardBatch:
      'claimLockRewardBatch((uint256,uint256,string,uint256,uint256[],uint256)[],uint256[][],bytes32[][])',
  };

  // ---------- 失敗の理由（TokenMining の custom error） ----------
  const ERROR_NAMES = (
    'ReentrancyGuardReentrantCall GuestSourceLocked GuestSourceHashMismatch GuestSourceIncomplete EmptyChunk ChunkTooLarge ' +
    'BadTotalChunks NoChunkZero TotalChunksMismatch OutOfOrderChunk ChunkIndexOutOfRange EvidenceUnset EffectiveProverUnset ' +
    'EffectiveProverChanged MerkleRootMissing ProofAlreadyAttached PvBlockNumMismatch PvRootMismatch PvClaimDataHashMismatch ' +
    'PvEvidenceAccMismatch PvEntryAccMismatch PvRandaoMismatch PvRandaoNotAnchored PvGraceMismatch PvApplicantHashMismatch ' +
    'PvApplicantUpdatedMismatch PvResultManifestMismatch PvPrevResultManifestMismatch PvDeploymentParamsMismatch ' +
    'PvFutureAnchorsMismatch PvRosterMismatch BlockNumberOutOfRange WrongBlockMode BlockStillLocked InvalidMerkleRoot ' +
    'ClaimDataIncomplete VerificationCapExceeded VerificationNotExtended VerificationPeriodEnded LockIdNotInSet ' +
    'InvalidLockIdOrder BlockAlreadyPaidOut InVerificationPeriod EthLockUnset NoPendingChange ZeroAmount ' +
    'EthStakeFromBlockTooEarly OnlyAdmin OnlySuperAdmin EvidenceAlreadySet InvalidEvidence InvalidVerifier InvalidVkey ' +
    'ApplyPendingFirst TimelockNotElapsed AlreadyEnabled ProofRequired LengthMismatch TokenNotSet InvalidRecipient InvalidKey ' +
    'ClaimNotStarted ClaimPeriodEnded EthStakeDenied InvalidStakeBasis InvalidProof AlreadyClaimed ExceedsBlockReward ' +
    'TransferFailed EmptyClaimList EmptyLockSet ZeroShare IneligibleAmount IneligibleIdTo IneligibleUnlockTime ZeroDenominator ' +
    'InvalidLockOwner InvalidUid UidMustBeDigits UidCannotBeZero AlreadySet InvalidEthLock FromBlockNumOutOfRange ' +
    'EthStakeAlreadyActive TokenAddressAlreadySet InvalidTokenAddress InvalidAdmin InvalidSuperAdmin EvidenceWindowOpen TooManyLockIds'
  ).split(' ');
  const ERROR_TEXT = {
    AlreadyClaimed: '請求済みです',
    InvalidProof: '証明（proof）が配分表と合いません',
    InVerificationPeriod: '検証期間中で、まだ請求できません',
    ClaimPeriodEnded: '請求期間が終わっています',
    MerkleRootMissing: '配分表がまだ提出されていません',
    BlockStillLocked: 'ブロックがまだ始まっていません',
    ExceedsBlockReward: 'ブロック報酬の残りが足りません',
    ZeroShare: '取り分が0になります',
    LockIdNotInSet: 'ロックIDが葉のロックの組に入っていません',
    InvalidLockIdOrder: 'ロックIDが昇順に並んでいません',
    IneligibleAmount: '額が0のロックが入っています',
    IneligibleIdTo: 'ロック先がこのプレイヤーでないロックが入っています',
    IneligibleUnlockTime: 'ロック期限が足りないロックが入っています',
    InvalidLockOwner: 'ロックの持ち主のアドレスがありません',
    ZeroDenominator: 'ロック額の合計が0です',
    EmptyClaimList: '請求する項目がありません',
    LengthMismatch: '引数の数が合っていません',
    TooManyLockIds: 'ロックIDが10件を超えています',
    EmptyLockSet: 'ロックIDがありません',
    ZeroAmount: '金額が0です',
    InvalidRecipient: '受取アドレスがありません',
    WrongBlockMode: 'ETHステークモードのブロックです',
    TransferFailed: 'COINUの送金に失敗しました',
    TokenNotSet: 'COINUのトークンが設定されていません',
    EthLockUnset: 'EthLockが設定されていません',
  };
  const ERROR_BY_SELECTOR = new Map(ERROR_NAMES.map((n) => [L.bytesToHex(L.selector(`${n}()`)), n]));

  function describeRevert(data) {
    const hex = String(data || '').toLowerCase();
    const sel = hex.slice(0, 10);
    const name = ERROR_BY_SELECTOR.get(sel);
    if (name) return ERROR_TEXT[name] ? `${ERROR_TEXT[name]}（${name}）` : name;
    if (sel === '0x08c379a0') {
      // Error(string)
      try {
        const w = L.words(`0x${hex.slice(10)}`);
        const len = Number(w[1]);
        const bytes = L.hexToBytes(hex.slice(10 + 128, 10 + 128 + len * 2));
        return new TextDecoder().decode(bytes);
      } catch {
        return 'エラー（Error(string)）';
      }
    }
    if (sel === '0x4e487b71') return 'コントラクト内部のエラー（Panic）';
    return hex && hex !== '0x' ? `不明なエラー（${sel}）` : '理由を返さずに失敗しました';
  }

  class Revert extends Error {
    constructor(data) {
      super(describeRevert(data));
      this.data = data;
    }
  }

  // ---------- イーサリアムのノード（読み取りだけ） ----------
  let rpcIndex = 0;
  async function rpc(method, params) {
    let lastErr;
    for (let k = 0; k < RPCS.length; k++) {
      const i = (rpcIndex + k) % RPCS.length;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20000);
      try {
        const res = await fetch(RPCS[i], {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          signal: ctrl.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const j = await res.json();
        if (j.error) {
          const data = typeof j.error.data === 'string' ? j.error.data : j.error.data?.data;
          if (/revert/i.test(j.error.message || '') || (typeof data === 'string' && data.startsWith('0x'))) {
            throw new Revert(typeof data === 'string' ? data : '0x');
          }
          throw new Error(j.error.message || 'RPC のエラー');
        }
        rpcIndex = i;
        return j.result;
      } catch (e) {
        if (e instanceof Revert) throw e;
        lastErr = e.name === 'AbortError' ? new Error('時間切れ') : e;
      } finally {
        clearTimeout(timer);
      }
    }
    throw new Error(`イーサリアムのノードに接続できませんでした（${lastErr?.message || '不明'}）`);
  }
  const ethCall = (to, data) => rpc('eth_call', [{ to, data }, 'latest']);
  const readWords = async (to, sig, args) => L.words(await ethCall(to, L.encodeCall(sig, args)));

  async function getLifecycle(n) {
    const w = await readWords(TOKEN_MINING, 'getBlockLifecycle(uint256)', [n]);
    return {
      mode: Number(w[0]),
      root: L.wordToBytes32(w[1]),
      vStart: Number(w[2]),
      vEnd: Number(w[3]),
      cEnd: Number(w[4]),
      stage: Number(w[5]),
    };
  }
  async function getProofInfo(n) {
    const w = await readWords(TOKEN_MINING, 'blockStates(uint256)', [n]);
    return { zkEpochPlusOne: Number(w[2]), proofAttachedAt: Number(w[3]) };
  }
  const isClaimUsed = async (n, key) => (await readWords(TOKEN_MINING, 'isClaimUsed(uint256,string)', [n, key]))[0] !== 0n;
  const isLockClaimUsed = async (n, lockId) =>
    (await readWords(TOKEN_MINING, 'usedClaimIds(bytes32)', [L.keccakHex(L.abiEncode(['uint256', 'uint256'], [n, lockId]))]))[0] !== 0n;
  // 1 ETH が何円か（ETH/USD ÷ JPY/USD）。読めなければ null
  async function getEthJpy() {
    try {
      const answer = async (feed) => (await readWords(feed, 'latestRoundData()', []))[1];
      const [ethUsd, jpyUsd] = await Promise.all([answer(FEED_ETH_USD), answer(FEED_JPY_USD)]);
      // int256 なので負の値（最上位ビットが立つ）や0は使わない
      const bad = (v) => v === undefined || v === 0n || v >= 1n << 255n;
      return bad(ethUsd) || bad(jpyUsd) ? null : Number(ethUsd) / Number(jpyUsd);
    } catch {
      return null;
    }
  }
  const getRemaining = async (n) => (await readWords(TOKEN_MINING, 'getBlockRemainingReward(uint256)', [n]))[0];

  // EthLock.getLock は構造体（文字列を含む）を返す: [offset, owner, idFrom, idTo, ofs, ofs, amount, unlockTime, unlocked, ...]
  const lockCache = new Map();
  function getLock(id) {
    const key = String(id);
    if (!lockCache.has(key)) {
      lockCache.set(
        key,
        readWords(ETH_LOCK, 'getLock(uint256)', [id]).then((w) => ({
          owner: L.wordToAddress(w[1]),
          idFrom: w[2],
          idTo: w[3],
          amount: w[6],
          unlockTime: w[7],
          unlocked: w[8] !== 0n,
        }))
      );
      lockCache.get(key).catch(() => lockCache.delete(key));
    }
    return lockCache.get(key);
  }

  async function mapLimit(list, limit, fn) {
    const out = new Array(list.length);
    let next = 0;
    const worker = async () => {
      while (next < list.length) {
        const i = next++;
        out[i] = await fn(list[i], i);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
    return out;
  }

  async function getJson(path) {
    const res = await fetch(R2 + path, { cache: 'no-cache' });
    if (res.status === 404 || res.status === 403) return null;
    if (!res.ok) throw new Error(`${path} を読めませんでした（HTTP ${res.status}）`);
    return res.json();
  }

  // 抽選の記録から、ロック元が自分（idFrom = 自分の uid）のロックIDを集める
  function myLocksFromSelection(sel, uid) {
    const ids = new Set();
    for (const p of sel?.players || []) {
      let dep = p.data?.depIds;
      try {
        if (typeof dep === 'string') dep = JSON.parse(dep);
      } catch {
        continue;
      }
      for (const d of dep?.deposits || []) if (String(d.idFrom) === uid && d.id != null) ids.add(String(d.id));
    }
    return ids;
  }

  // ---------- 状態 ----------
  let busy = false;
  let blocks = []; // { n, lc, state, items, note, zk }
  let txs = null; // シミュレーション済みの取引（選択を変えたら null に戻す）

  const allItems = () => blocks.flatMap((b) => b.items);
  const selectedItems = () => allItems().filter((i) => i.status === 'ok' && i.selected);

  // ---------- 調べる ----------
  function normalizeUid(v) {
    const s = String(v || '').trim();
    const m = s.match(/[?&]id=(\d+)/) || s.match(/^(\d+)$/);
    return m && L.isUid(m[1]) ? m[1] : '';
  }
  // サイトにログイン中の自分のIDを欄に入れる。見つからなければ ''
  async function fetchUid() {
    busy = true;
    render();
    setStatus('COINUのサイトから、ログイン中のユーザーIDを読んでいます…');
    try {
      const uid = await SITEUSER.read().catch(() => '');
      if (uid) $('cUid').value = uid;
      else setStatus('ログイン中のユーザーIDが見つかりませんでした。このブラウザで bitcoinu.org にログインしてから、もう一度押してください（IDを手で入れても使えます）。', 'ng');
      return uid;
    } finally {
      busy = false;
      render();
    }
  }

  async function onFetchUid() {
    if (busy) return;
    const uid = await fetchUid();
    if (uid) setStatus(`ユーザーID ${uid} を入れました。「請求できる報酬を調べる」で探します。`, 'ok');
  }
  const parseIds = (v) =>
    new Set(
      String(v || '')
        .split(/[\s,、，]+/)
        .map((s) => s.trim())
        .filter((s) => /^[1-9]\d{0,30}$/.test(s))
    );

  async function scan() {
    if (busy) return;
    // 空欄なら、ログイン中のIDを入れてから調べる
    if (!$('cUid').value.trim() && !(await fetchUid())) return;
    const uid = normalizeUid($('cUid').value);
    if (!uid) return setStatus('ユーザーIDは数字で入れてください（空欄のまま調べると、ログイン中のIDを自動で入れます）。', 'ng');
    $('cUid').value = uid;
    const manual = parseIds($('cLockIds').value);
    $('cLockIds').value = [...manual].join(', ');
    const auto = $('cAutoLocks').checked;
    await chrome.storage.local.set({ [SETTINGS_KEY]: { uid, lockIds: [...manual], autoLocks: auto } });

    busy = true;
    txs = null;
    lockCache.clear();
    render();
    try {
      const now = Date.now() / 1000;
      const last = Math.min(MAX_BLOCK_NUM, Math.floor((now - START_TIME) / BLOCK_INTERVAL));
      const nums = Array.from({ length: Math.max(0, last + 1) }, (_, i) => i);
      // 請求期間が終わったブロックは前回読んだ状態を使い、それ以外だけチェーンから読む
      const saved = (await chrome.storage.local.get(LIFECYCLE_KEY))[LIFECYCLE_KEY] || {};
      const todo = nums.filter((n) => !saved[n]);
      setStatus('ブロックの状態をチェーンから読んでいます…');
      const read = await mapLimit(todo, 4, getLifecycle);
      const lcs = { ...saved };
      todo.forEach((n, i) => (lcs[n] = read[i]));
      const closed = Object.fromEntries(nums.filter((n) => lcs[n].stage > 3).map((n) => [n, lcs[n]]));
      await chrome.storage.local.set({ [LIFECYCLE_KEY]: closed });

      const out = [];
      for (const n of nums) {
        const lc = lcs[n];
        const b = { n, lc, items: [], note: '' };
        if (lc.mode === 1) b.state = 'stake';
        else if (lc.stage === 0) continue;
        else if (lc.stage === 1) b.state = 'noroot';
        else if (lc.stage === 2) b.state = 'verifying';
        else if (lc.stage === 3) b.state = 'claimable';
        else b.state = 'closed';
        out.push(b);
      }

      for (const b of out.filter((x) => x.state === 'claimable' || x.state === 'verifying')) {
        setStatus(`ブロック${b.n}の配分表を確かめています…`);
        await loadBlock(b, uid, manual, auto);
      }
      blocks = out;
      const ok = allItems().filter((i) => i.status === 'ok');
      setStatus(
        ok.length
          ? `請求できる報酬が ${ok.length} 件あります。内容を確かめて「送る前の確認」を押してください。`
          : '請求できる報酬は見つかりませんでした。',
        'ok'
      );
    } catch (e) {
      setStatus(`調べられませんでした: ${e.message}`, 'ng');
    } finally {
      busy = false;
      render();
    }
  }

  async function loadBlock(b, uid, manual, auto) {
    const summary = await getJson(`games/block${b.n}/summary.json`);
    if (!summary) {
      b.state = 'nodata';
      b.note = '公開データ（summary.json）がまだありません。';
      return;
    }
    const built = L.buildBlock(summary);
    if (built.root !== b.lc.root.toLowerCase()) {
      // 公開データから組み直したルートが、チェーンのルートと合わない → このブロックは使わない
      b.state = 'mismatch';
      b.note = '公開データから組み直した配分表がチェーンの配分表と一致しないため、このブロックは扱いません（公式サイトのブロック単位の請求を使ってください）。';
      return;
    }
    b.zk = await getProofInfo(b.n).catch(() => null);
    const wait = b.state === 'verifying';

    // プレイヤー分
    const pl = built.leaves.find((l) => l.kind === 'player' && l.uid === uid);
    if (pl) b.items.push(await playerItem(b, built, pl, wait));

    // ロックオーナー分
    const mine = new Set(manual);
    if (auto) {
      const sel = await getJson(`entries/block${b.n}/game_selection.json`).catch(() => null);
      for (const id of myLocksFromSelection(sel, uid)) mine.add(id);
    }
    for (const leaf of built.leaves) {
      if (leaf.kind !== 'lock') continue;
      for (const id of leaf.lockIds.map(String).filter((x) => mine.has(x))) b.items.push(await lockItem(b, built, leaf, id, wait));
    }

    // ブロック報酬の残りが足りるか
    const okSum = b.items.filter((i) => i.status === 'ok').reduce((a, i) => a + i.amount, 0n);
    if (okSum > 0n) {
      const remaining = await getRemaining(b.n);
      if (okSum > remaining) {
        for (const i of b.items) if (i.status === 'ok') setNg(i, 'ブロック報酬の残りが足りません（ExceedsBlockReward）');
      }
    }
  }

  function setNg(item, reason) {
    item.status = 'ng';
    item.reason = reason;
    item.selected = false;
  }

  async function playerItem(b, built, leaf, wait) {
    const proof = L.proofOf(built.tree, leaf.index);
    const item = {
      id: `p${b.n}`,
      kind: 'player',
      blockNum: b.n,
      leaf,
      proof,
      amount: leaf.amount,
      to: leaf.to,
      status: 'ok',
      selected: true,
    };
    if (!L.verifyProof(proof, built.root, leaf.hash)) setNg(item, '証明（proof）を確かめられませんでした');
    else if (await isClaimUsed(b.n, leaf.key)) {
      item.status = 'claimed';
      item.selected = false;
    } else if (wait) {
      item.status = 'wait';
      item.selected = false;
    }
    return item;
  }

  async function lockItem(b, built, leaf, lockId, wait) {
    const proof = L.proofOf(built.tree, leaf.index);
    const item = {
      id: `l${b.n}_${lockId}`,
      kind: 'lock',
      blockNum: b.n,
      leaf,
      lockId,
      proof,
      amount: 0n,
      to: '',
      status: 'ok',
      selected: true,
    };
    if (!L.verifyProof(proof, built.root, leaf.hash)) {
      setNg(item, '証明（proof）を確かめられませんでした');
      return item;
    }
    // 取り分と送り先（契約の _resolveLockRewardSplit と同じ計算）
    const locks = await Promise.all(leaf.lockIds.map((id) => getLock(id)));
    const required = BigInt(START_TIME + BLOCK_INTERVAL * (b.n + 2));
    const uidNum = BigInt(leaf.uid);
    let denom = 0n;
    for (let k = 0; k < locks.length; k++) {
      const d = locks[k];
      const label = `ロック#${leaf.lockIds[k]}`;
      if (d.amount === 0n) return setNg(item, `${label} の額が0です（IneligibleAmount）`), item;
      if (d.idTo !== uidNum) return setNg(item, `${label} のロック先が違います（IneligibleIdTo）`), item;
      if (d.unlockTime < required) return setNg(item, `${label} のロック期限が足りません（IneligibleUnlockTime）`), item;
      denom += d.amount;
    }
    const me = locks[leaf.lockIds.findIndex((id) => String(id) === lockId)];
    item.amount = (leaf.amount * me.amount) / denom;
    item.to = me.owner;
    item.lockAmount = me.amount;
    if (/^0x0{40}$/.test(me.owner)) return setNg(item, '持ち主のアドレスがありません（InvalidLockOwner）'), item;
    if (item.amount === 0n) return setNg(item, '取り分が0になります（ZeroShare）'), item;

    if (await isLockClaimUsed(b.n, lockId)) {
      item.status = 'claimed';
      item.selected = false;
    } else if (wait) {
      item.status = 'wait';
      item.selected = false;
    }
    return item;
  }

  // ---------- 取引を組む ----------
  function chunk(list, size) {
    const out = [];
    for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
    return out;
  }
  const blockList = (units) => [...new Set(units.map((u) => u.blockNum))].sort((a, b) => a - b);

  // 選んだ項目を、取引の単位（プレイヤー分は葉ごと、ロック分は葉ごとに自分のロックをまとめる）に分ける
  function unitsOf(items) {
    const players = items
      .filter((i) => i.kind === 'player')
      .sort((a, b) => a.blockNum - b.blockNum)
      .map((i) => ({ kind: 'player', blockNum: i.blockNum, leaf: i.leaf, proof: i.proof, items: [i] }));
    const byLeaf = new Map();
    for (const i of items.filter((x) => x.kind === 'lock').sort((a, b) => a.blockNum - b.blockNum)) {
      if (!byLeaf.has(i.leaf.key)) byLeaf.set(i.leaf.key, { kind: 'lock', blockNum: i.blockNum, leaf: i.leaf, proof: i.proof, items: [] });
      byLeaf.get(i.leaf.key).items.push(i);
    }
    for (const u of byLeaf.values()) u.items.sort((a, b) => (BigInt(a.lockId) < BigInt(b.lockId) ? -1 : 1));
    return { players, locks: [...byLeaf.values()] };
  }

  function makeTx(fn, units) {
    let args;
    if (fn === 'claimBatch') {
      args = [
        units.map((u) => [String(u.leaf.blockNum), u.leaf.key, u.leaf.to, String(u.leaf.amount)]),
        units.map((u) => u.proof),
      ];
    } else {
      args = [
        units.map((u) => [
          String(u.leaf.blockNum),
          String(u.leaf.gid),
          u.leaf.uid,
          String(u.leaf.amount),
          u.leaf.lockIds.map(String),
          u.items[0].lockId, // claimLockRewardBatch では使われない
        ]),
        units.map((u) => u.items.map((i) => i.lockId)),
        units.map((u) => u.proof),
      ];
    }
    const items = units.flatMap((u) => u.items);
    const total = items.reduce((a, i) => a + i.amount, 0n);
    const recipients = [...new Set(items.map((i) => i.to.toLowerCase()))];
    return {
      fn,
      units,
      items,
      args,
      calldata: L.encodeCall(SIG[fn], args),
      total,
      recipients,
      title: `${fn === 'claimBatch' ? 'プレイヤー分' : 'ロックオーナー分'} ${items.length}件・ブロック${blockList(units).join(', ')}`,
    };
  }

  function buildTxs(items) {
    const { players, locks } = unitsOf(items);
    return [
      ...chunk(players, MAX_LEAVES_PER_TX).map((u) => makeTx('claimBatch', u)),
      ...chunk(locks, MAX_LEAVES_PER_TX).map((u) => makeTx('claimLockRewardBatch', u)),
    ];
  }

  // ---------- 送る前の確認（eth_call で取引をそのまま試す） ----------
  async function simulate() {
    if (busy) return;
    busy = true;
    txs = null;
    render();
    try {
      let excluded = 0;
      for (let round = 0; round < 3; round++) {
        const list = buildTxs(selectedItems());
        if (!list.length) break;
        let failed = false;
        for (const [k, tx] of list.entries()) {
          setStatus(`取引 ${k + 1}/${list.length} を試しています…`);
          try {
            await ethCall(TOKEN_MINING, tx.calldata);
            tx.gas = BigInt(await rpc('eth_estimateGas', [{ to: TOKEN_MINING, data: tx.calldata }]));
          } catch (e) {
            if (!(e instanceof Revert)) throw e;
            failed = true;
            // 1件ずつ試して、失敗する項目を外す
            for (const u of tx.units) {
              try {
                await ethCall(TOKEN_MINING, makeTx(tx.fn, [u]).calldata);
              } catch (e2) {
                if (!(e2 instanceof Revert)) throw e2;
                for (const i of u.items) setNg(i, `送る前の確認で失敗: ${e2.message}`);
                excluded += u.items.length;
              }
            }
          }
        }
        if (!failed) {
          txs = list;
          break;
        }
      }
      if (txs) {
        // eth_gasPrice はほぼ基本料金だけでチップが入らないので、基本料金を直接読んでチップは別に足す
        const [baseFee, ethJpy] = await Promise.all([
          rpc('eth_getBlockByNumber', ['latest', false]).then((b) => BigInt(b.baseFeePerGas), () => 0n),
          getEthJpy(),
        ]);
        for (const tx of txs) Object.assign(tx, { baseFee, ethJpy });
        setStatus(
          `${txs.length} 件の取引がどれも通ることを確かめました${excluded ? `（失敗する ${excluded} 件を外しました）` : ''}。「Etherscan を開いて入力する」へ進めます。`,
          'ok'
        );
      } else {
        setStatus(
          selectedItems().length
            ? '取引を試すと失敗します。外せる項目を外しても通りませんでした。'
            : `請求できる項目がありません${excluded ? `（失敗する ${excluded} 件を外しました）` : ''}。`,
          'ng'
        );
      }
    } catch (e) {
      setStatus(`確かめられませんでした: ${e.message}`, 'ng');
    } finally {
      busy = false;
      render();
    }
  }

  // ---------- Etherscan へ ----------
  async function openEtherscan() {
    if (!txs?.length) return;
    const fill = {
      createdAt: Date.now(),
      txs: txs.map((tx) => ({
        fn: tx.fn,
        title: tx.title,
        summary: [
          `合計 ${L.formatCoinu(tx.total)} COINU`,
          `送り先: ${tx.recipients.map(shortAddr).join(', ')}`,
          tx.gas ? `推定ガス ${tx.gas.toLocaleString('en-US')}` : '',
          ...gasCostLines(tx).map((line) => `ガス代 ${line}`),
        ].filter(Boolean),
        args: tx.args,
      })),
    };
    await chrome.storage.local.set({ [FILL_KEY]: fill });
    await chrome.tabs.create({ url: ETHERSCAN_WRITE_URL });
    setStatus('Etherscan を開きました。Write Contract の上に出る枠の「入力する」を押してください。', 'ok');
  }

  // ---------- 表示 ----------
  const shortAddr = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '');
  const pad = (n) => String(n).padStart(2, '0');
  const fmtTime = (sec) => {
    const d = new Date(sec * 1000);
    return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const fmtEth = (wei) => {
    const v = Number(wei) / 1e18;
    return v < 0.0001 ? v.toExponential(2) : v.toFixed(6).replace(/0+$/, '');
  };

  const fmtYen = (yen) => (yen < 1 ? '1円未満' : `${Math.round(yen).toLocaleString('ja-JP')}円`);
  const fmtGwei = (wei) => `${(Number(wei) / 1e9).toFixed(3)} gwei`;
  const gasWei = (tx, tip) => tx.gas * (tx.baseFee + tip);
  const gasYen = (tx, tip) => (tx.gas && tx.baseFee && tx.ethJpy ? (Number(gasWei(tx, tip)) / 1e18) * tx.ethJpy : null);
  // 「チップ 0.05 gwei: 約 0.00012 ETH ≈ 約 28円」のような、チップ別のガス代の見積もり
  function gasCostLines(tx) {
    if (!tx.gas || !tx.baseFee) return [];
    return TIPS.map((t) => {
      const yen = gasYen(tx, t.wei);
      return `${t.label}: 約 ${fmtEth(gasWei(tx, t.wei))} ETH${yen != null ? ` ≈ 約 ${fmtYen(yen)}` : ''}`;
    });
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function setStatus(text, cls = '') {
    $('cStatus').textContent = text;
    $('cStatus').className = `small ${cls}`;
  }

  const STATE_TEXT = {
    claimable: (b) => `請求期間中（${fmtTime(b.lc.cEnd)} まで）`,
    verifying: (b) => `検証期間中（${fmtTime(b.lc.vEnd)} から請求できます）`,
    noroot: () => '集計中（配分表がまだ提出されていません）',
    closed: () => '請求期間が終わりました',
    stake: () => 'ETHステークモードのブロック（この機能では扱いません）',
    nodata: () => '公開データがまだありません',
    mismatch: () => '配分表が一致しません',
  };

  function render() {
    $('cScanBtn').disabled = busy;
    $('cFetchUidBtn').disabled = busy;
    const items = allItems();
    const sel = selectedItems();
    const ok = items.filter((i) => i.status === 'ok');
    $('cResult').hidden = !blocks.length;

    // まとめ
    const sum = (list) => list.reduce((a, i) => a + i.amount, 0n);
    const players = sel.filter((i) => i.kind === 'player');
    const locks = sel.filter((i) => i.kind === 'lock');
    $('cSumCount').textContent = `${sel.length}件（請求できるもの ${ok.length}件）`;
    $('cSumPlayer').textContent = `${L.formatCoinu(sum(players))} COINU（${players.length}件）`;
    $('cSumLock').textContent = `${L.formatCoinu(sum(locks))} COINU（${locks.length}件）`;
    $('cSumTotal').textContent = `${L.formatCoinu(sum(sel))} COINU`;
    $('cSimBtn').disabled = busy || !sel.length;
    $('cFillBtn').disabled = busy || !txs?.length;

    // 取引
    const txBox = $('cTxs');
    txBox.replaceChildren();
    for (const [k, tx] of (txs || []).entries()) txBox.append(txCard(tx, k));
    if (txs?.length) {
      const t0 = txs[0];
      const lines = [];
      if (txs.length > 1) {
        const totals = TIPS.map((t) => {
          const yens = txs.map((tx) => gasYen(tx, t.wei));
          return yens.every((y) => y != null) ? `${t.label}なら 約 ${fmtYen(yens.reduce((a, b) => a + b, 0))}` : null;
        });
        if (totals.every(Boolean)) lines.push(`ガス代の合計（${txs.length}件）: ${totals.join('／')}`);
      }
      if (t0.baseFee) {
        lines.push(
          'ガス代は「基本料金＋チップ（優先手数料）」です。チップはウォレットが上乗せします。' +
            'ウォレットの詳細設定で優先手数料（Priority fee）を下げると安くなります（混んでいなければ 0.01〜0.1 gwei でもすぐ取り込まれます）。'
        );
      }
      if (t0.ethJpy) {
        lines.push(`1 ETH ≈ ${Math.round(t0.ethJpy).toLocaleString('ja-JP')}円（Chainlink の相場）で換算した目安です。基本料金は送るときの混み具合で変わります。`);
      } else if (t0.baseFee) {
        lines.push('円の相場を読めなかったため、ETH だけで表示しています。');
      }
      for (const line of lines) txBox.append(el('p', 'muted small', line));
    }

    // ブロックごと（請求期間が終わったブロックは数だけ出す）
    const list = $('cBlocks');
    list.replaceChildren();
    for (const b of blocks.slice().reverse()) if (b.state !== 'closed') list.append(blockCard(b));
    const closed = blocks.filter((b) => b.state === 'closed').map((b) => b.n);
    if (closed.length) {
      list.append(el('p', 'muted small', `請求期間が終わったブロック: ${closed.length}個（${closed[0]}〜${closed[closed.length - 1]}）`));
    }
  }

  function txCard(tx, k) {
    const box = el('div', 'ctx');
    box.append(el('div', 'ctx-head', `取引${k + 1}: ${tx.fn}`));
    const dl = el('dl', 'facts');
    const add = (dt, dd) => dl.append(el('dt', '', dt), el('dd', '', dd));
    add('内容', tx.title);
    add('合計', `${L.formatCoinu(tx.total)} COINU`);
    add('送り先', tx.recipients.join('\n'));
    if (tx.gas) {
      add('推定ガス', `${tx.gas.toLocaleString('en-US')}${tx.baseFee ? `（いまの基本料金 ${fmtGwei(tx.baseFee)}）` : ''}`);
      const cost = gasCostLines(tx);
      if (cost.length) add('ガス代の目安', cost.join('\n'));
    }
    box.append(dl);

    // 手で入れるとき用の値
    const det = el('details');
    det.append(el('summary', '', '入力する値（手で入れるとき・確かめるとき）'));
    const names = tx.fn === 'claimBatch' ? ['items', 'proofs'] : ['cs', 'myLockIds', 'proofs'];
    names.forEach((name, i) => det.append(copyField(name, JSON.stringify(tx.args[i]))));
    det.append(copyField('calldata（取引のデータ全体）', tx.calldata));
    box.append(det);
    return box;
  }

  function copyField(label, value) {
    const wrap = el('div', 'cfield');
    const head = el('div', 'cfield-head');
    head.append(el('span', '', label));
    const btn = el('button', 'link', 'コピー');
    btn.addEventListener('click', async () => {
      await navigator.clipboard.writeText(value);
      btn.textContent = 'コピーしました';
      setTimeout(() => (btn.textContent = 'コピー'), 1500);
    });
    head.append(btn);
    const ta = el('textarea');
    ta.readOnly = true;
    ta.rows = 3;
    ta.value = value;
    wrap.append(head, ta);
    return wrap;
  }

  function blockCard(b) {
    const card = el('section', 'card cblock');
    const head = el('div', 'hblock-head');
    head.append(el('b', '', `ブロック${b.n}`));
    head.append(el('span', `cstate ${b.state}`, STATE_TEXT[b.state]?.(b) || b.state));
    card.append(head);
    if (b.zk) {
      card.append(
        el(
          'p',
          'muted small',
          b.zk.proofAttachedAt
            ? `配分表: 公開データと一致・ZKP 証明あり（${fmtTime(b.zk.proofAttachedAt)}）`
            : '配分表: 公開データと一致・ZKP 証明なし（証明の必須化の前の期間）'
        )
      );
    }
    if (b.note) card.append(el('p', 'small error', b.note));
    if ((b.state === 'claimable' || b.state === 'verifying') && !b.items.length && !b.note) {
      card.append(el('p', 'muted small', 'このブロックにあなたの報酬はありません。'));
    }
    for (const item of b.items) card.append(itemRow(item));
    return card;
  }

  function itemRow(item) {
    const row = el('label', `citem ${item.status}`);
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = item.status === 'ok' && item.selected;
    cb.disabled = busy || item.status !== 'ok';
    cb.addEventListener('change', () => {
      item.selected = cb.checked;
      txs = null; // 選び直したら確認からやり直す
      setStatus('選び直しました。「送る前の確認」をもう一度押してください。');
      render();
    });
    const body = el('div', 'citem-body');
    const title =
      item.kind === 'player'
        ? `プレイヤー分（グループ${item.leaf.gid}）`
        : `ロック#${item.lockId} の分（${item.leaf.uid === normalizeUid($('cUid').value) ? '自己ロック' : `プレイヤー ${item.leaf.uid}`}・グループ${item.leaf.gid}）`;
    const line1 = el('div', 'citem-title');
    line1.append(el('span', '', title));
    line1.append(el('b', 'num', item.amount ? `${L.formatCoinu(item.amount)} COINU` : '—'));
    body.append(line1);
    const status = {
      ok: item.to ? `送り先 ${shortAddr(item.to)}` : '',
      claimed: '請求済み',
      wait: '検証期間が終わると請求できます',
      ng: item.reason || '請求できません',
    }[item.status];
    body.append(el('div', `small ${item.status === 'ng' ? 'error' : 'muted'}`, status));
    row.append(cb, body);
    return row;
  }

  // ---------- はじめ ----------
  async function init() {
    const data = await chrome.storage.local.get([SETTINGS_KEY, 'historyUserId']);
    const s = data[SETTINGS_KEY] || {};
    $('cUid').value = s.uid || data.historyUserId || '';
    $('cLockIds').value = (s.lockIds || []).join(', ');
    $('cAutoLocks').checked = s.autoLocks !== false;
    $('cScanBtn').addEventListener('click', scan);
    $('cFetchUidBtn').addEventListener('click', onFetchUid);
    $('cUid').addEventListener('keydown', (e) => e.key === 'Enter' && scan());
    $('cSimBtn').addEventListener('click', simulate);
    $('cFillBtn').addEventListener('click', openEtherscan);
    render();
  }

  init();
})();
