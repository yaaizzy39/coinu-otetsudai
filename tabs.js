// サイドパネルのタブの切り替え。前回開いていたタブを覚えておく（なければ先頭のタブ）
(() => {
  const buttons = [...document.querySelectorAll('.tabs button')];
  const TABS = buttons.map((b) => b.dataset.tab);

  function showTab(name) {
    if (!TABS.includes(name)) name = TABS[0];
    for (const b of buttons) b.classList.toggle('active', b.dataset.tab === name);
    for (const t of TABS) document.getElementById(`tab-${t}`).hidden = t !== name;
    localStorage.setItem('coinuTab', name);
  }

  for (const b of buttons) b.addEventListener('click', () => showTab(b.dataset.tab));
  showTab(localStorage.getItem('coinuTab'));
})();
