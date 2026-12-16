// 「ブロック成績」タブ：参加したブロックの結果を、公開されている結果データ（r2.bitcoinu.org の JSON）から集める。
// ゲームのページは開かずに、ページが裏で読んでいるのと同じファイルを直接読む。
(() => {
  const R2 = 'https://r2.bitcoinu.org/';
  const SITE = 'https://bitcoinu.org';
  const CACHE_KEY = 'historyCache'; // { userId, blocks: { [n]: 記録 } }（結果が確定したブロックだけ保存）
  const USER_KEY = 'historyUserId';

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

  // 1つのブロックを読む。参加していなければ joined: false
  async function loadBlock(n, userId, summary) {
    const t = summary.timeline || {};
    const base = { block: n, start: t.chattingStart || 0, end: t.closeAt || 0, groupCount: (summary.groups || []).length };
    const g = (summary.groups || []).find((x) => (x.members || []).some((m) => String(m.userId) === userId));
    if (!g) return { ...base, joined: false, final: isFinal(summary) };
    const rec = { ...base, joined: true, group: g.group_id, status: g.status, url: `${SITE}/game?block=${n}&group=${g.group_id}` };
    if (g.status !== 'completed' || !g.detailKey) return { ...rec, final: false };
    const [detail, claims] = await Promise.all([getJson(g.detailKey), g.claimOverlayKey ? getJson(g.claimOverlayKey) : null]);
    if (!detail) return { ...rec, final: false };
    if (detail.gameSkipped) return { ...rec, skipped: true, final: true };
    const { members, names } = extractGroup(summary, g, detail, claims);
    return { ...rec, lang: detail.meta?.lang || '', members, names, final: true };
  }

  // 全グループの結果が出ていれば、もう変わらない（報酬の受け取り状況は別に読み直す）
  const isFinal = (summary) => (summary.groups || []).length > 0 && summary.groups.every((g) => g.status === 'completed');

  async function refreshClaims(rec, summary) {
    const g = (summary.groups || []).find((x) => x.group_id === rec.group);
    if (!g?.claimOverlayKey || !rec.members) return rec;
    const claims = await getJson(g.claimOverlayKey).catch(() => null);
    if (!claims) return rec;
    const claimOf = new Map((claims.claims || []).filter((c) => c.role === 'player').map((c) => [String(c.id), c.claimed]));
    return {
      ...rec,
      members: rec.members.map((m) => {
        const c = claimOf.get(m.uid);
        return { ...m, claimed: c ? 'yes' : c === 0 ? 'no' : m.claimed };
      }),
    };
  }

  async function loadAll({ fresh = false } = {}) {
    if (busy) return;
    const userId = normalizeUserId($('hUserId').value);
    if (!userId) return setStatus('ユーザーIDを入れてください（プロフィールのURL /user?id=… の数字）。', 'ng');
    $('hUserId').value = userId;
    await chrome.storage.local.set({ [USER_KEY]: userId });

    busy = true;
    renderButtons();
    try {
      const stored = (await chrome.storage.local.get(CACHE_KEY))[CACHE_KEY];
      const cache = !fresh && stored?.userId === userId ? stored : { userId, blocks: {} };
      const out = [];
      for (let n = 0; n < 10000; n++) {
        setStatus(`ブロック${n}を読んでいます…`);
        const summary = await getJson(`games/block${n}/summary.json`);
        if (!summary) break; // まだないブロック
        let rec = cache.blocks[n];
        if (rec) {
          if (rec.joined) rec = await refreshClaims(rec, summary);
        } else {
          rec = await loadBlock(n, userId, summary);
        }
        if (rec.final) cache.blocks[n] = rec;
        out.push(rec);
      }
      await chrome.storage.local.set({ [CACHE_KEY]: { ...cache, savedAt: Date.now() } });
      records = out;
      const joined = out.filter((r) => r.joined).length;
      setStatus(out.length ? `ブロック0〜${out.length - 1}を読みました（参加 ${joined}ブロック）。` : 'ブロックが見つかりませんでした。', 'ok');
    } catch (e) {
      setStatus(`読み込めませんでした: ${e.message}`, 'ng');
    } finally {
      busy = false;
      render();
    }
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

  function render() {
    renderButtons();
    const userId = normalizeUserId($('hUserId').value);
    const list = $('hList');
    list.replaceChildren();

    const mine = records.filter((r) => r.members).map((r) => ({ rec: r, me: r.members.find((m) => m.uid === userId) })).filter((x) => x.me);
    $('hSummary').hidden = !mine.length;
    if (mine.length) {
      const sum = (f) => mine.reduce((a, x) => a + f(x.me), 0);
      $('hSumBlocks').textContent = `${mine.length}ブロック`;
      $('hSumReward').textContent = `${fmtNum(sum((m) => m.reward))} COINU`;
      $('hSumUnclaimed').textContent = `${fmtNum(mine.filter((x) => x.me.claimed === 'no').reduce((a, x) => a + x.me.reward, 0))} COINU`;
      $('hSumPoints').textContent = `合計 ${fmtNum(sum((m) => m.totalPoints))}（平均 ${fmtNum(sum((m) => m.totalPoints) / mine.length, 1)}）`;
      $('hSumRank').textContent = `平均 ${fmtNum(sum((m) => m.rank) / mine.length, 1)}位・1位 ${mine.filter((x) => x.me.rank === 1).length}回`;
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
      nameTd.append(a);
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

    const rows = records.slice().reverse().filter((r) => cb.checked || r.joined);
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

  function blockRows(rec, userId) {
    const tr = el('tr', 'hrow');
    tr.append(el('td', 'hblockno', String(rec.block)), el('td', 'muted', fmtShortDate(rec.start)));
    const note = (text) => {
      const td = el('td', 'muted', text);
      td.colSpan = COLS.length - 2;
      tr.append(td);
      return [tr];
    };
    if (!rec.joined) {
      tr.classList.add('off');
      return note('参加なし');
    }
    if (rec.skipped) return note('ゲームなし');
    if (!rec.members) return note(`結果待ち（${rec.status || '進行中'}）`);
    const me = rec.members.find((m) => m.uid === userId);
    if (!me) return note('—');

    const rank = el('td', 'num');
    rank.append(el('span', `hrank${me.rank === 1 ? ' top' : ''}`, String(me.rank)), el('span', 'muted', `/${rec.members.length}`));
    const claimed = el('td', `hclaim ${me.claimed}`, me.claimed === 'yes' ? '済' : me.claimed === 'no' ? '未' : '');
    tr.append(
      rank,
      el('td', 'num', String(me.totalPoints)),
      el('td', 'num', fmtNum(me.reward)),
      claimed,
      el('td', 'num', fmtNum(me.chars)),
      el('td', 'num', String(me.rallies)),
      el('td', 'num', me.votedBy.length ? String(me.votedBy.length) : '·'),
      el('td', `num${me.reportedBy.length ? ' warn' : ''}`, me.reportedBy.length ? String(me.reportedBy.length) : '·')
    );
    if (me.disqualified) tr.classList.add('dq');

    // 詳しい内容（開いたときだけ見える行）
    const detailTr = el('tr', 'hdetail');
    const td = el('td');
    td.colSpan = COLS.length;
    td.append(blockDetail(rec, me, userId));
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

  function blockDetail(rec, me, userId) {
    const box = el('div', 'hdetail-box');
    const dl = el('dl', 'facts hfacts');
    const row = (k, v) => dl.append(el('dt', '', k), el('dd', '', v));
    row('グループ', `${rec.group}（${fmtDate(rec.start)}）`);
    row('採掘ポイント', `${me.totalPoints}（ロック ${me.lockPoints}・投票 ${me.votePoints >= 0 ? '+' : ''}${me.votePoints}・密告 ${me.reportPoints || '-'}）`);
    row('COINU報酬', `${fmtNum(me.reward)} COINU${me.claimed === 'yes' ? '（受取済み）' : me.claimed === 'no' ? '（未受取）' : ''}`);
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
      tr.append(
        el('td', '', `#${m.rank}`),
        el('td', '', m.name),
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
  const claimText = (c) => (c === 'yes' ? '受取済み' : c === 'no' ? '未受取' : '');

  // 自分の成績（1ブロック1行）
  function csvMine() {
    const userId = normalizeUserId($('hUserId').value);
    const rows = [
      ['ブロック', 'グループ', 'チャット開始', '人数', '順位', '文字数', '会話回数', '投票先', '投票された数', '投票してくれた人', '密告先', '密告された数', '密告した人',
        'ロック中のETH', 'ロックしてくれた人', 'ロックポイント', '投票ポイント', '密告ポイント', '採掘ポイント', 'COINU報酬', '報酬', '失格', 'ゲームURL'],
    ];
    for (const rec of records) {
      const me = rec.members?.find((m) => m.uid === userId);
      if (!me) continue;
      rows.push([
        rec.block, rec.group, fmtDate(rec.start), rec.members.length, me.rank, me.chars, me.rallies,
        me.voteTo ? rec.names?.[me.voteTo] || me.voteTo : '', me.votedBy.length, nameList(rec, me.votedBy).join(' / '),
        nameList(rec, me.reportTo).join(' / '), me.reportedBy.length, nameList(rec, me.reportedBy).join(' / '),
        me.lockEth, me.lockers.join(' / '), me.lockPoints, me.votePoints, me.reportPoints, me.totalPoints, me.reward,
        claimText(me.claimed), me.disqualified ? me.disqualifyReason || 'あり' : '', rec.url,
      ]);
    }
    download(`coinu_自分の成績_${stamp()}.csv`, csv(rows));
  }

  // 参加したグループの全員（1人1行。投票先・密告先で「誰が誰に」が分かる）
  function csvAll() {
    const userId = normalizeUserId($('hUserId').value);
    const rows = [
      ['ブロック', 'グループ', '名前', 'ユーザーID', '自分', '順位', '文字数', '会話回数', '投票先', '投票先ID', '投票された数', '投票してくれた人',
        '密告先', '密告先ID', '密告された数', '密告した人', 'ロック中のETH', 'ロックポイント', '投票ポイント', '密告ポイント', '採掘ポイント', 'COINU報酬', '報酬', '失格'],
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
    $('hUserId').addEventListener('keydown', (e) => e.key === 'Enter' && loadAll());
    $('hCsvMineBtn').addEventListener('click', csvMine);
    $('hCsvAllBtn').addEventListener('click', csvAll);
    $('hCsvPeopleBtn').addEventListener('click', csvPeople);
    render();
  }

  init();
})();
