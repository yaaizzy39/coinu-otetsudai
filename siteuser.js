// COINU にログインしている自分のユーザーIDを読み取る（「ブロック成績」「まとめ請求」タブで使う）。
// サイトはログイン中のユーザーIDを bitcoinu.org の localStorage（userId）に保存している。
// 開いている bitcoinu.org のタブから読み、なければマイページを裏のタブで開いて読み、すぐ閉じる。
const SITEUSER = (() => {
  const MYPAGE_URL = 'https://bitcoinu.org/mypage';
  const LOAD_TIMEOUT = 20000;

  async function readTab(tabId) {
    try {
      const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: () => localStorage.getItem('userId') });
      const v = String(r?.result || '').trim();
      return /^\d+$/.test(v) ? v : '';
    } catch {
      return ''; // 読み込み中・エラーページなど
    }
  }

  function waitLoaded(tabId) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      };
      const onUpdated = (id, info) => id === tabId && info.status === 'complete' && done();
      const timer = setTimeout(done, LOAD_TIMEOUT);
      chrome.tabs.onUpdated.addListener(onUpdated);
      chrome.tabs.get(tabId).then((t) => t.status === 'complete' && done(), done);
    });
  }

  // 見つからなければ ''（このブラウザでログインしていない）
  async function read() {
    for (const t of await chrome.tabs.query({ url: 'https://bitcoinu.org/*' })) {
      const v = await readTab(t.id);
      if (v) return v;
    }
    const tab = await chrome.tabs.create({ url: MYPAGE_URL, active: false });
    try {
      await waitLoaded(tab.id);
      return await readTab(tab.id);
    } finally {
      chrome.tabs.remove(tab.id).catch(() => {});
    }
  }

  return { read };
})();
