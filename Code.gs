/**
 * SpecStream for Google Sheets: live web search, page text and public data lists as formulas.
 *
 *   =SPECSTREAM_SEARCH("best crm for startups")            ranked results: title, URL, snippet, published
 *   =SPECSTREAM_ANSWER("When did the EU AI Act apply?")    the direct answer, when the pages give one
 *   =SPECSTREAM_EXTRACT("https://example.com/page")        the page's main text as Markdown
 *   =SPECSTREAM_LISTS("bank failures texas")               public data lists by words (no key)
 *   =SPECSTREAM_SAMPLE("/data/bank-failures/state/texas")  a list's 10 newest rows (no key)
 *
 * Paste this file in Extensions > Apps Script, save, reload the sheet, then SpecStream > Set API key.
 * Search is $1 per 1,000 on the fast tier; a page read is $0.80 per 1,000. Results are kept for
 * 6 hours, so reopening or recalculating the sheet reuses them instead of calling again.
 * https://github.com/specstream/google-sheets-apps-script-specstream  (MIT)
 */

var SPECSTREAM_API = 'https://api.specstream.ai';
var SPECSTREAM_CACHE_SECONDS = 21600;
var SPECSTREAM_CELL_LIMIT = 50000;
var SPECSTREAM_NO_KEY = 'Set your key: SpecStream > Set API key. Create one under Agents & API at https://specstream.ai/workspace ($2 of free credit, no card).';

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('SpecStream')
    .addItem('Set API key', 'specstreamSetKey')
    .addItem('Import a data list sample', 'specstreamImportSample')
    .addItem('Find data lists', 'specstreamFindLists')
    .addToUi();
}

function specstreamSetKey() {
  var ui = SpreadsheetApp.getUi();
  var reply = ui.prompt('SpecStream API key', 'Paste a key from Agents & API at specstream.ai/workspace. It is saved in your user properties; formulas in this sheet use the key of the sheet owner.', ui.ButtonSet.OK_CANCEL);
  if (reply.getSelectedButton() !== ui.Button.OK) return;
  var key = reply.getResponseText().trim();
  PropertiesService.getUserProperties().setProperty('SPECSTREAM_API_KEY', key);
  ui.alert(key ? 'Key saved.' : 'Key removed.');
}

// Formulas (custom functions) can read only getUserProperties(), and Google gives them the
// spreadsheet owner's, so every formula in the sheet runs on the key the owner saved.
function specstreamKey_() {
  return (PropertiesService.getUserProperties().getProperty('SPECSTREAM_API_KEY') || '').trim();
}

function specstreamQuery_(params) {
  return Object.keys(params).filter(function (k) { return params[k] !== '' && params[k] != null; })
    .map(function (k) { return encodeURIComponent(k) + '=' + encodeURIComponent(params[k]); }).join('&');
}

function specstreamCall_(method, path, params, body, needsKey) {
  var key = needsKey ? specstreamKey_() : '';
  if (needsKey && !key) throw new Error(SPECSTREAM_NO_KEY);
  var url = SPECSTREAM_API + path + (params ? '?' + specstreamQuery_(params) : '');
  var cacheKey = 'ss:' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, method + url + JSON.stringify(body || null)));
  var cache = CacheService.getScriptCache();
  var hit = cache.get(cacheKey);
  if (hit) return JSON.parse(hit);
  var options = { method: method.toLowerCase(), muteHttpExceptions: true, headers: { Accept: 'application/json' } };
  if (key) options.headers.Authorization = 'Bearer ' + key;
  if (body) { options.contentType = 'application/json'; options.payload = JSON.stringify(body); }
  var response = UrlFetchApp.fetch(url, options);
  var code = response.getResponseCode();
  var text = response.getContentText();
  if (code !== 200) {
    if (code === 401 && needsKey) throw new Error('SpecStream did not accept this key. ' + SPECSTREAM_NO_KEY);
    if (code === 429) throw new Error('Too many calls from here for now. Try again within the hour.');
    var message = text.slice(0, 300);
    try {
      var parsed = JSON.parse(text);
      var error = parsed.error;
      message = (error && typeof error === 'object' ? error.message : error) || parsed.detail || message;
    } catch (e) {}
    throw new Error('SpecStream answered HTTP ' + code + ': ' + message);
  }
  if (text.length < 90000) cache.put(cacheKey, text, SPECSTREAM_CACHE_SECONDS);
  return JSON.parse(text);
}

function specstreamText_(value) {
  return value == null ? '' : String(value);
}

/**
 * Searches the live web and returns ranked results: title, URL, snippet and published date.
 *
 * @param {string} query The question or keywords.
 * @param {number} [results] How many results, 1 to 20 (default 10).
 * @return A table with a header row.
 * @customfunction
 */
function SPECSTREAM_SEARCH(query, results) {
  if (!query) return 'Give a query.';
  var num = Math.max(1, Math.min(Number(results) || 10, 20));
  var data = specstreamCall_('GET', '/v1/web-search', { q: query, num: num, speed: 'fast' }, null, true).data || {};
  var rows = [['Title', 'URL', 'Snippet', 'Published']];
  (data.sources || []).forEach(function (s) {
    rows.push([specstreamText_(s.title), specstreamText_(s.url), specstreamText_(s.snippet), specstreamText_(s.published)]);
  });
  return rows.length > 1 ? rows : 'No results.';
}

