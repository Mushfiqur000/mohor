// Runs in <head> before first paint (tiny, classic script): applies the saved
// theme and language, and reserves room for the announcement bar so the page
// does not jump when the header is drawn.
(function () {
  var root = document.documentElement;
  root.classList.add('js');
  var themeColor = document.querySelector('meta[name="theme-color"]');
  var dark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  try {
    var theme = localStorage.getItem('mohor:theme') || localStorage.getItem('mohor_theme');
    if (theme === 'dark' || theme === 'light') root.setAttribute('data-theme', theme);
    dark = theme === 'dark' || (!theme && dark);
    var lang = localStorage.getItem('mohor:lang') || localStorage.getItem('mohor_lang');
    if (lang === 'bn') root.lang = 'bn';
    var cached = JSON.parse(localStorage.getItem('mohor:settings:v3') || 'null');
    var s = cached && cached.data;
    if (s) {
      var ended = s.saleEndTime && Date.parse(s.saleEndTime) < Date.now();
      var text = s.saleActive && s.bannerText ? s.bannerText : s.announcement;
      if (text && !(s.saleActive && ended)) root.classList.add('has-announce');
    }
  } catch (e) { /* storage blocked */ }
  if (themeColor) themeColor.setAttribute('content', dark ? '#151515' : '#ffffff');
})();
