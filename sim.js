// 「取り分」タブ：同じグループの誰から投票をもらうと（または誰を密告すると）、自分の COINU がいくらになるかを出す。
// 計算は公式の仕様（bitcoinu.org/rules/?view=ai の 2-5・2-10・2-11・2-14）と同じ。
// - これからのブロック … 抽選の記録（ロック額）と名簿（グループ分け）から。ブロック全体のポイントの合計は過去の倍率で見積もる
// - 結果が出たブロック … 結果データから。ブロック全体のポイントの合計は実際の値
(() => {
  const R2 = 'https://r2.bitcoinu.org/';
  const SITE = 'https://bitcoinu.org';
  const USER_KEY = 'historyUserId'; // 「ブロック成績」タブと同じユーザーID
  const RATIO_KEY = 'simRatios'; // { [ブロック番号]: ブロック全体の採掘ポイント ÷ ロックポイントの合計 }（結果が出たブロックだけ）
  const START_MS = Date.parse('2026-11-21T17:00:00+09:00');
  const BLOCK_MS = 4 * 86400000;
  const GRACE_MS = 2 * 3600000;
  const CHAT_MS = 86400000;
  const MAX_BLOCK_NUM = 363;
  const MAX_DEPOSIT_POINTS = 316; // 10 ETH のロックポイント（密告の按分の上限）
  const FALLBACK_RATIO = 1.7;

  const $ = (id) => document.getElementById(id);
  let busy = false;
  let view = null; // 表示中のブロックの計算材料
  let mode = 'vote'; // 'vote' | 'report'
  const picked = new Set(); // 投票をもらう人として選んだ uid
  const reported = new Set(); // 密告で失格させる人として選んだ uid
  const MAX_REPORTS = 2;

  // ---- データの取得 ----
  async function getJson(path) {
    const res = await fetch(R2 + path, { cache: 'no-cache' });
    if (res.status === 404 || res.status === 403) return null;
    if (!res.ok) throw new Error(`${path} を読めませんでした（HTTP ${res.status}）`);
    return res.json();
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

  // 1人分のロック（depIds）から、ブロック N で数えるロックとロックポイントを出す（仕様 2-5）。
  // 期限がブロック N+2 の応募開始より前のロックは数えない
  function lockInfo(depIds, uid, n) {
    const minUnlock = START_MS + (n + 2) * BLOCK_MS;
    let total = 0n;
    let own = 0n;
    for (const d of parseObj(depIds).deposits || []) {
      if (Number(d.unlockTime) * 1000 < minUnlock) continue;
      let a;
      try {
        a = BigInt(d.amount || 0);
      } catch {
        continue;
      }
      if (a <= 0n) continue;
      total += a;
      if (String(d.idFrom) === uid) own += a;
    }
    return {
      dp: Number(isqrt(total / 10n ** 14n)),
      eth: Number(total / 10n ** 14n) / 1e4,
      ownShare: total > 0n ? Number((own * 1000000n) / total) / 1000000 : 1, // ロック分のうち自分のロックの割合
      // 自分のロックだけのとき（他人のロックがなかったら）
      ownDp: Number(isqrt(own / 10n ** 14n)),
      ownEth: Number(own / 10n ** 14n) / 1e4,
      ownEligible: own >= 10n ** 16n, // 合計 0.01 ETH 未満は失格（ineligible_deposit）
    };
  }

  // 1ブロックの報酬（COINU。仕様 1-1 の calculateBlockReward）
  const blockReward = (n) => (n <= 90 ? 115384.615384615 : n <= 181 ? 57692.3076923077 : 28846.1538461538);

  // ブロック全体の採掘ポイント ÷ ロックポイントの合計（結果が出たブロックの実績。保存して読み直さない）
  async function ratioOf(n, saved) {
    if (saved[n]) return saved[n];
    const [sel, summary] = await Promise.all([getJson(`entries/block${n}/game_selection.json`), getJson(`games/block${n}/summary.json`)]);
    if (!sel?.players?.length || !isFinal(summary)) return null;
    const sumDp = sel.players.reduce((a, p) => a + lockInfo(p.data?.depIds, String(p.data?.uid), n).dp, 0);
    const total = summary.groups.reduce((a, g) => a + (g.members || []).reduce((b, m) => b + (Number(m.total_points) || 0), 0), 0);
    if (!sumDp || !total) return null;
    saved[n] = total / sumDp;
    return saved[n];
  }

  // 直近の結果が出た3ブロックの倍率の平均
  async function estimateRatio(n) {
    const saved = (await chrome.storage.local.get(RATIO_KEY))[RATIO_KEY] || {};
    const got = [];
    for (let b = n - 1; b >= 0 && got.length < 3; b--) {
      const r = await ratioOf(b, saved).catch(() => null);
      if (r) got.push({ block: b, ratio: r });
    }
    await chrome.storage.local.set({ [RATIO_KEY]: saved });
    if (!got.length) return { ratio: FALLBACK_RATIO, from: [] };
    return { ratio: got.reduce((a, x) => a + x.ratio, 0) / got.length, from: got };
  }

  const isFinal = (summary) => (summary?.groups || []).length > 0 && summary.groups.every((g) => g.status === 'completed');

  // ---- ブロックを読む ----
  // 結果が出ていれば結果から、まだなら抽選の記録と名簿から、計算の材料を作る
  async function loadBlock(n, uid) {
    const summary = await getJson(`games/block${n}/summary.json`).catch(() => null);
    const g = summary?.groups?.find((x) => (x.members || []).some((m) => String(m.userId) === uid));
    if (g?.status === 'completed' && g.detailKey) return loadResult(n, uid, summary, g);
    return loadPlan(n, uid);
  }

  async function loadPlan(n, uid) {
    const sel = await getJson(`entries/block${n}/game_selection.json`);
    if (!sel?.players) return { block: n, error: `ブロック${n}の抽選結果はまだ出ていません（${fmtTime(entryEnd(n) + 20 * 60000)}ごろ発表）。` };
    const players = sel.players.map((p) => p.data || {});
    if (!players.some((p) => String(p.uid) === uid)) return { block: n, error: `ブロック${n}には当選していません。` };
    const roster = await getJson(`games/block${n}/roster/index.json`);
    if (!roster) return { block: n, error: `ブロック${n}のグループ分けはまだ出ていません。` };
    const group = roster[uid];
    if (group == null) return { block: n, error: `ブロック${n}の名簿にあなたのIDが見つかりません。` };

    const members = players
      .filter((p) => roster[String(p.uid)] === group)
      .map((p) => ({ uid: String(p.uid), name: p.name || String(p.uid), img: p.img || '', ...lockInfo(p.depIds, String(p.uid), n) }));
    const sumDp = players.reduce((a, p) => a + lockInfo(p.depIds, String(p.uid), n).dp, 0);
    const me = members.find((m) => m.uid === uid);
    const est = await estimateRatio(n);
    return {
      block: n,
      group,
      final: false,
      members,
      me,
      ratio: est.ratio,
      ratioFrom: est.from,
      // 自分以外のブロック全体の採掘ポイント（見積もり）
      othersTotal: est.ratio * (sumDp - me.dp),
      pointsOf: (m) => m.dp * est.ratio, // その人の採掘ポイントの見積もり（密告で抜けたときに分母から引く分）
      url: `${SITE}/game?block=${n}&group=${group}`,
    };
  }

  async function loadResult(n, uid, summary, g) {
    const detail = await getJson(g.detailKey);
    if (!detail || detail.gameSkipped) return { block: n, error: `ブロック${n}のグループ${g.group_id}はゲームが行われませんでした。` };
    const info = new Map((detail.members || []).map((m) => [String(m.uid), m]));
    const results = (detail.gameResults || []).filter((r) => r.role === 'player');
    const myReports = parseList(results.find((r) => String(r.userId) === uid)?.report_target_uids);
    const members = results.map((r) => {
      const id = String(r.userId);
      const m = info.get(id) || {};
      const dq = !!Number(r.is_disqualified);
      const reasons = String(r.disqualify_reason || '').split(',').filter(Boolean);
      // 密告だけで失格し、自分も密告していた人は「自分の密告で失格した人」として選び直せるようにする
      const byMyReport = dq && reasons.length === 1 && reasons[0] === 'reported' && myReports.includes(id);
      const totalPoints = Number(r.total_points) || 0;
      return {
        uid: id,
        name: m.name || id,
        img: m.img || '',
        ...lockInfo(m.depIds, id, n),
        totalPoints,
        // 密告がなかったときの採掘ポイント（自分の密告で失格した人は、ロック＋投票の点）
        basePoints: byMyReport ? (Number(r.deposit_points) || 0) + (Number(r.bonus_points) || 0) : totalPoints,
        voteTo: r.vote_target_uid ? String(r.vote_target_uid) : '',
        byMyReport,
        disqualified: dq && !byMyReport, // 密告の選び方で変わらない失格
        dqActual: dq,
        reason: r.disqualify_reason || '',
      };
    });
    const me = members.find((m) => m.uid === uid);
    const reward = (summary.groups.find((x) => x.group_id === g.group_id)?.members || []).find((m) => String(m.userId) === uid)?.full_btcu_reward;
    const total = summary.groups.reduce((a, x) => a + (x.members || []).reduce((b, m) => b + (Number(m.total_points) || 0), 0), 0);
    return {
      block: n,
      group: g.group_id,
      final: true,
      members,
      me,
      // 自分以外のブロック全体の採掘ポイント（自分の密告で失格した人も、失格しなかったとして数える）
      othersTotal: total - me.totalPoints + members.filter((m) => m.byMyReport).reduce((a, m) => a + m.basePoints, 0),
      pointsOf: (m) => m.basePoints,
      actual: { points: me.totalPoints, full: Number(BigInt(reward || 0) / 10n ** 14n) / 1e4 },
      voters: members.filter((m) => m.voteTo === uid).map((m) => m.uid),
      reported: members.filter((m) => m.byMyReport).map((m) => m.uid),
      url: `${SITE}/game?block=${n}&group=${g.group_id}`,
    };
  }

  // ---- 計算（仕様 2-14）----
  // 自分の採掘ポイントが pt のとき、ブロックの報酬のうち自分の分（full）と、自分が受け取る分（プレイヤー分＋自分のロック分）
  function payout(v, pt, othersTotal = v.othersTotal, ownShare = v.me.ownShare) {
    const full = pt > 0 ? (blockReward(v.block) * pt) / (othersTotal + pt) : 0;
    const player = full / 2;
    const lockSide = full - player;
    return { pt, full, player, lockSide, mine: player + lockSide * ownShare };
  }

  // 密告が成り立ったときに1人に入るポイント（仕様 2-11）
  const reportShare = (v, m) => Math.floor(Math.min(m.dp, MAX_DEPOSIT_POINTS) / (v.members.length - 1));

  // votes の人から投票をもらい、reports の人を密告で失格させたときの取り分。
  // 投票は投票した人のロックptを足す。失格した人（密告で失格させた人も）の票は数えない（仕様 2-10）。
  // 密告で失格させた人には按分が入り、その人のポイントはブロック全体から抜ける（仕様 2-11）。
  // ownOnly … 他人のロックがなかったら（自分のロックだけでロックptを数え、ロック分も全部自分）
  function scenario(v, votes, reports, ownOnly = false) {
    const rep = v.members.filter((m) => reports.has(m.uid));
    const votePt = v.members.filter((m) => votes.has(m.uid) && !m.disqualified && !reports.has(m.uid)).reduce((a, m) => a + m.dp, 0);
    const repPt = rep.reduce((a, m) => a + reportShare(v, m), 0);
    const pt = (ownOnly ? v.me.ownDp : v.me.dp) + votePt + repPt;
    const othersTotal = v.othersTotal - rep.reduce((a, m) => a + v.pointsOf(m), 0);
    return { ...payout(v, pt, othersTotal, ownOnly ? 1 : v.me.ownShare), votePt, repPt };
  }
  const NONE = new Set();
  const withOne = (set, uid, on) => {
    const s = new Set(set);
    if (on) s.add(uid);
    else s.delete(uid);
    return s;
  };

  // ---- 表示 ----
  const fmtNum = (v, digits = 0) => Number(v || 0).toLocaleString('ja-JP', { maximumFractionDigits: digits });
  const pad = (n) => String(n).padStart(2, '0');
  const fmtTime = (t) => {
    const d = new Date(t);
    return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  const entryEnd = (n) => START_MS + (n + 1) * BLOCK_MS;
  const chatEnd = (n) => entryEnd(n) + GRACE_MS + CHAT_MS;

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
    $('sStatus').textContent = text;
    $('sStatus').className = `small ${cls}`;
  }

  function render() {
    $('sLoadBtn').disabled = busy;
    const box = $('sResult');
    box.replaceChildren();
    if (!view?.me) return;
    const v = view;
    const others = v.members.filter((m) => m.uid !== v.me.uid);

    const card = el('section', 'card');
    const head = el('div', 'htable-head');
    head.append(el('h2', '', `ブロック${v.block}・グループ${v.group}（${v.members.length}人）`));
    const link = el('a', 'small', 'ゲーム ↗');
    link.href = v.url;
    link.target = '_blank';
    link.rel = 'noopener';
    head.append(link);
    card.append(head);

    // いちばん上：今の選び方での取り分
    const base = scenario(v, NONE, NONE);
    const now = scenario(v, picked, reported);
    const chosen = picked.size > 0 || reported.size > 0;
    const dl = el('dl', 'facts sfacts');
    const row = (k, val, cls = '') => {
      const dd = el('dd', cls);
      dd.append(...[].concat(val));
      dl.append(el('dt', '', k), dd);
    };
    const lent = v.me.ownShare < 1; // 他人にロックしてもらっている
    row('あなたのロック', `${v.me.dp}pt（${fmtNum(v.me.eth, 4)} ETH${lent ? `・うち自分 ${fmtNum(v.me.ownEth, 4)}` : ''}）`);
    row('何もなし', `約 ${fmtNum(base.mine)} COINU（${base.pt}pt）`);
    row('選んだとおりなら', chosen ? [`約 ${fmtNum(now.mine)} COINU（${now.pt}pt）`, el('span', 'sbreak', breakdown(v, now))] : '下の一覧で選ぶと出ます', 'strong');
    // 他人のロックがなかったら（自分のロックだけでロックptを数え、ロック分も全部自分）。投票・密告は上と同じ
    if (lent) {
      if (!v.me.ownEligible) {
        row('他人のロックなし', '自分のロックが 0.01 ETH 未満なので参加できません');
      } else {
        const alone = scenario(v, picked, reported, true);
        const diff = alone.mine - now.mine;
        row('他人のロックなし', `約 ${fmtNum(alone.mine)} COINU（${alone.pt}pt・今より ${diff >= 0 ? '+' : '−'}${fmtNum(Math.abs(diff))}）`);
      }
    }
    if (v.actual) {
      const a = v.me.dqActual ? `0 COINU（失格: ${v.me.reason || 'あり'}）` : `${fmtNum(v.actual.full / 2 + (v.actual.full / 2) * v.me.ownShare)} COINU（${v.actual.points}pt）`;
      row('実際', a);
    }
    card.append(dl);

    // 投票／密告の切り替え
    const seg = el('div', 'seg');
    for (const [key, label] of [['vote', `投票をもらう（${picked.size}）`], ['report', `密告で失格させる（${reported.size}）`]]) {
      const b = el('button', mode === key ? 'active' : '', label);
      b.addEventListener('click', () => {
        mode = key;
        render();
      });
      seg.append(b);
    }
    card.append(seg);

    // 1人1行：今の選び方から、その人のチェックを入れると増える（外すと減る）額の横棒
    const rows = others.map((m) => {
      if (mode === 'vote') {
        const on = scenario(v, withOne(picked, m.uid, true), reported).mine;
        const off = scenario(v, withOne(picked, m.uid, false), reported).mine;
        return { m, plus: on - off };
      }
      const on = scenario(v, picked, withOne(reported, m.uid, true)).mine;
      const off = scenario(v, picked, withOne(reported, m.uid, false)).mine;
      // その人の票の値打ち（密告しないで、票をもらう・もらわないの差）
      const notRep = withOne(reported, m.uid, false);
      const vote = scenario(v, withOne(picked, m.uid, true), notRep).mine - scenario(v, withOne(picked, m.uid, false), notRep).mine;
      return { m, plus: on - off, vote };
    });
    const max = Math.max(1, ...rows.map((r) => Math.abs(r.plus)));
    const list = el('div', 'slist');
    // 並び順はロックptの高い順で固定（投票・密告のどちらでも同じ位置。チェックしても動かない）
    rows.sort((a, b) => b.m.dp - a.m.dp || a.m.uid.localeCompare(b.m.uid));
    for (const r of rows) list.append(personRow(v, r, max));
    card.append(list);

    card.append(el('p', 'muted small', mode === 'vote'
      ? 'チェックを入れた人から投票をもらったときの取り分を、上の「選んだとおりなら」に出します。横棒は、その人の票で増える額です。'
      : 'チェックを入れた人が、あなたの密告で失格したときの取り分を、上の「選んだとおりなら」に出します（密告できるのは2人まで）。横棒は、その人が失格すると増える額です。密告で失格させた人の票は数えないので、投票してくれる人を選ぶとマイナスになります。'));
    card.append(notes(v));
    box.append(card);
  }

  // 「選んだとおりなら」の内訳
  function breakdown(v, s) {
    const names = (set) => v.members.filter((m) => set.has(m.uid)).map((m) => m.name).join('・');
    const parts = [];
    if (picked.size) parts.push(`投票 +${s.votePt}pt（${names(picked)}）`);
    if (reported.size) parts.push(`密告 +${s.repPt}pt（${names(reported)}）`);
    return parts.join('／');
  }

  function personRow(v, { m, plus, vote }, max) {
    const voting = mode === 'vote';
    const set = voting ? picked : reported;
    const row = el('label', 'sperson');
    const cb = el('input');
    cb.type = 'checkbox';
    cb.checked = set.has(m.uid);
    // 密告できるのは2人まで（仕様 2-11）
    cb.disabled = !voting && !cb.checked && reported.size >= MAX_REPORTS;
    if (cb.disabled) row.classList.add('static');
    cb.addEventListener('change', () => {
      if (cb.checked) set.add(m.uid);
      else set.delete(m.uid);
      render();
    });

    const body = el('div', 'sperson-body');
    const top = el('div', 'sperson-top');
    const name = el('span', 'sname', m.name);
    name.title = `ユーザーID ${m.uid}`;
    top.append(avatar(m.img), name);
    if (v.final && m.voteTo === v.me.uid) top.append(el('span', 'stag', '実際に投票'));
    if (m.byMyReport) top.append(el('span', 'stag dq', '実際に密告で失格'));
    else if (m.disqualified) top.append(el('span', 'stag dq', '失格'));
    if (voting && reported.has(m.uid)) top.append(el('span', 'stag dq', '密告'));
    if (!voting && picked.has(m.uid)) top.append(el('span', 'stag', '投票'));
    top.append(el('span', 'muted spt', voting ? `ロック${m.dp}pt` : `+${reportShare(v, m)}pt`));
    const bar = el('div', 'sbar');
    const fill = el('div', plus < 0 ? 'minus' : '');
    fill.style.width = `${(Math.abs(plus) / max) * 100}%`;
    bar.append(fill);
    const amount = el('span', `samount${plus < 0 ? ' minus' : ''}`, `${plus < 0 ? '−' : '+'}${fmtNum(Math.abs(plus))}`);
    const line = el('div', 'sbar-row');
    line.append(bar, amount);
    body.append(top, line);

    if (!voting) {
      const need = m.dp - v.me.dp + 1; // 自分のほかに、もう1人で足りないロックpt
      const cond = need > 0 ? `成り立つには、もう1人のロックが${need}pt以上` : '成り立つには、もう1人の密告が必要';
      const voteText = picked.has(m.uid)
        ? `投票で選んでいるので、密告するとこの人の票（+${fmtNum(vote)}）がなくなります`
        : `密告せずにこの人の票をもらうなら +${fmtNum(vote)}`;
      body.append(el('div', 'muted ssub', `${cond}。${voteText}`));
    } else if (reported.has(m.uid)) {
      body.append(el('div', 'muted ssub', '密告で失格させているので、この人の票は数えません。'));
    } else if (m.disqualified) {
      body.append(el('div', 'muted ssub', '失格した人の票はポイントになりません。'));
    }
    row.append(cb, body);
    return row;
  }

  function notes(v) {
    const d = el('details', 'snotes');
    d.append(el('summary', '', '計算のしかたと前提'));
    const ul = el('ul', 'steps muted');
    const li = (t) => ul.append(el('li', '', t));
    li('ロックpt ＝ √(ロックの合計 ÷ 0.0001 ETH) の切り捨て。投票をもらうと、投票した人のロックptがそのまま足されます。');
    li(`ブロックの報酬 ${fmtNum(blockReward(v.block))} COINU を、全員の採掘ポイントの割合で分けます。その半分がプレイヤー分、残りはロックした人たちに額の割合で分けます。`);
    li(`あなたの取り分は、プレイヤー分と、ロック分のうちあなた自身のロックの分（${fmtNum(v.me.ownShare * 100, 1)}%）の合計です。`);
    if (v.me.ownShare < 1) {
      li('「他人のロックなし」は、他人がロックしてくれなかったときの取り分です（自分のロックだけでロックptを数え、ロック分も全部あなたのもの）。投票と密告は「選んだとおりなら」と同じ前提で、右の数字は今との差です。');
    }
    if (v.final) {
      li(`ブロック全体の採掘ポイントは実際の値（あなた以外で ${fmtNum(v.othersTotal)}pt）です。ほかの人の投票先が変わったときの違いは入れていません。`);
    } else {
      const from = v.ratioFrom.map((x) => `ブロック${x.block}: ${x.ratio.toFixed(2)}`).join('・');
      li(`ブロック全体の採掘ポイントは、まだ分からないので見積もりです（当選者全員のロックptの合計 × ${v.ratio.toFixed(2)}倍。${from ? `直近の実績 ${from}` : '実績がないため仮の値'}）。金額は目安です。`);
    }
    li('投票してくれた人が失格すると、その票はポイントになりません。あなたが失格すると0です。');
    li('密告で相手が失格すると、相手のポイントがブロック全体から抜けるので、ほかの人の取り分も少し増えます（その分も入れています）。');
    d.append(ul);
    return d;
  }

  // ---- 読み込み ----
  async function load() {
    if (busy) return;
    busy = true;
    render();
    try {
      let uid = String((await chrome.storage.local.get(USER_KEY))[USER_KEY] || '');
      if (!uid) {
        setStatus('COINUのサイトから、ログイン中のユーザーIDを読んでいます…');
        uid = await SITEUSER.read().catch(() => '');
        if (!uid) return setStatus('ユーザーIDが分かりません。このブラウザで bitcoinu.org にログインするか、「ブロック成績」タブにIDを入れてください。', 'ng');
        await chrome.storage.local.set({ [USER_KEY]: uid });
        if ($('hUserId') && !$('hUserId').value) $('hUserId').value = uid;
      }
      const n = Number($('sBlock').value);
      setStatus(`ブロック${n}を読んでいます…`);
      const v = await loadBlock(n, uid);
      if (v.error) {
        view = null;
        return setStatus(v.error, 'ng');
      }
      // 読み込むたびに、チェックを実際の結果（これからのブロックなら、何もなし）に戻す
      picked.clear();
      reported.clear();
      for (const id of v.voters || []) picked.add(id);
      for (const id of v.reported || []) reported.add(id);
      view = v;
      setStatus(v.final ? '結果が出たブロックです。チェックは実際に投票してくれた人（と、あなたの密告で失格した人）で始まります。' : 'これからのブロックです。金額は見積もりです。', 'ok');
    } catch (e) {
      setStatus(`読み込めませんでした: ${e.message}`, 'ng');
    } finally {
      busy = false;
      render();
    }
  }

  // ブロックの選択肢：抽選結果が出ている（はずの）いちばん新しいブロックから順に
  function fillBlocks() {
    const now = Date.now();
    const entryBlock = Math.min(MAX_BLOCK_NUM, Math.floor((now - START_MS) / BLOCK_MS));
    const sel = $('sBlock');
    sel.replaceChildren();
    for (let n = entryBlock; n >= 0; n--) {
      const label = now < entryEnd(n) ? `（応募中・${fmtTime(entryEnd(n) + 20 * 60000)}発表）` : now < chatEnd(n) ? '（これから・ゲーム中）' : '';
      const o = el('option', '', `ブロック${n}${label}`);
      o.value = String(n);
      sel.append(o);
    }
    // 最初は、グループ分けが出ていていちばん新しいブロック
    sel.value = String(Math.max(0, now < entryEnd(entryBlock) + 20 * 60000 ? entryBlock - 1 : entryBlock));
  }

  function init() {
    fillBlocks();
    $('sLoadBtn').addEventListener('click', load);
    $('sBlock').addEventListener('change', load);
    // タブを開いたときに一度だけ読む（ほかのタブを見ているときは読まない）
    const openTab = () => !view && !busy && load();
    document.querySelector('.tabs button[data-tab="sim"]').addEventListener('click', openTab);
    if (!$('tab-sim').hidden) openTab();
  }

  init();
})();