/**
 * The direct answer to a question when the live pages give one, with the page it was read from.
 *
 * @param {string} question The question.
 * @return The answer and its source page, side by side.
 * @customfunction
 */
function SPECSTREAM_ANSWER(question) {
  if (!question) return 'Give a question.';
  var data = specstreamCall_('GET', '/v1/web-search', { q: question, num: 5, speed: 'fast' }, null, true).data || {};
  var answer = data.answer || {};
  if (answer.value) return [[answer.value, specstreamText_(answer.page)]];
  var top = (data.sources || [])[0];
  return top ? [['No direct answer; top result', specstreamText_(top.url)]] : 'No results.';
}

/**
 * The main text of a web page, PDF or Office file as Markdown.
 *
 * @param {string} url The page's full URL.
 * @param {number} [max_chars] Most characters kept (default and limit 50,000, the size of a cell).
 * @return The text.
 * @customfunction
 */
function SPECSTREAM_EXTRACT(url, max_chars) {
  if (!/^https?:\/\//.test(String(url || ''))) return 'Give a full URL starting with http:// or https://.';
  var data = specstreamCall_('POST', '/v1/extract', null, { urls: [String(url)], format: 'markdown' }, true).data || {};
  var page = (data.results || [])[0] || {};
  if (page.status !== 'ok') return 'Could not read the page: ' + (page.reason || page.status || 'no text');
  var limit = Math.min(Number(max_chars) || SPECSTREAM_CELL_LIMIT, SPECSTREAM_CELL_LIMIT);
  return specstreamText_(page.text).slice(0, limit);
}

/**
 * Finds SpecStream's public data lists by words, largest first. No key needed.
 *
 * @param {string} words What the list is about, for example "bank failures texas".
 * @return A table: page, title, rows, price of the whole list in USD.
 * @customfunction
 */
function SPECSTREAM_LISTS(words) {
  var found = specstreamCall_('GET', '/v1/data/lists/search', { q: words || 'public data', limit: 20 }, null, false).lists || [];
  var rows = [['Page', 'Title', 'Rows', 'Price (USD)']];
  found.forEach(function (l) { rows.push([specstreamText_(l.page), specstreamText_(l.title), l.rows || 0, l.price_usd || 0]); });
  return rows.length > 1 ? rows : 'No list matches.';
}

/**
 * The 10 newest rows of a public data list, each with its source URL. No key needed.
 *
 * @param {string} page The list's page, for example "/data/crowdfunding".
 * @return A table with the list's columns.
 * @customfunction
 */
function SPECSTREAM_SAMPLE(page) {
  return specstreamSampleRows_(page);
}

function specstreamSampleRows_(page) {
  var path = String(page || '').trim();
  if (!path) return 'Give a list page, for example /data/bank-failures.';
  if (path.indexOf('/data/') !== 0) path = '/data/' + path.replace(/^\/+|\/+$/g, '');
  var reply = specstreamCall_('GET', '/v1/data/lists/sample', { page: path }, null, false);
  var columns = reply.columns || [];
  var rows = [columns];
  (reply.rows || []).forEach(function (r) { rows.push(columns.map(function (c) { return specstreamText_(r[c]); })); });
  return rows;
}

function specstreamImportSample() {
  var ui = SpreadsheetApp.getUi();
  var reply = ui.prompt('Import a data list sample', 'A list page from specstream.ai/data, for example /data/business-registrations/texas', ui.ButtonSet.OK_CANCEL);
  if (reply.getSelectedButton() !== ui.Button.OK) return;
  var rows;
  try { rows = specstreamSampleRows_(reply.getResponseText()); } catch (e) { ui.alert(e.message); return; }
  if (typeof rows === 'string' || rows.length < 2) { ui.alert(typeof rows === 'string' ? rows : 'That list has no rows.'); return; }
  var book = SpreadsheetApp.getActiveSpreadsheet();
  var name = ('SpecStream ' + reply.getResponseText().trim().replace(/^\/data\//, '')).slice(0, 90);
  var sheet = book.getSheetByName(name) || book.insertSheet(name);
  sheet.clear();
  var range = sheet.getRange(1, 1, rows.length, rows[0].length);
  range.setNumberFormat('@'); // keep ZIPs, CIKs and entity numbers as text, leading zeros included
  range.setValues(rows);
  sheet.getRange(1, 1, 1, rows[0].length).setFontWeight('bold');
  sheet.setFrozenRows(1);
  book.setActiveSheet(sheet);
}

function specstreamFindLists() {
  var ui = SpreadsheetApp.getUi();
  var reply = ui.prompt('Find data lists', 'Words, for example: crowdfunding safe', ui.ButtonSet.OK_CANCEL);
  if (reply.getSelectedButton() !== ui.Button.OK) return;
  var rows = SPECSTREAM_LISTS(reply.getResponseText());
  if (typeof rows === 'string') { ui.alert(rows); return; }
  var sheet = SpreadsheetApp.getActiveSpreadsheet().insertSheet();
  sheet.getRange(1, 1, rows.length, rows[0].length).setValues(rows);
  sheet.setFrozenRows(1);
}
