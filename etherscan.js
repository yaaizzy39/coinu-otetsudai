// Etherscan の「Write Contract」画面（iframe: etherscan.io/writecontract/index?...&a=<TokenMining>）に、
// サイドパネルの「まとめ請求」で作った値を入力する。
// - 入力はユーザーがこの枠の「入力する」を押したときだけ行う
// - Write ボタンは押さない。ウォレットの接続も、署名もしない
(() => {
  const TOKEN_MINING = '0x65e28cd031a63dfeb4acd9f921938afb6fabfc2c';
  const FILL_KEY = 'etherscanFill';
  const MAX_AGE_MS = 6 * 60 * 60 * 1000; // 古い入力データは使わない（請求済みの状態が変わるため）

  const params = new URLSearchParams(location.search);
  if ((params.get('a') || '').toLowerCase() !== TOKEN_MINING) return;

  // ---------- Etherscan のフォームの操作 ----------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function setValue(input, value) {
    input.focus();
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    input.blur(); // Etherscan は focusout で入力を検査する
  }

  // 行の数を n に合わせる（足りなければ「Add」、多ければ末尾の行の「削除」）
  async function resizeRows(rowsEl, n, addBtn, removeSelector) {
    for (let guard = 0; rowsEl.children.length < n && guard < 500; guard++) {
      addBtn.click();
      await sleep(0);
    }
    for (let guard = 0; rowsEl.children.length > n && guard < 500; guard++) {
      const last = rowsEl.lastElementChild;
      const btn = last.querySelector(removeSelector);
      if (btn) btn.click();
      else last.remove();
      await sleep(0);
    }
    if (rowsEl.children.length !== n) throw new Error(`行の数を ${n} にできませんでした`);
  }

  // tuple[] の欄（例: items, cs）
  async function fillTupleArray(root, rows) {
    const rowsEl = root.querySelector(':scope > .js-ta-rows');
    const addBtn = root.querySelector(':scope > div > .js-tuple-row-add');
    if (!rowsEl || !addBtn) throw new Error('tuple[] の欄の形が想定と違います');
    await resizeRows(rowsEl, rows.length, addBtn, ':scope > div > .js-tuple-row-remove');
    for (let i = 0; i < rows.length; i++) await fillTupleCard(rowsEl.children[i], rows[i]);
  }

  // 1つの tuple（構造体）のカード
  async function fillTupleCard(card, values) {
    const uid = card.getAttribute('data-card-uid');
    const fields = [...card.querySelectorAll(`[data-owner="${uid}"]`)];
    if (fields.length !== values.length) throw new Error(`構造体の項目数が違います（${fields.length} と ${values.length}）`);
    for (const f of fields) {
      const idx = Number(f.getAttribute('data-comp-idx'));
      const role = f.getAttribute('data-role');
      const v = values[idx];
      if (role === 'leaf') {
        setValue(f.querySelector('.js-struct-input'), v);
      } else if (role === 'array') {
        const rowsEl = f.querySelector('.js-arr-rows');
        const addBtn = f.querySelector(':scope > div > .js-struct-arr-add');
        await resizeRows(rowsEl, v.length, addBtn, '.js-arr-remove');
        [...rowsEl.querySelectorAll('.js-arr-input')].forEach((inp, k) => setValue(inp, v[k]));
      } else {
        throw new Error(`未対応の項目です（${role}）`);
      }
    }
  }

  // T[][] の欄（例: proofs, myLockIds）
  async function fillMd(group, values) {
    const rowsEl = group.querySelector(':scope > .js-md-rows');
    const addBtn = group.querySelector(':scope > div > .js-md-add');
    if (!rowsEl || !addBtn) throw new Error('配列の欄の形が想定と違います');
    await resizeRows(rowsEl, values.length, addBtn, ':scope > .js-md-remove');
    for (let i = 0; i < values.length; i++) {
      const holder = rowsEl.children[i].firstElementChild;
      const inner = holder.querySelector(':scope > .js-md-group');
      if (Array.isArray(values[i])) {
        if (!inner) throw new Error('配列の入れ子の形が想定と違います');
        await fillMd(inner, values[i]);
      } else {
        setValue(holder.querySelector('.js-md-input'), values[i]);
      }
    }
  }

  // ---------- 入力した値の読み直し（Etherscan が送るのと同じ場所から） ----------
  function readTupleCard(card) {
    const uid = card.getAttribute('data-card-uid');
    const out = [];
    for (const f of card.querySelectorAll(`[data-owner="${uid}"]`)) {
      const idx = Number(f.getAttribute('data-comp-idx'));
      if (f.getAttribute('data-role') === 'leaf') out[idx] = f.querySelector('.js-struct-input').value.trim();
      else out[idx] = [...f.querySelectorAll('.js-arr-input')].map((i) => i.value.trim());
    }
    return out;
  }
  function readMd(group) {
    const rowsEl = group.querySelector(':scope > .js-md-rows');
    return [...rowsEl.children].map((row) => {
      const holder = row.firstElementChild;
      const inner = holder.querySelector(':scope > .js-md-group');
      return inner ? readMd(inner) : holder.querySelector('.js-md-input').value.trim();
    });
  }
  function readRoot(root) {
    if (root.getAttribute('data-role') === 'tuple-array') {
      return [...root.querySelector(':scope > .js-ta-rows').children].map(readTupleCard);
    }
    return readMd(root);
  }
  const norm = (v) => (Array.isArray(v) ? v.map(norm) : String(v).toLowerCase());

  // ---------- 関数の欄を探して入力 ----------
  // 入力できる関数と、その引数の形（Etherscan の入力欄の data-type / data-ktypes）
  const SHAPES = {
    claimBatch: [
      ['tuple[]', 'uint256,string,address,uint256'],
      ['bytes32[][]', ''],
    ],
    claimLockRewardBatch: [
      ['tuple[]', 'uint256,uint256,string,uint256,uint256[],uint256'],
      ['uint256[][]', ''],
      ['bytes32[][]', ''],
    ],
  };

  // タプルを含む関数は write0('claimBatch', 'input_9') のように名前だけになる
  function findFunction(fn) {
    for (const btn of document.querySelectorAll('button.write-btn')) {
      const m = (btn.getAttribute('onclick') || '').match(/write0\('([^']+)',\s*'([^']+)'/);
      if (m && (m[1] === fn || m[1].startsWith(`${fn}(`))) return { inputId: m[2], button: btn };
    }
    return null;
  }

  async function fillFunction(tx) {
    const shape = SHAPES[tx.fn];
    if (!shape) throw new Error(`${tx.fn} には対応していません`);
    const found = findFunction(tx.fn);
    if (!found) throw new Error(`${tx.fn} の欄が見つかりません。Write Contract の画面か確かめてください`);
    const carriers = [...document.querySelectorAll(`span.js-struct-carriers[data-for-name="${found.inputId}"]`)];
    const gotShape = carriers.map((c) => [c.getAttribute('data-type'), c.getAttribute('data-ktypes') || '']);
    if (JSON.stringify(gotShape) !== JSON.stringify(shape) || tx.args.length !== shape.length) {
      throw new Error(`${tx.fn} の入力欄の形が想定と違います（${JSON.stringify(gotShape)}）`);
    }
    const roots = carriers.map((c) => document.getElementById(c.getAttribute('data-struct-root')));
    if (roots.some((r) => !r)) throw new Error(`${tx.fn} の入力欄が見つかりません`);

    // 関数の欄を開く
    const counter = found.inputId.split('_')[1];
    const header = document.querySelector(`button.accordion-button[data-bs-target="#writeFunction${counter}"]`);
    if (header && header.classList.contains('collapsed')) {
      header.click();
      await sleep(300);
    }

    for (let i = 0; i < roots.length; i++) {
      const role = roots[i].getAttribute('data-role');
      if (role === 'tuple-array') await fillTupleArray(roots[i], tx.args[i]);
      else if (role === 'md') await fillMd(roots[i], tx.args[i]);
      else throw new Error(`未対応の入力欄です（${role}）`);
    }

    // 読み直して、入れたかった値と一致するか確かめる
    const got = JSON.stringify(norm(roots.map(readRoot)));
    const want = JSON.stringify(norm(tx.args));
    if (got !== want) throw new Error('入力した値を読み直したところ、一致しませんでした。手で確かめてください');

    header?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    return found;
  }

  // ---------- 案内の枠 ----------
  let box = null;

  function el(tag, attrs = {}, text) {
    const e = document.createElement(tag);
    Object.assign(e, attrs);
    if (text != null) e.textContent = text;
    return e;
  }

  function render(fill) {
    box?.remove();
    box = null;
    if (!fill || !Array.isArray(fill.txs) || !fill.txs.length) return;
    const age = Date.now() - (fill.createdAt || 0);

    box = el('div');
    box.style.cssText =
      'margin:8px 0 12px;padding:12px 14px;border:2px solid #f0a020;border-radius:8px;background:#fff8e8;color:#222;font-size:13px;line-height:1.6';
    box.append(el('div', { style: 'font-weight:bold;margin-bottom:4px' }, 'COINU まとめ請求（拡張機能）'));

    if (age > MAX_AGE_MS) {
      box.append(el('div', {}, '入力データが古くなっています。サイドパネルの「まとめ請求」で調べ直してください。'));
      insertBox();
      return;
    }

    box.append(
      el(
        'div',
        {},
        '「入力する」を押すと、下の関数の欄に値を入れます。入れた内容を確かめてから、Connect Wallet → Write を押してください（この拡張は Write を押しません）。'
      )
    );

    for (const tx of fill.txs) {
      const row = el('div', { style: 'margin-top:8px;padding-top:8px;border-top:1px dashed #e0c080' });
      row.append(el('div', { style: 'font-weight:bold' }, `${tx.fn} — ${tx.title}`));
      if (tx.summary) for (const line of tx.summary) row.append(el('div', { style: 'color:#555' }, line));
      const btn = el('button', { type: 'button', className: 'btn btn-sm btn-primary', style: 'margin-top:4px' }, '入力する');
      const msg = el('span', { style: 'margin-left:8px' });
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        msg.style.color = '#555';
        msg.textContent = '入力しています…';
        try {
          await fillFunction(tx);
          msg.style.color = '#0a7a2f';
          msg.textContent = `入力しました。${tx.fn} の欄で内容を確かめてから Write を押してください。`;
        } catch (e) {
          msg.style.color = '#c0392b';
          msg.textContent = `入力できませんでした: ${e.message}`;
        } finally {
          btn.disabled = false;
        }
      });
      row.append(btn, msg);
      box.append(row);
    }
    insertBox();
  }

  function insertBox() {
    // 関数一覧の上（見出しの直後）に置く。見つからなければ本文の先頭
    const first = document.querySelector('.accordion');
    if (first?.parentElement) first.parentElement.insertBefore(box, first);
    else document.body.prepend(box);
  }

  async function load() {
    const fill = (await chrome.storage.local.get(FILL_KEY))[FILL_KEY];
    render(fill);
  }

  // フォームは読み込み後にスクリプトで作られるので、関数の欄ができるまで待つ
  (async () => {
    for (let i = 0; i < 60 && !document.querySelector('button.write-btn'); i++) await sleep(500);
    await load();
  })();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[FILL_KEY] && document.querySelector('button.write-btn')) load();
  });
})();
