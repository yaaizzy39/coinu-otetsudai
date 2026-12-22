// 「メンバー」タブ：開いているゲームのグループのメンバーを、1人1枚で一覧にする。
// - 今回 … ゲーム中の公開データ（live/block<N>/group<G>.json）から、ロック・発言・投票や密告を出したか・オンラインか
// - 過去 … 「ブロック成績」タブの保存データから、その人と自分の投票・密告のやりとり
// - 戦績 … 各ブロックの summary.json から、その人の参加回数・順位・失格
(() => {
  const R2 = 'https://r2.bitcoinu.org/';
  const SITE = 'https://bitcoinu.org';
  const USER_KEY = 'historyUserId'; // 「ブロック成績」タブと同じユーザーID
  const HIST_KEY = 'historyCache'; // 「ブロック成績」タブの保存データ
  const STATS_KEY = 'memberStatsCache'; // { [ブロック番号]: { [uid]: [順位, グループの人数, 失格なら1] } }（結果が出たブロックだけ）
  const SORT_KEY = 'coinuMembersSort';
  const START_MS = Date.parse('2026-11-21T17:00:00+09:00');
  const BLOCK_MS = 4 * 86400000;
  const GRACE_MS = 2 * 3600000;
  const CHAT_MS = 86400000;
  const MAX_BLOCK_NUM = 363;
  const REFRESH_MS = 60000; // ゲーム中は1分おきに読み直す

  const $ = (id) => document.getElementById(id);
  let busy = false;
  let view = null;
  let lastGame = ''; // 表示中のゲーム（`ブロック|グループ`）

  // ---- データの取得 ----
  async function getJson(path) {
    const res = await fetch(R2 + path, { cache: 'no-cache' });
    if (res.status === 404 || res.status === 403) return null;
    if (!res.ok) throw new Error(`${path} を読めませんでした（HTTP ${res.status}）`);
    return res.json();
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

  const parseList = (v) => {
    if (Array.isArray(v)) return v.map(String);
    try {
      const a = JSON.parse(v || '[]');
      return Array.isArray(a) ? a.map(String) : [];
    } catch {
      return [];
    }
  };
  const parseObj = (v) => {
    if (v && typeof v === 'object') return v;
    try {
      return JSON.parse(v || '{}') || {};
    } catch {
      return {};
    }
  };
  const countUnits = (text) => {
    let n = 0;
    for (const ch of text || '') {
      const c = ch.codePointAt(0);
      n += c <= 0x7e || (c >= 0xff61 && c <= 0xff9f) ? 1 : 2;
    }
    return n;
  };

  function isqrt(n) {
    if (n < 2n) return n;
    let x = n;
    let y = (x + 1n) / 2n;
    while (y < x) {
      x = y;
      y = (x + n / x) / 2n;
    }
    return x;
  }
  const toBig = (v) => {
    try {
      return BigInt(v || 0);
    } catch {
      return 0n;
    }
  };
  const eth = (wei) => Number(wei / 10n ** 14n) / 1e4;

  // 1人分のロック。ロックptは期限がブロック N+2 の応募開始より前のロックを数えない（仕様 2-5。「取り分」タブと同じ）
  function lockInfo(depIds, uid, n) {
    const minUnlock = START_MS + (n + 2) * BLOCK_MS;
    let total = 0n;
    let own = 0n;
    const locks = [];
    for (const d of parseObj(depIds).deposits || []) {
      const a = toBig(d.amount);
      if (a <= 0n) continue;
      const counted = Number(d.unlockTime) * 1000 >= minUnlock;
      const from = String(d.idFrom);
      if (counted) total += a;
      if (counted && from === uid) own += a;
      locks.push({ from, name: d.name || from, wei: a, counted });
    }
    const dp = Number(isqrt(total / 10n ** 14n));
    // ロックptは合計の平方根なので、自分の分と他の人の分を足しても合わない。
    // 自分の分 = 自分のロックだけのときのpt、他の人の分 = 他の人のロックで増えた分（足すと dp になる）
    const ownDp = Number(isqrt(own / 10n ** 14n));
    return { dp, ownDp, othersDp: dp - ownDp, eth: eth(total), ownEth: eth(own), othersEth: eth(total - own), locks, others: locks.filter((l) => l.from !== uid) };
  }

  const entryEnd = (n) => START_MS + (n + 1) * BLOCK_MS;
  const chatStart = (n) => entryEnd(n) + GRACE_MS;
  const isFinal = (summary) => (summary?.groups || []).length > 0 && summary.groups.every((g) => g.status === 'completed');

  // ---- どのゲームか ----
  function gameOfUrl(url) {
    try {
      const u = new URL(url);
      if (u.hostname !== 'bitcoinu.org' || !u.pathname.startsWith('/game')) return null;
      const b = u.searchParams.get('block');
      const g = u.searchParams.get('group');
      return /^\d+$/.test(b || '') && /^\d+$/.test(g || '') ? { block: Number(b), group: Number(g) } : null;
    } catch {
      return null;
    }
  }

  // 今見ているタブがゲームならそれ。なければ開いているゲームのタブのうち、最後に見たもの
  async function findGameTab() {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
    const hit = gameOfUrl(active?.url);
    if (hit) return hit;
    const tabs = await chrome.tabs.query({ url: 'https://bitcoinu.org/game*' }).catch(() => []);
    tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
    for (const t of tabs) {
      const g = gameOfUrl(t.url);
      if (g) return g;
    }
    return null;
  }

  // ゲームのタブがないときは、グループ分けが出ているいちばん新しいブロックの名簿から自分のグループを探す
  async function findGameInRoster(uid) {
    const now = Date.now();
    const last = Math.min(MAX_BLOCK_NUM, Math.floor((now - START_MS) / BLOCK_MS));
    for (let n = last; n >= Math.max(0, last - 2); n--) {
      const roster = await getJson(`games/block${n}/roster/index.json`).catch(() => null);
      if (roster?.[uid] != null) return { block: n, group: Number(roster[uid]), fromRoster: true };
    }
    return null;
  }

  // ---- ユーザーID ----
  async function myUserId() {
    let uid = String((await chrome.storage.local.get(USER_KEY))[USER_KEY] || '');
    if (uid) return uid;
    setStatus('COINUのサイトから、ログイン中のユーザーIDを読んでいます…');
    uid = await SITEUSER.read().catch(() => '');
    if (uid) {
      await chrome.storage.local.set({ [USER_KEY]: uid });
      if ($('hUserId') && !$('hUserId').value) $('hUserId').value = uid;
    }
    return uid;
  }

  // ---- 過去のやりとり（「ブロック成績」タブの保存データ）----
  // 保存データがないか、このブロックのグループ分けより前に読んだものなら、「ブロック成績」タブの読み込みを走らせて新しくする
  async function historyCache(uid, n) {
    let cache = (await chrome.storage.local.get(HIST_KEY))[HIST_KEY];
    const stale = !cache || cache.userId !== uid || (cache.savedAt || 0) < Math.min(Date.now(), entryEnd(n) + 20 * 60000);
    if (stale && globalThis.HISTORY?.load) {
      setStatus('過去のブロックの結果を読んでいます…（「ブロック成績」タブと同じ読み込み）');
      if ($('hUserId') && !$('hUserId').value) $('hUserId').value = uid;
      await globalThis.HISTORY.load().catch(() => {});
      cache = (await chrome.storage.local.get(HIST_KEY))[HIST_KEY];
    }
    return cache?.userId === uid ? cache : null;
  }

  // uid → { together, votedMe, myVote, reportedMe, myReport }（それぞれブロック番号の配列）。ブロック n より前だけ
  function pastLinks(cache, uid, n) {
    const out = new Map();
    for (const rec of Object.values(cache?.blocks || {})) {
      if (rec.block >= n || !rec.members) continue;
      const me = rec.members.find((m) => m.uid === uid);
      if (!me) continue;
      for (const m of rec.members) {
        if (m.uid === uid) continue;
        if (!out.has(m.uid)) out.set(m.uid, { together: [], votedMe: [], myVote: [], reportedMe: [], myReport: [] });
        const p = out.get(m.uid);
        p.together.push(rec.block);
        if (m.voteTo === uid) p.votedMe.push(rec.block);
        if (me.voteTo === m.uid) p.myVote.push(rec.block);
        if ((m.reportTo || []).includes(uid)) p.reportedMe.push(rec.block);
        if ((me.reportTo || []).includes(m.uid)) p.myReport.push(rec.block);
      }
    }
    for (const p of out.values()) for (const k of Object.keys(p)) p[k].sort((a, b) => a - b);
    return out;
  }

  // ---- 戦績（各ブロックの summary.json。結果が出たブロックは保存して読み直さない）----
  async function blockStats(n) {
    const saved = (await chrome.storage.local.get(STATS_KEY))[STATS_KEY] || {};
    const missing = [];
    for (let b = 0; b < n; b++) if (!saved[b]) missing.push(b);
    if (missing.length) {
      setStatus(`メンバーの戦績を読んでいます…（${missing.length}ブロック）`);
      await mapLimit(missing, 4, async (b) => {
        const s = await getJson(`games/block${b}/summary.json`).catch(() => null);
        if (!isFinal(s)) return;
        const rows = {};
        for (const g of s.groups) {
          const ms = g.members || [];
          for (const m of ms) {
            const pt = Number(m.total_points) || 0;
            rows[String(m.userId)] = [1 + ms.filter((o) => (Number(o.total_points) || 0) > pt).length, ms.length, Number(m.is_disqualified) ? 1 : 0];
          }
        }
        saved[b] = rows;
      });
      await chrome.storage.local.set({ [STATS_KEY]: saved });
    }
    return saved;
  }

  function recordOf(stats, uid, n) {
    const list = [];
    for (let b = 0; b < n; b++) {
      const r = stats[b]?.[uid];
      if (r) list.push({ block: b, rank: r[0], size: r[1], dq: !!r[2] });
    }
    return list;
  }

  // ---- 読み込み ----
  async function load({ quiet = false } = {}) {
    if (busy) return;
    busy = true;
    renderButtons();
    try {
      const uid = await myUserId();
      if (!uid) return setStatus('ユーザーIDが分かりません。このブラウザで bitcoinu.org にログインするか、「ブロック成績」タブにIDを入れてください。', 'ng');
      const game = (await findGameTab()) || (await findGameInRoster(uid));
      if (!game) {
        view = null;
        return setStatus('ゲームのタブが開いていません。ゲーム画面を開いてから「読み直す」を押してください。', 'ng');
      }
      const { block: n, group: g } = game;
      if (!quiet) setStatus(`ブロック${n}・グループ${g}を読んでいます…`);

      const [live, summary] = await Promise.all([getJson(`live/block${n}/group${g}.json`), getJson(`games/block${n}/summary.json`).catch(() => null)]);
      const sGroup = summary?.groups?.find((x) => Number(x.group_id) === g);
      const detail = sGroup?.status === 'completed' && sGroup.detailKey ? await getJson(sGroup.detailKey).catch(() => null) : null;
      if (!live && !detail) {
        view = null;
        return setStatus(`ブロック${n}・グループ${g}のデータはまだ公開されていません（グループ分けの発表は ${fmtDateTime(entryEnd(n) + 20 * 60000)} ごろ）。`, 'ng');
      }

      // 過去のやりとりと戦績は、ゲームが変わったときと手で読み直したときだけ読む（1分おきの読み直しでは読まない）
      const key = `${n}|${g}`;
      let past = view?.key === key ? view.past : null;
      let stats = view?.key === key ? view.stats : null;
      if (!quiet || !past) {
        past = pastLinks(await historyCache(uid, n), uid, n);
        stats = await blockStats(n);
      }

      view = build({ uid, n, g, live, detail, past, stats, fromRoster: !!game.fromRoster });
      view.key = key;
      lastGame = key;
      setStatus(
        `${game.fromRoster ? 'ゲームのタブが開いていないので、名簿から自分のグループを出しています。' : ''}${fmtClock(Date.now())} に読みました。${
          view.live ? 'ゲーム中は1分おきに読み直します。' : ''}`,
        'ok'
      );
    } catch (e) {
      setStatus(`読み込めませんでした: ${e.message}`, 'ng');
    } finally {
      busy = false;
      render();
    }
  }

  // 表示に使う形にまとめる
  function build({ uid, n, g, live, detail, past, stats, fromRoster }) {
    const src = live || detail;
    const rawMembers = src.members || [];
    const messages = (src.messages || []).slice().sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));
    // 結果が出たら、タイムラインに残った発言（ゲーム画面の数え方）で数える
    const chats = detail?.canonicalTimeline ? detail.canonicalTimeline.filter((t) => t.kind === 'chat') : messages;
    const kept = detail?.canonicalTimeline ? new Set(chats.map((t) => `${t.uid}|${t.timestamp}`)) : null;
    const results = new Map((detail?.gameResults || []).filter((r) => r.role === 'player').map((r) => [String(r.userId), r]));
    const votes = live?.actions?.votes || {};
    const reports = live?.actions?.reports || {};
    const online = new Set([...(live?.activeUids || []), ...(live?.connectedUids || [])].map(String));
    const away = new Set((live?.awayUids || []).map(String));
    const uids = new Set(rawMembers.map((m) => String(m.uid)));
    const nameOf = new Map(rawMembers.map((m) => [String(m.uid), m.name || String(m.uid)]));

    const members = rawMembers.map((raw) => {
      const id = String(raw.uid);
      const lock = lockInfo(raw.depIds, id, n);
      const mine = messages.filter((m) => String(m.uid) === id && (!kept || kept.has(`${m.uid}|${m.timestamp}`)));
      let rallies = 0;
      chats.forEach((t, i) => {
        if (String(t.uid) === id && chats[i + 1] && String(chats[i + 1].uid) !== id) rallies++;
      });
      const r = results.get(id);
      return {
        uid: id,
        name: nameOf.get(id),
        img: raw.img || '', // X のプロフィール画像
        self: id === uid,
        ...lock,
        // ロックの関係（この人 → 自分、自分 → この人、同じグループの人 → この人）
        toMe: null,
        fromMe: lock.others.filter((l) => l.from === uid),
        fromGroup: lock.others.filter((l) => l.from !== uid && uids.has(l.from)),
        msgs: live?.messageCounts ? Number(live.messageCounts[id]) || 0 : mine.length,
        chars: live?.charCounts ? Number(live.charCounts[id]) || 0 : mine.reduce((a, m) => a + (Number(m.charCount) || countUnits(m.text)), 0),
        rallies,
        lastAt: mine.length ? mine[mine.length - 1].timestamp : 0,
        voted: votes[id]?.timestamp || (votes[id] ? -1 : 0),
        reported: reports[id]?.timestamp || (reports[id] ? -1 : 0),
        presence: online.has(id) ? 'online' : away.has(id) ? 'away' : '',
        result: r
          ? {
              voteTo: r.vote_target_uid ? String(r.vote_target_uid) : '',
              reportTo: parseList(r.report_target_uids),
              points: Number(r.total_points) || 0,
              dq: !!Number(r.is_disqualified),
              reason: r.disqualify_reason || '',
            }
          : null,
        past: past.get(id) || null,
        record: recordOf(stats, id, n),
      };
    });
    const me = members.find((m) => m.self);
    // この人 → 自分のロック（自分のロックの中から、この人が出したもの）
    for (const m of members) if (!m.self && me) m.toMe = me.others.filter((l) => l.from === m.uid);
    if (detail) {
      for (const m of members) if (m.result) m.result.rank = 1 + members.filter((o) => (o.result?.points || 0) > m.result.points).length;
    }
    return {
      block: n,
      group: g,
      uid,
      me,
      members,
      nameOf,
      live: !!live && live.phase !== 'completed',
      phase: live?.phase || (detail ? 'completed' : ''),
      final: !!detail,
      fromRoster,
      url: `${SITE}/game?block=${n}&group=${g}`,
    };
  }

  // ---- 表示 ----
  const pad = (v) => String(v).padStart(2, '0');
  const fmtClock = (t) => {
    const d = new Date(t);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const fmtDateTime = (t) => {
    const d = new Date(t);
    return `${d.getMonth() + 1}/${d.getDate()} ${fmtClock(t)}`;
  };
  const fmtNum = (v, digits = 0) => Number(v || 0).toLocaleString('ja-JP', { maximumFractionDigits: digits });
  const fmtSpan = (ms) => {
    const min = Math.max(0, Math.round(ms / 60000));
    if (min < 60) return `${min}分`;
    const h = Math.floor(min / 60);
    if (h < 24) return `${h}時間${min % 60 ? `${min % 60}分` : ''}`;
    return `${Math.floor(h / 24)}日${h % 24 ? `${h % 24}時間` : ''}`;
  };
  const ago = (t) => (Date.now() - t < 60000 ? 'たった今' : `${fmtSpan(Date.now() - t)}前`);
  const blocksText = (list) => `ブロック ${list.join(', ')}`;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  // X のプロフィール画像（URLが無いか、読めなければ出さない）
  function avatar(src) {
    if (!src) return '';
    const img = el('img', 'avatar');
    img.src = src;
    img.alt = '';
    img.referrerPolicy = 'no-referrer';
    img.addEventListener('error', () => img.remove());
    return img;
  }

  function setStatus(text, cls = '') {
    $('mStatus').textContent = text;
    $('mStatus').className = `small ${cls}`;
  }

  function renderButtons() {
    $('mLoadBtn').disabled = busy;
  }

  const PHASES = {
    waiting: '開始前',
    chatting: 'チャット中',
    submitting: '投票・密告の受付中',
    completed: '終了',
  };

  // いまの段階と、次の区切りまでの時間
  function phaseText(v) {
    const label = PHASES[v.phase] || v.phase || '';
    const start = chatStart(v.block);
    const marks = [
      [start, 'チャット開始'],
      [start + CHAT_MS, 'チャット終了'],
      [start + 2 * CHAT_MS, '投票・密告の締切'],
    ];
    const next = marks.find(([t]) => t > Date.now());
    return next ? `${label}・${next[1]}まで あと${fmtSpan(next[0] - Date.now())}（${fmtDateTime(next[0])}）` : label;
  }

  const SORTS = [
    ['lock', 'ロック順'],
    ['talk', '発言順'],
    ['past', 'やりとり順'],
  ];
  const sortKey = () => (SORTS.some(([k]) => k === localStorage.getItem(SORT_KEY)) ? localStorage.getItem(SORT_KEY) : 'lock');
  const pastScore = (m) => (m.past ? m.past.votedMe.length * 3 + m.past.myVote.length + m.past.reportedMe.length * 3 + m.past.myReport.length : 0);

  function sorted(v) {
    const key = sortKey();
    const others = v.members.filter((m) => !m.self);
    const by = {
      lock: (a, b) => b.dp - a.dp,
      talk: (a, b) => b.msgs - a.msgs || b.chars - a.chars,
      past: (a, b) => pastScore(b) - pastScore(a) || (b.past?.together.length || 0) - (a.past?.together.length || 0),
    }[key];
    others.sort((a, b) => by(a, b) || b.dp - a.dp || a.name.localeCompare(b.name, 'ja'));
    // 自分はいつも先頭（比べやすいように）
    return v.me ? [v.me, ...others] : others;
  }

  function render() {
    renderButtons();
    const box = $('mResult');
    box.replaceChildren();
    if (!view) return;
    const v = view;

    const card = el('section', 'card');
    const head = el('div', 'htable-head');
    head.append(el('h2', '', `ブロック${v.block}・グループ${v.group}（${v.members.length}人）`));
    const link = el('a', 'small', 'ゲーム ↗');
    link.href = v.url;
    link.target = '_blank';
    link.rel = 'noopener';
    head.append(link);
    card.append(head, el('p', 'mphase', phaseText(v)));
    if (!v.me) card.append(el('p', 'small ng', 'あなたはこのグループのメンバーではありません。「あなたに」の項目は、あなたのユーザーIDとの関係です。'));

    // 並べ替え
    const seg = el('div', 'seg');
    for (const [k, label] of SORTS) {
      const b = el('button', sortKey() === k ? 'active' : '', label);
      b.addEventListener('click', () => {
        localStorage.setItem(SORT_KEY, k);
        render();
      });
      seg.append(b);
    }
    card.append(seg);

    const list = el('div', 'mlist');
    for (const m of sorted(v)) list.append(memberCard(v, m));
    card.append(list, notes(v));
    box.append(card);
  }

  const tag = (text, cls = '', title = '') => {
    const t = el('span', `stag ${cls}`.trim(), text);
    if (title) t.title = title;
    return t;
  };
  const sumEth = (locks) => eth(locks.reduce((a, l) => a + l.wei, 0n));

  function memberCard(v, m) {
    const card = el('div', `mcard${m.self ? ' self' : ''}${m.result?.dq ? ' dq' : ''}`);

    // 1行目：アイコン・名前・目印・ロックpt
    const top = el('div', 'mtop');
    top.append(avatar(m.img));
    const name = el('a', 'mname', m.name);
    name.href = `${SITE}/user?id=${m.uid}`;
    name.target = '_blank';
    name.rel = 'noopener';
    name.title = `ユーザーID ${m.uid}（プロフィールを開く）`;
    top.append(name);
    if (m.self) top.append(tag('自分', 'plain'));
    if (!v.live) {
      // 終わったゲームでは、オンラインかどうかは出さない
    } else if (m.presence === 'online') top.append(tag('オンライン', 'on', 'いまゲーム画面に接続しています（サイトの公開データから）'));
    else if (m.presence === 'away') top.append(tag('離席', 'plain', 'ゲーム画面から離れています（サイトの公開データから）'));
    const pt = el('span', 'mpt', `ロック ${m.dp}pt`);
    if (m.dp) pt.append(el('span', 'mpt-split', `自分 ${m.ownDp}＋他者 ${m.othersDp}`));
    pt.title = [
      `${fmtNum(m.eth, 4)} ETH。この人から投票をもらうと、あなたにこの点が入ります`,
      `自分のロック ${fmtNum(m.ownEth, 4)} ETH → ${m.ownDp}pt（自分のロックだけのときの点）`,
      `他者からのロック ${fmtNum(m.othersEth, 4)} ETH → ＋${m.othersDp}pt（他者のロックで増えた点）`,
    ].join('\n');
    top.append(pt);
    card.append(top);

    // 目印：ロックの関係・投票や密告を出したか・この回の結果
    const tags = el('div', 'mtags');
    if (m.toMe?.length) tags.append(tag(`あなたにロック ${fmtNum(sumEth(m.toMe), 4)} ETH`, '', countedNote(m.toMe)));
    if (m.fromMe.length) tags.append(tag(`あなたがロック ${fmtNum(sumEth(m.fromMe), 4)} ETH`, 'info', countedNote(m.fromMe)));
    // 自分のカードでは出さない（相手のカードに「あなたにロック」と出る）
    if (!m.self) for (const l of m.fromGroup) tags.append(tag(`${l.name}からロック`, 'warn', `同じグループの${l.name}が ${fmtNum(eth(l.wei), 4)} ETH ロックしています（組んでいるかもしれません）`));
    if (!m.self && m.locks.length && m.others.length === m.locks.length) tags.append(tag('自分のロックなし', 'plain', 'この人のロックは全部、他の人が出したものです'));
    if (v.live && m.voted) tags.append(tag('投票済', 'plain', m.voted > 0 ? `${fmtDateTime(m.voted)} に投票（相手は暗号化されていて分かりません）` : ''));
    if (v.live && m.reported) tags.append(tag('密告済', 'dq', m.reported > 0 ? `${fmtDateTime(m.reported)} に密告（相手は暗号化されていて分かりません）` : ''));
    if (m.result) {
      if (!m.self && m.result.voteTo === v.uid) tags.append(tag('今回あなたに投票'));
      if (!m.self && m.result.reportTo.includes(v.uid)) tags.append(tag('今回あなたを密告', 'dq'));
      if (m.result.dq) tags.append(tag(`失格${m.result.reason ? `（${m.result.reason}）` : ''}`, 'dq'));
    }
    if (tags.childNodes.length) card.append(tags);

    // 今回
    const now = [`発言 ${m.msgs}`, `文字 ${fmtNum(m.chars)}`, `会話 ${m.rallies}`];
    if (m.lastAt) {
      const today = new Date(m.lastAt).toDateString() === new Date().toDateString();
      now.push(`最後 ${today ? fmtClock(m.lastAt) : fmtDateTime(m.lastAt)}（${ago(m.lastAt)}）`);
    } else now.push('まだ発言なし');
    card.append(line('今回', now.join('・')));
    if (m.result) {
      const parts = [`${m.result.rank}位・${fmtNum(m.result.points)}pt`];
      if (m.result.voteTo) parts.push(`投票 → ${v.nameOf.get(m.result.voteTo) || m.result.voteTo}`);
      if (m.result.reportTo.length) parts.push(`密告 → ${m.result.reportTo.map((u) => v.nameOf.get(u) || u).join('・')}`);
      card.append(line('結果', parts.join('・')));
    }

    // ロックしてくれた人（自分以外。同じグループの人は上の目印にも出す）
    if (m.others.length) {
      const who = m.others.map((l) => `${l.from === v.uid ? 'あなた' : l.name} ${fmtNum(eth(l.wei), 4)}${l.counted ? '' : '（数えない）'}`).join('、');
      card.append(line('ロック元', who, 'muted'));
    }

    // 過去のやりとり（自分以外）
    if (!m.self) {
      const p = m.past;
      if (!p) card.append(line('過去', '同じ組になったことはありません', 'muted'));
      else {
        const span = el('span');
        const part = (label, list, cls = '') => {
          const s = el('span', list.length ? cls : 'muted', `${label} ${list.length}`);
          if (list.length) s.title = blocksText(list);
          return s;
        };
        span.append(
          part('同じ組', p.together),
          '・',
          part('あなたに投票', p.votedMe, 'good'),
          '・',
          part('あなたを密告', p.reportedMe, 'bad'),
          ' ／ ',
          part('あなたが投票', p.myVote),
          '・',
          part('あなたが密告', p.myReport)
        );
        card.append(line('過去', span));
      }
    }

    // 戦績（参加したブロック全部。自分のいないグループも含む）
    const rec = m.record;
    if (rec.length) {
      // 平均順位と1位の回数は、失格しなかった回だけで数える
      const ok = rec.filter((r) => !r.dq);
      const avg = ok.length ? ok.reduce((a, r) => a + r.rank, 0) / ok.length : 0;
      const first = ok.filter((r) => r.rank === 1).length;
      const dq = rec.filter((r) => r.dq);
      const span = el('span');
      const join = el('span', '', `参加 ${rec.length}回${ok.length ? `・平均 ${fmtNum(avg, 1)}位・1位 ${first}回` : ''}`);
      join.title = rec.map((r) => `ブロック${r.block}: ${r.dq ? '失格' : `${r.rank}位`}/${r.size}人`).join('\n');
      span.append(join);
      if (dq.length) {
        const d = el('span', 'bad', `・失格 ${dq.length}回`);
        d.title = blocksText(dq.map((r) => r.block));
        span.append(d);
      }
      card.append(line('戦績', span));
    } else {
      card.append(line('戦績', '今回がはじめての参加', 'muted'));
    }
    return card;
  }

  // 数えないロック（期限が早すぎる）があれば知らせる
  function countedNote(locks) {
    const off = locks.filter((l) => !l.counted);
    return off.length ? `うち ${fmtNum(sumEth(off), 4)} ETH は期限が早いので、このブロックのロックptには数えません` : '';
  }

  function line(label, body, cls = '') {
    const row = el('div', `mline ${cls}`.trim());
    row.append(el('span', 'mlabel', label));
    const b = el('span', 'mbody');
    b.append(body);
    row.append(b);
    return row;
  }

  function notes(v) {
    const d = el('details', 'snotes');
    d.append(el('summary', '', 'それぞれの意味'));
    const ul = el('ul', 'steps muted');
    const li = (t) => ul.append(el('li', '', t));
    li('ロック … ロックpt（√(ロックの合計 ÷ 0.0001 ETH) の切り捨て）。その人から投票をもらうと、この点があなたに入ります。期限が早くてこのブロックで数えないロックは除いています。「自分＋他者」は、自分のロックだけのときの点と、他者からのロックで増えた点です（平方根なので、それぞれのロックだけで出した点を足しても合計になりません）。');
    li('あなたにロック／あなたがロック … その人とあなたの間のロック。「〇〇からロック」は、同じグループの別の人がその人にロックしていることです（投票し合う約束があるかもしれません）。');
    li('投票済・密告済 … 投票・密告を出した人です。相手は暗号化されていて、結果が出るまで分かりません。');
    li(`今回 … ${v.final ? 'タイムラインに残った' : 'これまでの'}発言の件数・文字数（半角1・全角2）・会話回数（自分の発言のすぐ後に、他の人の発言が続いた回数）。`);
    li('過去 … 「ブロック成績」タブの保存データから、その人とあなたが同じ組になったときの投票・密告の回数です。数字にマウスを乗せるとブロック番号が出ます。');
    li('戦績 … その人が参加したブロック全部（あなたのいないグループも含む）の順位と失格の回数です。平均順位と1位の回数は、失格しなかった回で数えます。マウスを乗せるとブロックごとの順位が出ます。');
    d.append(ul);
    return d;
  }

  // ---- 読み直し ----
  const tabVisible = () => !$('tab-members').hidden && !document.hidden;

  // 見ているタブが別のゲームに変わったら読み直す
  async function onTabChange() {
    if (!tabVisible() || busy) return;
    const g = await findGameTab();
    if (g && `${g.block}|${g.group}` !== lastGame) load();
  }

  function init() {
    $('mLoadBtn').addEventListener('click', () => load());
    // タブを開いたときに読む（ほかのタブを見ているときは読まない）
    const openTab = () => !busy && (view ? onTabChange() : load());
    document.querySelector('.tabs button[data-tab="members"]').addEventListener('click', openTab);
    if (!$('tab-members').hidden) openTab();
    chrome.tabs.onActivated.addListener(onTabChange);
    chrome.tabs.onUpdated.addListener((_id, info) => info.url && onTabChange());
    // ゲーム中は1分おきに読み直す（このタブを見ているときだけ）
    setInterval(() => {
      if (view?.live && tabVisible()) load({ quiet: true });
      else if (view && tabVisible()) render(); // 「〇分前」を新しくする
    }, REFRESH_MS);
  }

  init();
})();
