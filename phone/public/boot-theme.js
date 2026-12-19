/* 首屏防闪：样式生效前，按已保存的外观给根节点打上主题属性。
 * React 首帧会用同样的值再设一遍；这里只管「页面刚出现」到「应用脚本跑起来」之间的空档。
 * 默认是强制浅色，而首屏没有主题属性时会跟随系统深色，深色系统手机就会先深后浅闪一下。
 *
 * 约束：
 * - 必须是外置文件：APK 外壳的 CSP 是 script-src 'self'，内联脚本会被拦。
 * - 默认值须与 src/core/settings.ts 的 DEFAULT_APPEARANCE 一致，存储键须与 SETTINGS_KEY 一致
 *   （tests/v13-craft.test.mjs 对账）。
 * - 改动本文件内容时同步递增 index.html 里的 ?v=：外壳对非入口文件是 immutable 长缓存。
 */
(function () {
  var root = document.documentElement;
  var theme = 'sand';
  var scheme = 'light';
  try {
    var saved = JSON.parse(localStorage.getItem('polaris-phone.settings.v1') || '{}').appearance || {};
    if (['aurora', 'obsidian', 'sand', 'forest'].indexOf(saved.theme) >= 0) theme = saved.theme;
    if (['system', 'light', 'dark'].indexOf(saved.scheme) >= 0) scheme = saved.scheme;
  } catch (e) {
    /* 存储读不了或已损坏：按默认外观显示 */
  }
  root.dataset.theme = theme;
  root.dataset.scheme = scheme;
})();
