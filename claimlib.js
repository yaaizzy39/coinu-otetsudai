// まとめ請求の計算部分（ブラウザでも Node でも動く。外部ライブラリなし）
// - keccak256
// - ABI エンコード（uint256 / address / bytes32 / bool / string / bytes / T[] / タプル）
// - 請求の葉・Merkle ツリー・proof（TokenMining.sol の _verifyMerkleProof と同じ sorted pair）
(function (root) {
  'use strict';

  // ================= keccak256 =================
  const RC = [
    [0x00000001, 0x00000000], [0x00008082, 0x00000000], [0x0000808a, 0x80000000], [0x80008000, 0x80000000],
    [0x0000808b, 0x00000000], [0x80000001, 0x00000000], [0x80008081, 0x80000000], [0x00008009, 0x80000000],
    [0x0000008a, 0x00000000], [0x00000088, 0x00000000], [0x80008009, 0x00000000], [0x8000000a, 0x00000000],
    [0x8000808b, 0x00000000], [0x0000008b, 0x80000000], [0x00008089, 0x80000000], [0x00008003, 0x80000000],
    [0x00008002, 0x80000000], [0x00000080, 0x80000000], [0x0000800a, 0x00000000], [0x8000000a, 0x80000000],
    [0x80008081, 0x80000000], [0x00008080, 0x80000000], [0x80000001, 0x00000000], [0x80008008, 0x80000000],
  ];
  // 回転量 r[x + 5y]
  const ROT = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
  // pi: (x, y) → (y, 2x + 3y)
  const PI = new Array(25);
  for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) PI[x + 5 * y] = y + 5 * ((2 * x + 3 * y) % 5);

  function keccakF(s) {
    const C = new Uint32Array(10);
    const B = new Uint32Array(50);
    for (let round = 0; round < 24; round++) {
      // theta
      for (let x = 0; x < 5; x++) {
        C[2 * x] = s[2 * x] ^ s[2 * (x + 5)] ^ s[2 * (x + 10)] ^ s[2 * (x + 15)] ^ s[2 * (x + 20)];
        C[2 * x + 1] = s[2 * x + 1] ^ s[2 * (x + 5) + 1] ^ s[2 * (x + 10) + 1] ^ s[2 * (x + 15) + 1] ^ s[2 * (x + 20) + 1];
      }
      for (let x = 0; x < 5; x++) {
        const p = (x + 4) % 5;
        const n = (x + 1) % 5;
        const lo = C[2 * n];
        const hi = C[2 * n + 1];
        const dlo = C[2 * p] ^ ((lo << 1) | (hi >>> 31));
        const dhi = C[2 * p + 1] ^ ((hi << 1) | (lo >>> 31));
        for (let y = 0; y < 25; y += 5) {
          s[2 * (x + y)] ^= dlo;
          s[2 * (x + y) + 1] ^= dhi;
        }
      }
      // rho + pi
      for (let i = 0; i < 25; i++) {
        let lo = s[2 * i];
        let hi = s[2 * i + 1];
        let r = ROT[i];
        if (r >= 32) {
          const t = lo;
          lo = hi;
          hi = t;
          r -= 32;
        }
        let nlo = lo;
        let nhi = hi;
        if (r) {
          nlo = (lo << r) | (hi >>> (32 - r));
          nhi = (hi << r) | (lo >>> (32 - r));
        }
        B[2 * PI[i]] = nlo;
        B[2 * PI[i] + 1] = nhi;
      }
      // chi
      for (let y = 0; y < 25; y += 5) {
        for (let x = 0; x < 5; x++) {
          const a = 2 * (x + y);
          const b = 2 * (((x + 1) % 5) + y);
          const c = 2 * (((x + 2) % 5) + y);
          s[a] = B[a] ^ (~B[b] & B[c]);
          s[a + 1] = B[a + 1] ^ (~B[b + 1] & B[c + 1]);
        }
      }
      // iota
      s[0] ^= RC[round][0];
      s[1] ^= RC[round][1];
    }
  }

  const RATE = 136;
  function keccak256(bytes) {
    const s = new Uint32Array(50);
    const len = bytes.length;
    const padded = new Uint8Array(Math.floor(len / RATE) * RATE + RATE);
    padded.set(bytes);
    padded[len] ^= 0x01;
    padded[padded.length - 1] ^= 0x80;
    for (let off = 0; off < padded.length; off += RATE) {
      for (let i = 0; i < RATE / 4; i++) {
        const j = off + 4 * i;
        s[i] ^= padded[j] | (padded[j + 1] << 8) | (padded[j + 2] << 16) | (padded[j + 3] << 24);
      }
      keccakF(s);
    }
    const out = new Uint8Array(32);
    for (let i = 0; i < 8; i++) {
      out[4 * i] = s[i] & 0xff;
      out[4 * i + 1] = (s[i] >>> 8) & 0xff;
      out[4 * i + 2] = (s[i] >>> 16) & 0xff;
      out[4 * i + 3] = (s[i] >>> 24) & 0xff;
    }
    return out;
  }

  // ================= バイト列 =================
  const utf8 = (str) => new TextEncoder().encode(str);
  function hexToBytes(hex) {
    const h = String(hex).replace(/^0x/i, '');
    if (h.length % 2 || /[^0-9a-f]/i.test(h)) throw new Error(`16進数ではありません: ${hex}`);
    const out = new Uint8Array(h.length / 2);
    for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(2 * i, 2), 16);
    return out;
  }
  function bytesToHex(bytes, prefix = true) {
    let s = '';
    for (const b of bytes) s += b.toString(16).padStart(2, '0');
    return prefix ? `0x${s}` : s;
  }
  function concat(parts) {
    const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
    let o = 0;
    for (const p of parts) {
      out.set(p, o);
      o += p.length;
    }
    return out;
  }
  const keccakHex = (bytes) => bytesToHex(keccak256(bytes));
  const keccakText = (str) => keccakHex(utf8(str));

  // ================= ABI エンコード =================
  const MAX_UINT = (1n << 256n) - 1n;
  function word(n) {
    const v = BigInt(n);
    if (v < 0n || v > MAX_UINT) throw new Error(`uint256 の範囲外です: ${n}`);
    return hexToBytes(v.toString(16).padStart(64, '0'));
  }
  function padRight(bytes) {
    const out = new Uint8Array(Math.ceil(bytes.length / 32) * 32);
    out.set(bytes);
    return out;
  }

  // 型の文字列を木にする: 'uint256' / 'uint256[]' / '(uint256,string)[]'
  function parseType(t) {
    t = t.trim();
    if (t.endsWith('[]')) return { kind: 'array', of: parseType(t.slice(0, -2)) };
    if (t.startsWith('(')) {
      const inner = t.slice(1, -1);
      const parts = [];
      let depth = 0;
      let cur = '';
      for (const ch of inner) {
        if (ch === '(') depth++;
        if (ch === ')') depth--;
        if (ch === ',' && depth === 0) {
          parts.push(cur);
          cur = '';
        } else cur += ch;
      }
      if (cur.trim()) parts.push(cur);
      return { kind: 'tuple', of: parts.map(parseType) };
    }
    return { kind: t };
  }
  const isDynamic = (t) =>
    t.kind === 'string' || t.kind === 'bytes' || t.kind === 'array' || (t.kind === 'tuple' && t.of.some(isDynamic));
  const headSize = (t) => (t.kind === 'tuple' && !isDynamic(t) ? t.of.reduce((a, x) => a + headSize(x), 0) : 32);

  function encodeValue(t, v) {
    switch (t.kind) {
      case 'uint256':
        return word(v);
      case 'bool':
        return word(v ? 1 : 0);
      case 'address': {
        const b = hexToBytes(v);
        if (b.length !== 20) throw new Error(`アドレスの形が違います: ${v}`);
        return concat([new Uint8Array(12), b]);
      }
      case 'bytes32': {
        const b = hexToBytes(v);
        if (b.length !== 32) throw new Error(`bytes32 の形が違います: ${v}`);
        return b;
      }
      case 'string':
      case 'bytes': {
        const b = t.kind === 'string' ? utf8(v) : hexToBytes(v);
        return concat([word(b.length), padRight(b)]);
      }
      case 'array':
        return concat([word(v.length), encodeTuple(v.map(() => t.of), v)]);
      case 'tuple':
        return encodeTuple(t.of, v);
      default:
        throw new Error(`未対応の型です: ${t.kind}`);
    }
  }

  function encodeTuple(types, values) {
    if (types.length !== values.length) throw new Error('型と値の数が合いません');
    const heads = [];
    const tails = [];
    let offset = types.reduce((a, t) => a + headSize(t), 0);
    types.forEach((t, i) => {
      if (isDynamic(t)) {
        const enc = encodeValue(t, values[i]);
        heads.push(word(offset));
        tails.push(enc);
        offset += enc.length;
      } else heads.push(encodeValue(t, values[i]));
    });
    return concat([...heads, ...tails]);
  }

  // abi.encode(types..., values...)
  const abiEncode = (types, values) => encodeTuple(types.map(parseType), values);

  // 関数呼び出しの calldata（signature は 'claimBatch((uint256,string,address,uint256)[],bytes32[][])' の形）
  function selector(signature) {
    return keccak256(utf8(signature)).slice(0, 4);
  }
  function encodeCall(signature, values) {
    const m = signature.match(/^\w+\((.*)\)$/);
    const types = m[1] ? splitTop(m[1]) : [];
    return bytesToHex(concat([selector(signature), abiEncode(types, values)]));
  }
  function splitTop(s) {
    const parts = [];
    let depth = 0;
    let cur = '';
    for (const ch of s) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) {
        parts.push(cur);
        cur = '';
      } else cur += ch;
    }
    parts.push(cur);
    return parts;
  }

  // 戻り値を32バイトずつの BigInt に
  function words(hex) {
    const h = String(hex || '').replace(/^0x/i, '');
    const out = [];
    for (let i = 0; i + 64 <= h.length; i += 64) out.push(BigInt(`0x${h.slice(i, i + 64)}`));
    return out;
  }
  const wordToAddress = (w) => `0x${w.toString(16).padStart(64, '0').slice(24)}`;
  const wordToBytes32 = (w) => `0x${w.toString(16).padStart(64, '0')}`;

  // ================= 請求の葉と Merkle ツリー =================
  const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
  const isAddress = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a || '')) && !/^0x0{40}$/.test(a);
  const isUid = (u) => /^[1-9][0-9]{0,19}$/.test(String(u || ''));

  // setHash = keccak256(abi.encodePacked(uint256[] lockIds)) を 0x なし小文字 hex で
  function setHashOf(lockIds) {
    return bytesToHex(keccak256(concat(lockIds.map((id) => word(id)))), false);
  }

  function leafHash(blockNum, key, to, amount) {
    const inner = keccak256(abiEncode(['uint256', 'string', 'address', 'uint256'], [blockNum, key, to, amount]));
    return keccakHex(inner);
  }

  // 50% 分け（仕様書 2-14）。数えたロックが無ければ全額がプレイヤー側
  function splitFull(full, hasLocks) {
    if (!hasLocks) return { player: full, lock: 0n };
    const player = full / 2n;
    return { player, lock: full - player };
  }

  // summary.json（公式サイトの「マイナーごと」と同じ材料）からブロック N の全葉を作る
  function buildLeaves(summary) {
    const N = BigInt(summary.blockNum);
    const leaves = [];
    const problems = [];
    for (const g of summary.groups || []) {
      const gid = BigInt(g.group_id);
      const locksOf = new Map();
      for (const r of g.depositor_results || []) {
        const uid = String(r.playerUid);
        if (!locksOf.has(uid)) locksOf.set(uid, []);
        locksOf.get(uid).push(BigInt(r.depositId));
      }
      for (const m of g.members || []) {
        const uid = String(m.userId);
        let full;
        try {
          full = BigInt(m.full_btcu_reward || 0);
        } catch {
          problems.push(`ブロック${N} グループ${gid}: 報酬額を読めません（${uid}）`);
          continue;
        }
        if (full <= 0n || !isAddress(m.address)) continue;
        if (!isUid(uid)) {
          problems.push(`ブロック${N} グループ${gid}: uid の形が違います（${uid}）`);
          continue;
        }
        const lockIds = (locksOf.get(uid) || []).slice().sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        const { player, lock } = splitFull(full, lockIds.length > 0);
        if (player > 0n) {
          const key = `${N}_${gid}_player_${uid}`;
          leaves.push({ kind: 'player', blockNum: N, gid, uid, key, to: m.address, amount: player, full });
        }
        if (lock > 0n) {
          const key = `${N}_${gid}_lock_owners_${uid}_${setHashOf(lockIds)}`;
          leaves.push({ kind: 'lock', blockNum: N, gid, uid, key, to: ZERO_ADDRESS, amount: lock, full, lockIds });
        }
      }
    }
    for (const l of leaves) l.hash = leafHash(l.blockNum, l.key, l.to, l.amount);
    // key の昇順（ASCII）
    leaves.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (let i = 1; i < leaves.length; i++) {
      if (leaves[i].key === leaves[i - 1].key) problems.push(`key が重複しています: ${leaves[i].key}`);
    }
    return { leaves, problems };
  }

  const hashPair = (a, b) => {
    const [x, y] = a < b ? [a, b] : [b, a]; // 同じ長さの小文字 hex なので文字列比較＝数値比較
    return keccakHex(concat([hexToBytes(x), hexToBytes(y)]));
  };

  // 全層を作る（layers[0] = 2のべき乗に揃えた葉）
  function buildTree(blockNum, leafHashes) {
    if (!leafHashes.length) return { root: keccakText(`bitcoinu:empty-merkle:${blockNum}`), layers: [] };
    const level = leafHashes.map((h) => h.toLowerCase());
    let size = 1;
    while (size < level.length) size *= 2;
    while (level.length < size) level.push(level[level.length - 1]);
    const layers = [level];
    let cur = level;
    while (cur.length > 1) {
      const next = [];
      for (let i = 0; i < cur.length; i += 2) next.push(hashPair(cur[i], cur[i + 1]));
      layers.push(next);
      cur = next;
    }
    return { root: cur[0], layers };
  }

  function proofOf(tree, index) {
    const proof = [];
    for (let d = 0; d < tree.layers.length - 1; d++) {
      proof.push(tree.layers[d][index ^ 1]);
      index >>= 1;
    }
    return proof;
  }

  // TokenMining._verifyMerkleProof と同じ計算
  function verifyProof(proof, rootHash, leaf) {
    let computed = leaf.toLowerCase();
    for (const sib of proof) computed = hashPair(computed, sib.toLowerCase());
    return computed === rootHash.toLowerCase();
  }

  // ブロック N の全データ：葉・ツリー・root
  function buildBlock(summary) {
    const { leaves, problems } = buildLeaves(summary);
    const tree = buildTree(summary.blockNum, leaves.map((l) => l.hash));
    leaves.forEach((l, i) => (l.index = i));
    return { blockNum: Number(summary.blockNum), leaves, tree, root: tree.root, problems };
  }

  // ================= 表示用 =================
  // wei → "1,234.5678" COINU（切り捨て）
  function formatCoinu(wei, digits = 4) {
    const v = BigInt(wei);
    const int = v / 10n ** 18n;
    const frac = (v % 10n ** 18n).toString().padStart(18, '0').slice(0, digits).replace(/0+$/, '');
    return `${int.toLocaleString('en-US')}${frac ? `.${frac}` : ''}`;
  }

  const api = {
    keccak256,
    keccakHex,
    keccakText,
    utf8,
    hexToBytes,
    bytesToHex,
    concat,
    word,
    abiEncode,
    encodeCall,
    selector,
    words,
    wordToAddress,
    wordToBytes32,
    ZERO_ADDRESS,
    isAddress,
    isUid,
    setHashOf,
    leafHash,
    splitFull,
    buildLeaves,
    buildTree,
    buildBlock,
    proofOf,
    verifyProof,
    formatCoinu,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.CLAIMLIB = api;
})(typeof self !== 'undefined' ? self : this);
