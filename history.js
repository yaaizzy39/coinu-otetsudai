// 「ブロック成績」タブ：参加したブロックの結果を、公開されている結果データ（r2.bitcoinu.org の JSON）から集める。
// ゲームのページは開かずに、ページが裏で読んでいるのと同じファイルを直接読む。
(() => {
  const R2 = 'https://r2.bitcoinu.org/';
  const SITE = 'https://bitcoinu.org';
  const CACHE_KEY = 'historyCache'; // { userId, blocks: { [n]: 記録 } }（結果が確定したブロックだけ保存）
  const USER_KEY = 'historyUserId';
  // ブロック0の応募開始が 2026-11-21 17:00（日本時間）で、4日ごと（「まとめ請求」と同じ定数）
  const START_MS = Date.parse('2026-11-21T17:00:00+09:00');
  const BLOCK_MS = 4 * 86400000;
  const MAX_BLOCK_NUM = 363;

  const $ = (id) => document.getElementById(id);
  let busy = false;
  let records = []; // 表示中の記録（ブロック番号の順）
  const openBlocks = new Set(); // 詳しい内容を開いているブロック

  // ---- データの取得 ----
  async function getJson(path) {
    const res = await fetch(R2 + path, { cache: 'no-cache' });
    if (res.status === 404 || res.status === 403) return null;
    if (!res.ok) throw new Error(`${path} を読めませんでした（HTTP ${res.status}）`);
    return res.json();
  }

  // list の各要素に fn を、同時に limit 個まで実行する（結果は list の順）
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
    if (!v) return [];
    try {
      const a = JSON.parse(v);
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
  // 半角1・全角2で数える（ゲーム画面の文字数と同じ数え方）
  const countUnits = (text) => {
    let n = 0;
    for (const ch of text || '') {
      const c = ch.codePointAt(0);
      n += c <= 0x7e || (c >= 0xff61 && c <= 0xff9f) ? 1 : 2;
    }
    return n;
  };
  // wei（10^18）を小数に
  const fromWei = (wei, digits) => {
    try {
      const scale = 10n ** BigInt(18 - digits);
      return Number(BigInt(wei || 0) / scale) / 10 ** digits;
    } catch {
      return 0;
    }
  };

  // グループの詳細から、メンバー全員の結果と、投票・密告の関係を取り出す
  function extractGroup(summary, sGroup, detail, claims) {
    const block = summary.blockNum;
    const nameOf = new Map((detail.members || []).map((m) => [String(m.uid), m.name || String(m.uid)]));
    const players = (detail.gameResults || []).filter((r) => r.role === 'player');
    const rewardOf = new Map((sGroup.members || []).map((m) => [String(m.userId), m.full_btcu_reward]));
    const claimOf = new Map((claims?.claims || []).filter((c) => c.role === 'player').map((c) => [String(c.id), c.claimed]));

    // 有効な発言（既読が付いてタイムラインに残ったもの）
    const chats = (detail.canonicalTimeline || []).filter((t) => t.kind === 'chat');
    const inTimeline = new Set(chats.map((t) => `${t.uid}|${t.timestamp}`));

    const members = players.map((r) => {
      const uid = String(r.userId);
      const info = (detail.members || []).find((m) => String(m.uid) === uid) || {};
      const dep = parseObj(info.depIds);
      // 文字数：タイムラインに残った自分の発言の文字数の合計（ゲーム画面の「文字数」と同じ）
      const chars = (detail.messages || [])
        .filter((m) => String(m.uid) === uid && inTimeline.has(`${m.uid}|${m.timestamp}`))
        .reduce((a, m) => a + (Number(m.charCount) || countUnits(m.text)), 0);
      // 会話回数：自分の発言のすぐ後に、他の人の発言が続いた回数（ゲーム画面の「会話回数」と同じ）
      let rallies = 0;
      chats.forEach((t, i) => {
        if (String(t.uid) === uid && chats[i + 1] && String(chats[i + 1].uid) !== uid) rallies++;
      });
      const claimed = claimOf.get(uid);
      return {
        uid,
        name: nameOf.get(uid) || uid,
        img: info.img || '', // X のプロフィール画像
        chars,
        rallies,
        voteTo: r.vote_target_uid ? String(r.vote_target_uid) : '',
        reportTo: parseList(r.report_target_uids),
        lockEth: fromWei(dep.deposit, 4),
        lockers: (dep.deposits || []).filter((d) => String(d.idFrom) !== uid).map((d) => d.name || String(d.idFrom)),
        lockPoints: Number(r.deposit_points) || 0,
        votePoints: Number(r.bonus_points) || 0,
        reportPoints: Number(r.report_gain_points) || 0,
        totalPoints: Number(r.total_points) || 0,
        reward: fromWei(rewardOf.get(uid), 2),
        claimed: claimed ? 'yes' : claimed === 0 ? 'no' : '',
        disqualified: !!Number(r.is_disqualified),
        disqualifyReason: r.disqualify_reason || '',
      };
    });

    // 順位（採掘ポイントの高い順。同点は同じ順位）
    for (const m of members) m.rank = 1 + members.filter((o) => o.totalPoints > m.totalPoints).length;
    // された側
    for (const m of members) {
      m.votedBy = members.filter((o) => o.voteTo === m.uid).map((o) => o.uid);
      m.reportedBy = members.filter((o) => o.reportTo.includes(m.uid)).map((o) => o.uid);
    }
    return { block, members, names: Object.fromEntries(nameOf) };
  }

  // 自分の受け取り（プレイヤー分と、自分が作ったロックの取り分）を、結果が出たグループ全部から集める。
  // 報酬の半分がプレイヤー分、残りはロックした人たちに額の割合で（仕様 2-14。数えたロックが無ければ全額がプレイヤー分）。
  // ロックの取り分は契約の _resolveLockRewardSplit と同じ「ロック分 × 自分のロック額 ÷ 数えたロックの合計」の切り捨て
  function incomeOf(summary, sel, userId) {
    const deps = new Map(); // `${ロック先}|${ロックID}` → ロック（額・ロック元）
    const nameOf = new Map();
    for (const p of sel?.players || []) {
      const uid = String(p.data?.uid);
      nameOf.set(uid, p.data?.name || uid);
      for (const d of parseObj(p.data?.depIds).deposits || []) deps.set(`${uid}|${d.id}`, d);
    }
    const items = [];
    for (const g of summary.groups || []) {
      if (g.status !== 'completed') continue;
      const lockIdsOf = new Map(); // 数えたロック（depositor_results）
      for (const r of g.depositor_results || []) {
        const uid = String(r.playerUid);
        if (!lockIdsOf.has(uid)) lockIdsOf.set(uid, []);
        lockIdsOf.get(uid).push(String(r.depositId));
      }
      for (const m of g.members || []) {
        const uid = String(m.userId);
        let full;
        try {
          full = BigInt(m.full_btcu_reward || 0);
        } catch {
          continue;
        }
        if (full <= 0n) continue;
        const ids = lockIdsOf.get(uid) || [];
        const player = ids.length ? full / 2n : full;
        const base = { group: g.group_id, uid, name: nameOf.get(uid) || uid, claimKey: g.claimOverlayKey || '' };
        if (uid === userId) items.push({ ...base, kind: 'player', id: uid, full: fromWei(full, 2), amount: fromWei(player, 2) });
        const locks = ids.map((id) => ({ id, d: deps.get(`${uid}|${id}`) }));
        if (!locks.some((l) => String(l.d?.idFrom) === userId)) continue;
        let denom = 0n;
        for (const l of locks) denom += BigInt(l.d?.amount || 0);
        if (denom <= 0n) continue;
        for (const l of locks) {
          if (String(l.d?.idFrom) !== userId) continue;
          items.push({ ...base, kind: 'lock', id: l.id, amount: fromWei(((full - player) * BigInt(l.d.amount)) / denom, 2) });
        }
      }
    }
    return items;
  }

  // 受け取り状況のファイルを、同じものは1回だけ読む
  const claimReader = () => {
    const seen = new Map();
    return (key) => {
      if (!key) return Promise.resolve(null);
      if (!seen.has(key)) seen.set(key, getJson(key).catch(() => null));
      return seen.get(key);
    };
  };
  // role は 'player'（プレイヤー分。id はユーザーID）か 'depositor'（ロックの取り分。id はロックID）
  const claimStateIn = (claims, role, id) => {
    const v = (claims?.claims || []).find((c) => c.role === role && String(c.id) === id)?.claimed;
    return v ? 'yes' : v === 0 ? 'no' : '';
  };
  const withClaims = (items, readClaims) =>
    Promise.all(
      items.map(async (i) => ({
        ...i,
        claimed: claimStateIn(await readClaims(i.claimKey), i.kind === 'player' ? 'player' : 'depositor', i.id) || i.claimed || '',
      }))
    );

  // 1つのブロックを読む。参加していなければ joined: false（ロックの取り分があれば income に入る）
  async function loadBlock(n, userId, summary) {
    const t = summary.timeline || {};
    const readClaims = claimReader();
    // ロックの額とロック元は抽選の記録から（結果が出たグループがあるときだけ読む）
    const sel = (summary.groups || []).some((g) => g.status === 'completed') ? await getJson(`entries/block${n}/game_selection.json`) : null;
    const income = await withClaims(incomeOf(summary, sel, userId), readClaims);
    const base = { block: n, start: t.chattingStart || 0, end: t.closeAt || 0, groupCount: (summary.groups || []).length, income };
    const g = (summary.groups || []).find((x) => (x.members || []).some((m) => String(m.userId) === userId));
    if (!g) return { ...base, joined: false, final: isFinal(summary) };
    const rec = {
      ...base,
      joined: true,
      group: g.group_id,
      status: g.status,
      url: `${SITE}/game?block=${n}&group=${g.group_id}`,
      claimKey: g.claimOverlayKey || '',
    };
    if (g.status !== 'completed' || !g.detailKey) return { ...rec, final: false };
    const [detail, claims] = await Promise.all([getJson(g.detailKey), readClaims(g.claimOverlayKey)]);
    if (!detail) return { ...rec, final: false };
    if (detail.gameSkipped) return { ...rec, skipped: true, final: true };
    const { members, names } = extractGroup(summary, g, detail, claims);
    return { ...rec, lang: detail.meta?.lang || '', members, names, final: true };
  }

  // 全グループの結果が出ていれば、もう変わらない（報酬の受け取り状況は別に読み直す）
  const isFinal = (summary) => (summary.groups || []).length > 0 && summary.groups.every((g) => g.status === 'completed');

  // 受け取っていない人（報酬があるのに未受け取り）や、自分の未受け取りがあれば、受け取り状況を読み直す価値がある
  const claimsPending = (rec) =>
    !!rec.members?.some((m) => m.claimed !== 'yes' && m.reward > 0) || rec.income.some((i) => i.claimed !== 'yes' && i.amount > 0);

  async function refreshClaims(rec) {
    const readClaims = claimReader();
    const claims = rec.claimKey && rec.members ? await readClaims(rec.claimKey) : null;
    return {
      ...rec,
      members: claims ? rec.members.map((m) => ({ ...m, claimed: claimStateIn(claims, 'player', m.uid) || m.claimed })) : rec.members,
      income: await withClaims(rec.income, readClaims),
    };
  }

  // 1つのブロックの記録を返す。保存済みで確定したブロックは summary.json を読み直さず、
  // 未受け取りがあるときだけ受け取り状況（小さなファイル）を読み直す。結果データがまだなければ null。
  // 自分の受け取り（income）やメンバーのアイコン（img）が無い記録は前の版で保存したものなので、読み直す
  async function loadOne(n, userId, cached) {
    const old = !cached?.income || (cached.members?.length && !('img' in cached.members[0]));
    if (!old) return claimsPending(cached) ? refreshClaims(cached) : cached;
    const summary = await getJson(`games/block${n}/summary.json`);
    return summary && loadBlock(n, userId, summary);
  }

  async function loadAll({ fresh = false } = {}) {
    if (busy) return;
    // 空欄なら、ログイン中のIDを入れてから読む
    if (!$('hUserId').value.trim() && !(await fetchUserId())) return;
    const userId = normalizeUserId($('hUserId').value);
    if (!userId) return setStatus('ユーザーIDは数字で入れてください（空欄のまま「読み込む」を押すと、ログイン中のIDを自動で入れます）。', 'ng');
    $('hUserId').value = userId;
    await chrome.storage.local.set({ [USER_KEY]: userId });

    busy = true;
    renderButtons();
    try {
      const stored = (await chrome.storage.local.get(CACHE_KEY))[CACHE_KEY];
      const cache = !fresh && stored?.userId === userId ? stored : { userId, blocks: {} };
      // 日付から、応募が始まっているブロックまで（時計のずれに備えて1つ先まで）を調べる
      const last = Math.min(MAX_BLOCK_NUM, Math.floor((Date.now() - START_MS) / BLOCK_MS) + 1);
      const nums = Array.from({ length: Math.max(0, last + 1) }, (_, i) => i);
      let done = 0;
      const out = (
        await mapLimit(nums, 4, async (n) => {
          const rec = await loadOne(n, userId, cache.blocks[n]);
          setStatus(`ブロックを読んでいます…（${++done}/${nums.length}）`);
          return rec;
        })
      ).filter(Boolean); // まだ結果データがないブロックは除く
      for (const rec of out) if (rec.final) cache.blocks[rec.block] = rec;
      await chrome.storage.local.set({ [CACHE_KEY]: { ...cache, savedAt: Date.now() } });
      records = out;
      const joined = out.filter((r) => r.joined).length;
      setStatus(out.length ? `ブロック0〜${out[out.length - 1].block}を読みました（参加 ${joined}ブロック）。` : 'ブロックが見つかりませんでした。', 'ok');
    } catch (e) {
      setStatus(`読み込めませんでした: ${e.message}`, 'ng');
    } finally {
      busy = false;
      render();
    }
  }

  // サイトにログイン中の自分のIDを欄に入れる。見つからなければ ''
  async function fetchUserId() {
    busy = true;
    renderButtons();
    setStatus('COINUのサイトから、ログイン中のユーザーIDを読んでいます…');
    try {
      const uid = await SITEUSER.read().catch(() => '');
      if (uid) $('hUserId').value = uid;
      else setStatus('ログイン中のユーザーIDが見つかりませんでした。このブラウザで bitcoinu.org にログインしてから、もう一度押してください（IDを手で入れても使えます）。', 'ng');
      return uid;
    } finally {
      busy = false;
      renderButtons();
    }
  }

  async function onFetchUserId() {
    if (busy) return;
    const uid = await fetchUserId();
    if (uid) setStatus(`ユーザーID ${uid} を入れました。「読み込む」で成績を読み込みます。`, 'ok');
  }

  function normalizeUserId(v) {
    const s = String(v || '').trim();
    const m = s.match(/[?&]id=(\d+)/) || s.match(/^(\d+)$/);
    return m ? m[1] : '';
  }

  // ---- 表示 ----
  const fmtDate = (t) => {
    if (!t) return '';
    const d = new Date(t);
    return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`;
  };
  const fmtNum = (v, digits = 0) => Number(v || 0).toLocaleString('ja-JP', { maximumFractionDigits: digits });
  const nameList = (rec, uids) => uids.map((u) => rec.names?.[u] || u);

  function setStatus(text, cls = '') {
    $('hStatus').textContent = text;
    $('hStatus').className = `small ${cls}`;
  }

  function renderButtons() {
    $('hLoadBtn').disabled = busy;
    $('hReloadBtn').disabled = busy;
    $('hFetchUidBtn').disabled = busy;
    const has = records.some((r) => r.members);
    $('hCsvMineBtn').disabled = busy || !has;
    $('hCsvAllBtn').disabled = busy || !has;
    $('hCsvPeopleBtn').disabled = busy || !has;
  }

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

  function render() {
    renderButtons();
    const userId = normalizeUserId($('hUserId').value);
    const list = $('hList');
    list.replaceChildren();

    const mine = records.filter((r) => r.members).map((r) => ({ rec: r, me: r.members.find((m) => m.uid === userId) })).filter((x) => x.me);
    const income = records.flatMap((r) => r.income || []);
    $('hSummary').hidden = !mine.length && !income.length;
    if (mine.length || income.length) {
      const sum = (f) => mine.reduce((a, x) => a + f(x.me), 0);
      const coinu = (f) => `${fmtNum(income.filter(f).reduce((a, i) => a + i.amount, 0))} COINU`;
      $('hSumBlocks').textContent = `${mine.length}ブロック`;
      $('hSumReward').textContent = coinu(() => true);
      $('hSumClaimed').textContent = coinu((i) => i.claimed === 'yes');
      $('hSumUnclaimed').textContent = coinu((i) => i.claimed === 'no');
      $('hSumPoints').textContent = mine.length ? `合計 ${fmtNum(sum((m) => m.totalPoints))}（平均 ${fmtNum(sum((m) => m.totalPoints) / mine.length, 1)}）` : '—';
      $('hSumRank').textContent = mine.length ? `平均 ${fmtNum(sum((m) => m.rank) / mine.length, 1)}位・1位 ${mine.filter((x) => x.me.rank === 1).length}回` : '—';
    }

    list.append(historyTable(userId));
    if (mine.length) list.append(peopleTable(userId));
  }

  // ---- 相手ごとの投票・密告（参加したブロック全部を通して、自分から見た回数）----
  const PEOPLE_COLS = [
    { key: 'name', label: '名前' },
    { key: 'together', label: '同じ組', tip: '同じグループになった回数' },
    { key: 'votedMe', label: '投票してくれた', tip: 'その人が自分に投票した回数' },
    { key: 'myVote', label: '自分が投票', tip: '自分がその人に投票した回数' },
    { key: 'reportedMe', label: '密告された', tip: 'その人が自分を密告した回数' },
    { key: 'myReport', label: '自分が密告', tip: '自分がその人を密告した回数' },
  ];
  const COUNT_KEYS = ['votedMe', 'myVote', 'reportedMe', 'myReport'];

  // uid → { uid, name, together, votedMe, …, blocks: { together: [ブロック番号…], votedMe: […], … } }
  function collectPeople(userId) {
    const people = new Map();
    const add = (p, key, block) => {
      p[key]++;
      p.blocks[key].push(block);
    };
    for (const rec of records) {
      const me = rec.members?.find((m) => m.uid === userId);
      if (!me) continue;
      for (const m of rec.members) {
        if (m.uid === userId) continue;
        let p = people.get(m.uid);
        if (!p) {
          p = { uid: m.uid, blocks: {} };
          for (const { key } of PEOPLE_COLS.slice(1)) {
            p[key] = 0;
            p.blocks[key] = [];
          }
          people.set(m.uid, p);
        }
        p.name = m.name; // 新しいブロックの名前で上書き（名前を変えた人は最新の名前になる）
        p.img = m.img;
        add(p, 'together', rec.block);
        if (m.voteTo === userId) add(p, 'votedMe', rec.block);
        if (me.voteTo === m.uid) add(p, 'myVote', rec.block);
        if (m.reportTo.includes(userId)) add(p, 'reportedMe', rec.block);
        if (me.reportTo.includes(m.uid)) add(p, 'myReport', rec.block);
      }
    }
    return [...people.values()];
  }

  function peopleSort() {
    try {
      const s = JSON.parse(localStorage.getItem('coinuPeopleSort'));
      if (PEOPLE_COLS.some((c) => c.key === s?.key)) return s;
    } catch {}
    return { key: 'votedMe', desc: true };
  }

  function sortPeople(list, { key, desc }) {
    const dir = desc ? -1 : 1;
    return list.sort((a, b) => {
      const d = key === 'name' ? a.name.localeCompare(b.name, 'ja') : a[key] - b[key];
      if (d) return d * dir;
      // 同じなら、関わりの多い順 → 名前順
      const sa = COUNT_KEYS.reduce((t, k) => t + a[k], 0);
      const sb = COUNT_KEYS.reduce((t, k) => t + b[k], 0);
      return sb - sa || b.together - a.together || a.name.localeCompare(b.name, 'ja');
    });
  }

  function peopleTable(userId) {
    const wrap = el('section', 'card htable-card');
    const head = el('div', 'htable-head');
    head.append(el('h2', '', '相手ごとの投票・密告'));
    const showAll = el('label', 'check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = localStorage.getItem('coinuPeopleShowAll') === '1';
    cb.addEventListener('change', () => {
      localStorage.setItem('coinuPeopleShowAll', cb.checked ? '1' : '0');
      render();
    });
    showAll.append(cb, el('span', '', '同じ組の全員'));
    head.append(showAll);
    wrap.append(head);

    const all = collectPeople(userId);
    const shown = all.filter((p) => cb.checked || COUNT_KEYS.some((k) => p[k] > 0));
    if (!shown.length) {
      wrap.append(el('p', 'muted small', '投票・密告のやりとりはまだありません。'));
      return wrap;
    }
    const sort = peopleSort();
    sortPeople(shown, sort);

    const scroller = el('div', 'hscroll');
    const table = el('table', 'hlist hpeople');
    const htr = el('tr');
    for (const c of PEOPLE_COLS) {
      const mark = sort.key === c.key ? (sort.desc ? ' ▼' : ' ▲') : '';
      const th = el('th', `sortable${c.key === 'name' ? '' : ' num'}`, c.label + mark);
      if (c.tip) th.title = c.tip;
      th.addEventListener('click', () => {
        // 同じ列なら向きを逆に。新しい列は、数は多い順・名前は50音順から
        const next = sort.key === c.key ? { key: c.key, desc: !sort.desc } : { key: c.key, desc: c.key !== 'name' };
        localStorage.setItem('coinuPeopleSort', JSON.stringify(next));
        render();
      });
      htr.append(th);
    }
    const thead = el('thead');
    thead.append(htr);
    const tbody = el('tbody');
    for (const p of shown) {
      const tr = el('tr');
      const nameTd = el('td', 'hname');
      const a = el('a', '', p.name);
      a.href = `${SITE}/user?id=${p.uid}`;
      a.target = '_blank';
      a.rel = 'noopener';
      a.title = `ユーザーID ${p.uid}`;
      nameTd.append(avatar(p.img), a);
      tr.append(nameTd);
      for (const { key } of PEOPLE_COLS.slice(1)) {
        const n = p[key];
        const warn = n && (key === 'reportedMe' || key === 'myReport');
        const td = el('td', `num${warn ? ' warn' : ''}${key === 'together' ? ' muted' : ''}`, n ? String(n) : '·');
        if (n) td.title = `ブロック ${p.blocks[key].join(', ')}`;
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(thead, tbody);
    scroller.append(table);
    const hidden = all.length - shown.length;
    wrap.append(
      scroller,
      el('p', 'muted small', `参加したブロック全部を通した回数です（自分から見て）。見出しを押すと並べ替え、数字にマウスを乗せるとブロック番号が出ます。${
        hidden ? `やりとりのない${hidden}人は隠しています。` : ''}`)
    );
    return wrap;
  }

  // ---- 表（1ブロック1行。行を押すと詳しい内容とグループ全員の表が開く）----
  const COLS = ['ブロック', '日付', '順位', 'pt', '報酬', '受取', '文字', '会話', '得票', '被密告'];

  function historyTable(userId) {
    const wrap = el('section', 'card htable-card');
    const head = el('div', 'htable-head');
    head.append(el('h2', '', 'ブロックごとの成績'));
    const showAll = el('label', 'check');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = localStorage.getItem('coinuHistShowAll') === '1';
    cb.addEventListener('change', () => {
      localStorage.setItem('coinuHistShowAll', cb.checked ? '1' : '0');
      render();
    });
    showAll.append(cb, el('span', '', '不参加も表示'));
    head.append(showAll);
    wrap.append(head);

    const rows = records.slice().reverse().filter((r) => cb.checked || r.joined || r.income?.length);
    if (!rows.length) {
      wrap.append(el('p', 'muted small', records.length ? '参加したブロックはまだありません。' : '「読み込む」を押すと、ここに一覧が出ます。'));
      return wrap;
    }

    const scroller = el('div', 'hscroll');
    const table = el('table', 'hlist');
    const thead = el('thead');
    const htr = el('tr');
    COLS.forEach((h, i) => htr.append(el('th', i >= 2 && h !== '受取' ? 'num' : '', h)));
    thead.append(htr);
    const tbody = el('tbody');
    for (const rec of rows) tbody.append(...blockRows(rec, userId));
    table.append(thead, tbody);
    scroller.append(table);
    wrap.append(scroller, el('p', 'muted small', '行を押すと、ポイントの内訳・投票と密告の相手・グループ全員の結果が開きます。'));
    return wrap;
  }

  const fmtShortDate = (t) => {
    if (!t) return '';
    const d = new Date(t);
    return `${d.getMonth() + 1}/${d.getDate()}`;
  };

  // 自分の受け取り（プレイヤー分＋ロックの取り分）の合計と、受け取り状況（全部受け取っていれば済、1つでも未受取なら未）
  const takeOf = (rec) => (rec.income || []).reduce((a, i) => a + i.amount, 0);
  const claimOfIncome = (items) =>
    !items?.length ? '' : items.every((i) => i.claimed === 'yes') ? 'yes' : items.some((i) => i.claimed === 'no') ? 'no' : '';

  function blockRows(rec, userId) {
    const tr = el('tr', 'hrow');
    tr.append(el('td', 'hblockno', String(rec.block)), el('td', 'muted', fmtShortDate(rec.start)));
    const me = rec.members?.find((m) => m.uid === userId);
    const rewardTds = () => {
      const c = claimOfIncome(rec.income);
      return [el('td', 'num', rec.income?.length ? fmtNum(takeOf(rec)) : '·'), el('td', `hclaim ${c}`, c === 'yes' ? '済' : c === 'no' ? '未' : '')];
    };
    if (!me) {
      const text = !rec.joined ? '参加なし' : rec.skipped ? 'ゲームなし' : !rec.members ? `結果待ち（${rec.status || '進行中'}）` : '—';
      if (!rec.joined) tr.classList.add('off');
      const td = el('td', 'muted', text);
      if (!rec.income?.length) {
        td.colSpan = COLS.length - 2;
        tr.append(td);
        return [tr];
      }
      // 参加していなくても、自分のロックの取り分があるブロック
      td.textContent = `${text}（ロックの取り分）`;
      td.colSpan = COLS.length - 6;
      tr.append(el('td'), el('td'), ...rewardTds(), td);
      return withDetail(tr, rec, incomeDetail(rec, userId));
    }

    const rank = el('td', 'num');
    rank.append(el('span', `hrank${me.rank === 1 ? ' top' : ''}`, String(me.rank)), el('span', 'muted', `/${rec.members.length}`));
    tr.append(
      rank,
      el('td', 'num', String(me.totalPoints)),
      ...rewardTds(),
      el('td', 'num', fmtNum(me.chars)),
      el('td', 'num', String(me.rallies)),
      el('td', 'num', me.votedBy.length ? String(me.votedBy.length) : '·'),
      el('td', `num${me.reportedBy.length ? ' warn' : ''}`, me.reportedBy.length ? String(me.reportedBy.length) : '·')
    );
    if (me.disqualified) tr.classList.add('dq');
    return withDetail(tr, rec, blockDetail(rec, me, userId));
  }

  // 行を押すと開く、詳しい内容の行を付ける
  function withDetail(tr, rec, content) {
    const detailTr = el('tr', 'hdetail');
    const td = el('td');
    td.colSpan = COLS.length;
    td.append(content);
    detailTr.append(td);
    const open = openBlocks.has(rec.block);
    detailTr.hidden = !open;
    tr.classList.add('clickable');
    tr.classList.toggle('open', open);
    tr.addEventListener('click', () => {
      const now = detailTr.hidden;
      detailTr.hidden = !now;
      tr.classList.toggle('open', now);
      if (now) openBlocks.add(rec.block);
      else openBlocks.delete(rec.block);
    });
    return [tr, detailTr];
  }

  const claimText = (c) => (c === 'yes' ? '受取済み' : c === 'no' ? '未受取' : '');

  // 自分の受け取りの内訳（1行1項目。同じ相手へのロックはまとめる）
  function incomeLines(rec, userId) {
    const box = el('div');
    const groups = new Map();
    for (const i of rec.income || []) {
      const key = `${i.kind}|${i.uid}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(i);
    }
    for (const items of groups.values()) {
      const i = items[0];
      const amount = items.reduce((a, x) => a + x.amount, 0);
      const label =
        i.kind === 'player'
          ? `プレイヤー分 ${fmtNum(amount)}（報酬全額 ${fmtNum(i.full)}${amount < i.full ? 'の半分' : '・数えたロックが無いので全額'}）`
          : `${i.uid === userId ? '自分' : i.name}へのロックの取り分 ${fmtNum(amount)}${i.uid === userId ? '' : `（グループ${i.group}）`}`;
      const c = claimText(claimOfIncome(items));
      box.append(el('div', '', c ? `${label}・${c}` : label));
    }
    return box;
  }

  function incomeDetail(rec, userId) {
    const box = el('div', 'hdetail-box');
    const dl = el('dl', 'facts hfacts');
    dl.append(el('dt', '', 'COINU報酬'), el('dd', '', `${fmtNum(takeOf(rec))} COINU`));
    const dd = el('dd');
    dd.append(incomeLines(rec, userId));
    dl.append(el('dt', '', '内訳'), dd);
    box.append(dl, el('div', 'muted small', 'このブロックには参加していませんが、あなたが作ったロックの取り分があります。'));
    return box;
  }

  function blockDetail(rec, me, userId) {
    const box = el('div', 'hdetail-box');
    const dl = el('dl', 'facts hfacts');
    const row = (k, v) => {
      const dd = el('dd');
      dd.append(v);
      dl.append(el('dt', '', k), dd);
    };
    row('グループ', `${rec.group}（${fmtDate(rec.start)}）`);
    row('採掘ポイント', `${me.totalPoints}（ロック ${me.lockPoints}・投票 ${me.votePoints >= 0 ? '+' : ''}${me.votePoints}・密告 ${me.reportPoints || '-'}）`);
    const c = claimText(claimOfIncome(rec.income));
    row('COINU報酬', `${fmtNum(takeOf(rec))} COINU${c ? `（${c}）` : ''}`);
    if (rec.income?.length) row('内訳', incomeLines(rec, userId));
    row('ロック中のETH', `${me.lockEth} ETH${me.lockers.length ? `（${me.lockers.join('、')}からも）` : ''}`);
    row('投票先', me.voteTo ? rec.names?.[me.voteTo] || me.voteTo : 'なし');
    row('投票された', me.votedBy.length ? nameList(rec, me.votedBy).join('、') : 'なし');
    row('密告先', me.reportTo.length ? nameList(rec, me.reportTo).join('、') : 'なし');
    row('密告された', me.reportedBy.length ? nameList(rec, me.reportedBy).join('、') : 'されていません');
    if (me.disqualified) row('失格', me.disqualifyReason || 'あり');
    box.append(dl);

    const table = el('table', 'htable');
    const thead = el('tr');
    for (const h of ['', '名前', 'pt', '投票先', '密告先']) thead.append(el('th', '', h));
    table.append(thead);
    for (const m of rec.members.slice().sort((a, b) => a.rank - b.rank)) {
      const tr = el('tr', m.uid === userId ? 'me' : '');
      const nameTd = el('td');
      nameTd.append(avatar(m.img), m.name);
      tr.append(
        el('td', '', `#${m.rank}`),
        nameTd,
        el('td', 'num', String(m.totalPoints)),
        el('td', '', m.voteTo ? rec.names?.[m.voteTo] || m.voteTo : '—'),
        el('td', '', m.reportTo.length ? nameList(rec, m.reportTo).join('、') : '—')
      );
      table.append(tr);
    }
    const link = el('a', 'small', 'ゲーム詳細へ ↗');
    link.href = rec.url;
    link.target = '_blank';
    link.rel = 'noopener';
    box.append(el('div', 'muted small', 'グループ全員の結果と投票・密告'), table, link);
    return box;
  }

  // ---- CSV ----
  function csv(rows) {
    const cell = (v) => {
      const s = v == null ? '' : String(v);
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    // Excel で文字化けしないよう BOM を付ける
    return '﻿' + rows.map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
  }

  function download(name, text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
    const a = el('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }

  const stamp = () => {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
  };
  // 自分の成績（1ブロック1行。参加していなくても、ロックの取り分があるブロックは入れる）
  function csvMine() {
    const userId = normalizeUserId($('hUserId').value);
    const head = ['ブロック', 'グループ', 'チャット開始', '人数', '順位', '文字数', '会話回数', '投票先', '投票された数', '投票してくれた人', '密告先', '密告された数', '密告した人',
      'ロック中のETH', 'ロックしてくれた人', 'ロックポイント', '投票ポイント', '密告ポイント', '採掘ポイント', '報酬全額', 'COINU報酬（自分の受取）', '受取', '失格', 'ゲームURL'];
    const rows = [head];
    for (const rec of records) {
      const me = rec.members?.find((m) => m.uid === userId);
      const take = rec.income?.length ? takeOf(rec) : '';
      const claimed = claimText(claimOfIncome(rec.income));
      if (!me) {
        if (!rec.income?.length) continue;
        const row = head.map(() => '');
        row[0] = rec.block;
        row[1] = rec.joined ? '' : '参加なし';
        row[2] = fmtDate(rec.start);
        row[head.indexOf('COINU報酬（自分の受取）')] = take;
        row[head.indexOf('受取')] = claimed;
        rows.push(row);
        continue;
      }
      rows.push([
        rec.block, rec.group, fmtDate(rec.start), rec.members.length, me.rank, me.chars, me.rallies,
        me.voteTo ? rec.names?.[me.voteTo] || me.voteTo : '', me.votedBy.length, nameList(rec, me.votedBy).join(' / '),
        nameList(rec, me.reportTo).join(' / '), me.reportedBy.length, nameList(rec, me.reportedBy).join(' / '),
        me.lockEth, me.lockers.join(' / '), me.lockPoints, me.votePoints, me.reportPoints, me.totalPoints, me.reward, take,
        claimed, me.disqualified ? me.disqualifyReason || 'あり' : '', rec.url,
      ]);
    }
    download(`coinu_自分の成績_${stamp()}.csv`, csv(rows));
  }

  // 参加したグループの全員（1人1行。投票先・密告先で「誰が誰に」が分かる）
  function csvAll() {
    const userId = normalizeUserId($('hUserId').value);
    const rows = [
      ['ブロック', 'グループ', '名前', 'ユーザーID', '自分', '順位', '文字数', '会話回数', '投票先', '投票先ID', '投票された数', '投票してくれた人',
        '密告先', '密告先ID', '密告された数', '密告した人', 'ロック中のETH', 'ロックポイント', '投票ポイント', '密告ポイント', '採掘ポイント', '報酬全額', 'プレイヤー分の受取', '失格'],
    ];
    for (const rec of records) {
      if (!rec.members) continue;
      for (const m of rec.members.slice().sort((a, b) => a.rank - b.rank)) {
        rows.push([
          rec.block, rec.group, m.name, m.uid, m.uid === userId ? '自分' : '', m.rank, m.chars, m.rallies,
          m.voteTo ? rec.names?.[m.voteTo] || m.voteTo : '', m.voteTo, m.votedBy.length, nameList(rec, m.votedBy).join(' / '),
          nameList(rec, m.reportTo).join(' / '), m.reportTo.join(' / '), m.reportedBy.length, nameList(rec, m.reportedBy).join(' / '),
          m.lockEth, m.lockPoints, m.votePoints, m.reportPoints, m.totalPoints, m.reward, claimText(m.claimed),
          m.disqualified ? m.disqualifyReason || 'あり' : '',
        ]);
      }
    }
    download(`coinu_グループ全員の結果_${stamp()}.csv`, csv(rows));
  }

  // 相手ごとの投票・密告（1人1行。同じ組になった全員）
  function csvPeople() {
    const userId = normalizeUserId($('hUserId').value);
    const list = sortPeople(collectPeople(userId), peopleSort());
    const rows = [
      ['名前', 'ユーザーID', '同じ組の回数', '投票してくれた回数', '自分が投票した回数', '密告された回数', '自分が密告した回数',
        '同じ組のブロック', '投票してくれたブロック', '自分が投票したブロック', '密告されたブロック', '自分が密告したブロック'],
    ];
    for (const p of list) {
      rows.push([
        p.name, p.uid, p.together, p.votedMe, p.myVote, p.reportedMe, p.myReport,
        p.blocks.together.join(' / '), p.blocks.votedMe.join(' / '), p.blocks.myVote.join(' / '),
        p.blocks.reportedMe.join(' / '), p.blocks.myReport.join(' / '),
      ]);
    }
    download(`coinu_相手ごとの投票と密告_${stamp()}.csv`, csv(rows));
  }

  async function init() {
    const data = await chrome.storage.local.get([USER_KEY, CACHE_KEY]);
    $('hUserId').value = data[USER_KEY] || '';
    // 前回読んだ結果をすぐ出す（確定したブロックだけ）
    const cache = data[CACHE_KEY];
    if (cache?.userId && cache.userId === data[USER_KEY]) {
      records = Object.values(cache.blocks).sort((a, b) => a.block - b.block);
      if (records.length) setStatus('前回読んだ結果です。「読み込む」で新しいブロックと報酬の受け取り状況を確かめます。');
    }
    $('hLoadBtn').addEventListener('click', () => loadAll());
    $('hReloadBtn').addEventListener('click', () => loadAll({ fresh: true }));
    $('hFetchUidBtn').addEventListener('click', onFetchUserId);
    $('hUserId').addEventListener('keydown', (e) => e.key === 'Enter' && loadAll());
    $('hCsvMineBtn').addEventListener('click', csvMine);
    $('hCsvAllBtn').addEventListener('click', csvAll);
    $('hCsvPeopleBtn').addEventListener('click', csvPeople);
    render();
  }

  // 「メンバー」タブから、過去のブロックの結果を読み直すのに使う
  globalThis.HISTORY = { load: () => loadAll() };

  init();
})();
