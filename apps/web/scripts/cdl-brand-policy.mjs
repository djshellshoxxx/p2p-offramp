/**
 * Owner-requested CDL navigation. This is a validation exception for one authored
 * footer element, not a general URL allowlist or an HTML sanitizer.
 * The inline mark has no scripts, event attributes, links or external resources.
 */
export const CDL_HOME_URL = "https://djshellshoxxx.github.io/circuitdriftlabs/";
export const CDL_HOME_LINK = "<a class=\"cdl-home\" href=\"https://djshellshoxxx.github.io/circuitdriftlabs/\" rel=\"noopener noreferrer\" referrerpolicy=\"no-referrer\"><svg aria-hidden=\"true\" width=\"32\" height=\"32\" xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 48 48\" fill=\"none\">\n<rect x=\"2\" y=\"2\" width=\"44\" height=\"44\" rx=\"5\" fill=\"#0B1119\" stroke=\"#35485C\"/>\n<path d=\"M8 30h8l5-15 7 21 5-12h7\" stroke=\"#607A96\" stroke-width=\"2.4\" stroke-linejoin=\"round\" stroke-linecap=\"round\"/>\n<circle cx=\"9\" cy=\"30\" r=\"2\" fill=\"#A8B2BC\"/><circle cx=\"40\" cy=\"24\" r=\"2\" fill=\"#A8B2BC\"/>\n<path d=\"M2 13 13 2\" stroke=\"#27394D\" stroke-width=\"2\"/>\n</svg><span>Circuit Drift Labs</span></a>";
const RAW_TEXT = new Set(['script', 'style', 'title', 'textarea', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext']);
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const FOOTER_CONTEXTS = new Set(['footer', 'footer/p', 'html/body/footer', 'html/body/footer/p']);

const SPACE = /[\t\n\f\r ]/;

/** Stop the exception scan at malformed authored tags rather than guessing context. */
function readAuthoredTag(html, start) {
  const head = /^<(\/?)([a-z][a-z0-9:-]*)(?=[\t\n\f\r />])/i.exec(html.slice(start));
  if (!head) return null;
  const closing = head[1] === '/', name = head[2].toLowerCase();
  let cursor = start + head[0].length;
  while (cursor < html.length) {
    const beforeSpace = cursor;
    while (SPACE.test(html[cursor] ?? '')) cursor++;
    if (html[cursor] === '>') return { end: cursor + 1, name, closing, selfClosing: false };
    if (html.startsWith('/>', cursor)) return { end: cursor + 2, name, closing, selfClosing: true };
    if (closing || cursor === beforeSpace) return null;
    const attribute = /^[a-z_:][a-z0-9_.:-]*/i.exec(html.slice(cursor));
    if (!attribute) return null;
    cursor += attribute[0].length;
    const afterName = cursor;
    while (SPACE.test(html[cursor] ?? '')) cursor++;
    if (html[cursor] !== '=') { cursor = afterName; continue; }
    cursor++;
    while (SPACE.test(html[cursor] ?? '')) cursor++;
    const quote = html[cursor];
    if (quote === '"' || quote === "'") {
      const end = html.indexOf(quote, cursor + 1);
      if (end < 0) return null;
      cursor = end + 1;
    } else {
      const value = /^[^\t\n\f\r "'\x60=<>]+/.exec(html.slice(cursor));
      if (!value) return null;
      cursor += value[0].length;
    }
  }
  return null;
}


/**
 * Mask one exact element in the authored document footer (optionally in a p).
 * This deliberately requires balanced authored tags, ordinary comments and a
 * direct body/footer path. Malformed or browser-dependent contexts fail closed.
 */
export function maskTrustedCdlHomeLink(html) {
  let out = '', cursor = 0, accepted = false;
  const stack = [];
  while (cursor < html.length) {
    const start = html.indexOf('<', cursor);
    if (start < 0) return out + html.slice(cursor);
    out += html.slice(cursor, start);
    if (html.startsWith('<!--', start)) {
      const close = html.indexOf('-->', start + 4);
      if (close < 0) return out + html.slice(start);
      const comment = html.slice(start + 4, close);
      if (comment.startsWith('>') || comment.startsWith('->') || comment.includes('--')) return out + html.slice(start);
      cursor = close + 3;
      out += html.slice(start, cursor);
      continue;
    }
    const context = stack.join('/');
    if (!accepted && FOOTER_CONTEXTS.has(context) && html.startsWith(CDL_HOME_LINK, start)) {
      accepted = true;
      cursor = start + CDL_HOME_LINK.length;
      continue;
    }
    const doctype = /^<!doctype[\t\n\f\r ]+html[\t\n\f\r ]*>/i.exec(html.slice(start));
    if (doctype) {
      out += doctype[0]; cursor = start + doctype[0].length;
      continue;
    }
    const tag = readAuthoredTag(html, start);
    if (!tag) return out + html.slice(start);
    out += html.slice(start, tag.end);
    cursor = tag.end;
    const { closing, name, selfClosing } = tag;
    if (closing) {
      if (selfClosing || stack.at(-1) !== name) return out + html.slice(cursor);
      stack.pop();
    } else if (selfClosing && !VOID.has(name)) {
      return out + html.slice(cursor);
    } else if (!VOID.has(name)) {
      stack.push(name);
    }
    if (!closing && RAW_TEXT.has(name)) {
      if (name === 'plaintext' || name === 'noscript' && stack.includes('footer')) return out + html.slice(cursor);
      const closePattern = new RegExp('</' + name + '(?=[\\t\\n\\f\\r />])', 'ig');
      closePattern.lastIndex = cursor;
      const close = closePattern.exec(html);
      if (!close) return out + html.slice(cursor);
      if (name === 'noscript' && html.slice(cursor, close.index).includes('<')) return out + html.slice(cursor);
      out += html.slice(cursor, close.index);
      cursor = close.index;
    }
  }
  return out;
}
