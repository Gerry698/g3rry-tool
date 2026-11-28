// Small DOM and language helpers shared by every tool. No framework: elements are built with h() and text comes from
// the string table in strings.js, in Chinese or English.
import STRINGS from './strings.js';

let lang = (() => {
  const asked = new URLSearchParams(location.search).get('lang');
  let saved = null;
  try { saved = localStorage.getItem('lang'); } catch { /* storage may be unavailable */ }
  const pick = asked || saved || (navigator.language || 'en');
  return pick.toLowerCase().startsWith('zh') ? 'zh' : 'en';
})();
const listeners = new Set();
export const language = () => lang;
export function setLanguage(next) {
  lang = next;
  try { localStorage.setItem('lang', next); } catch { /* ignore */ }
  document.documentElement.lang = next === 'zh' ? 'zh-CN' : 'en';
  translate(document);
  for (const listener of listeners) listener(next);
}
export const onLanguage = listener => { listeners.add(listener); return () => listeners.delete(listener); };

// t('key', { n: 3 }) -> the string in the current language, with {n} filled in.
export function t(key, values) {
  const entry = STRINGS[key];
  let text = entry ? entry[lang === 'zh' ? 0 : 1] : key;
  if (values) for (const [name, value] of Object.entries(values)) text = text.replaceAll('{' + name + '}', value);
  return text;
}
export function translate(root) {
  for (const node of root.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
  for (const node of root.querySelectorAll('[data-i18n-title]')) node.title = t(node.dataset.i18nTitle);
}

// h('div', { class: 'card', onclick }, child, 'text', ...). `i18n: key` makes the text follow the language.
export function h(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'i18n') { node.dataset.i18n = value; node.textContent = t(value); }
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node && key !== 'list') node[key] = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) if (child != null && child !== false) node.append(child);
  return node;
}

// node.append() that skips null and false, so optional children can be written inline.
export function put(node, ...children) { node.append(...children.flat(Infinity).filter(child => child != null && child !== false)); return node; }

// Numbers as people say them: two or three significant figures, no false precision.
export function metres(value) {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs >= 10000) return (value / 1000).toFixed(0) + ' km';
  if (abs >= 1000) return (value / 1000).toFixed(1) + ' km';
  if (abs >= 100) return (Math.round(value / 10) * 10).toFixed(0) + ' m';
  if (abs >= 10) return value.toFixed(0) + ' m';
  if (abs >= 1) return value.toFixed(1) + ' m';
  return (value * 100).toFixed(0) + ' cm';
}
export const bytes = n => n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n >= 1024 ? (n / 1024).toFixed(0) + ' KB' : n + ' B';

// Hands a file to the visitor. The blob URL lives only in this tab.
export function download(blob, name) {
  const url = URL.createObjectURL(blob), link = h('a', { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
export const baseName = name => name.replace(/\.[^.]+$/, '');
export const debounce = (fn, ms) => { let timer; return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); }; };
