/**
 * Disability Benefit Advocate — SSDI lead handler (for /apply)
 *
 * What it does, in order:
 *   1. Writes every lead to the "Leads" sheet        (always, first)
 *   2. Emails your team a readable copy             (optional)
 *   3. Tells Everflow the click became a lead        (optional)
 *
 * The lead is saved to the sheet BEFORE anything goes over the network, so
 * an email or Everflow problem can never lose a lead.
 *
 * ---------------------------------------------------------------------------
 * SETUP
 *   1. sheets.new  →  Extensions  →  Apps Script
 *   2. Paste this whole file in, replacing whatever is there.
 *   3. Put your team's email(s) in NOTIFY_EMAIL below (comma-separated).
 *   4. Deploy → New deployment → Web app
 *        Execute as:      Me
 *        Who has access:  Anyone
 *   5. Send the /exec URL over; it goes into  var ENDPOINT = ''  in apply/index.html.
 *   6. LEAD_SECRET below must match LEAD_SECRET in apply/index.html exactly.
 *
 * After ANY edit: Deploy → Manage deployments → edit → Version: New version.
 * Saving alone does not update the live web app.
 * ---------------------------------------------------------------------------
 */

var NOTIFY_EMAIL = '';                       // e.g. 'intake@yourco.com, chris@yourco.com'
var SHEET_NAME   = 'Leads';
var LEAD_SECRET  = 'dba-Lr7qWm2Zt9Xc4Kp';    // must match the page

/* Everflow conversion postback. Paste the offer's postback URL here with
   {transaction_id} where the click ID goes, e.g.
   'https://www.example-tracking.com/?nid=1234&transaction_id={transaction_id}'
   Leave '' to switch it off. It only fires for leads that arrived through an
   Everflow link (the page saw _ef_transaction_id). */
var EF_POSTBACK_URL = '';

var COLUMNS = [
  ['Timestamp',          function(p){ return new Date(); }],
  ['First Name',         'first_name'],
  ['Last Name',          'last_name'],
  ['Phone',              'phone'],
  ['Email',              'email'],
  ['State',              'state'],
  ['Best Time',          'best_time'],
  ['Age',                'age'],
  ['Worked 5 of 10 yrs', 'work'],
  ['Receiving SS Benefits', 'benefits'],
  ['Has Attorney',       'attorney'],
  ['Sees Doctor Yearly', 'doctor'],
  ['Can\'t Work 12 mo',  'duration'],
  ['Status',             function(p){ return 'New'; }],
  ['Called By',          function(p){ return ''; }],
  ['Notes',              function(p){ return ''; }],
  ['Source',             'src_utm_source'],
  ['Campaign',           'src_utm_campaign'],
  ['Ad / Content',       'src_utm_content'],
  ['GCLID',              'src_gclid'],
  ['Everflow ID',        'src__ef_transaction_id'],
  ['Vendor / Aff',       'src_aff'],
  ['Sub1',               'src_sub1'],
  ['Everflow Postback',  function(p){ return ''; }],
  ['TrustedForm',        'trustedform'],
  ['Consent Text',       'consent_text'],
  ['Consent At',         'consent_at'],
  ['Landing URL',        'src_landing_url'],
  ['Referrer',           'src_referrer'],
  ['Browser',            'user_agent']
];

function doPost(e) {
  var p = (e && e.parameter) || {};
  if (LEAD_SECRET && String(p.secret || '') !== LEAD_SECRET) return json_({ ok: false, error: 'rejected' });

  var sheet = sheet_();
  var row = COLUMNS.map(function(c){
    return typeof c[1] === 'function' ? c[1](p) : clip_(p[c[1]], c[0] === 'Consent Text' ? 3000 : 500);
  });

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  var rowNum;
  try { sheet.appendRow(row); rowNum = sheet.getLastRow(); }
  finally { lock.releaseLock(); }

  try { notify_(p); } catch (err) { /* email is optional; the lead is already saved */ }

  var tid = String(p.src__ef_transaction_id || '').trim();
  if (EF_POSTBACK_URL && tid) {
    var result;
    try {
      var r = UrlFetchApp.fetch(EF_POSTBACK_URL.replace('{transaction_id}', encodeURIComponent(tid)),
                                { muteHttpExceptions: true, followRedirects: true });
      result = 'sent ' + r.getResponseCode();
    } catch (err2) { result = 'failed: ' + String(err2).slice(0, 120); }
    sheet.getRange(rowNum, colOf_('Everflow Postback')).setValue(result);
  }

  return json_({ ok: true });
}

function notify_(p) {
  if (!NOTIFY_EMAIL) return;
  var lines = [
    'New SSDI lead — call them:',
    '',
    'Name:   ' + p.first_name + ' ' + p.last_name,
    'Phone:  ' + p.phone,
    'Email:  ' + p.email,
    'State:  ' + p.state,
    'Best time: ' + p.best_time,
    '',
    'Age: ' + p.age + ' | Worked 5/10: ' + p.work + ' | SS benefits: ' + p.benefits,
    'Attorney: ' + p.attorney + ' | Doctor yearly: ' + p.doctor + ' | 12 months: ' + p.duration,
    '',
    'Source: ' + (p.src_utm_source || p.src_aff || 'direct')
  ];
  MailApp.sendEmail(NOTIFY_EMAIL, 'New SSDI lead: ' + p.first_name + ' ' + p.last_name + ' (' + p.state + ')', lines.join('\n'));
}

function sheet_() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(SHEET_NAME) || ss.insertSheet(SHEET_NAME);
  if (sh.getLastRow() === 0) {
    sh.appendRow(COLUMNS.map(function(c){ return c[0]; }));
    sh.setFrozenRows(1);
  }
  return sh;
}

function colOf_(name) {
  for (var i = 0; i < COLUMNS.length; i++) if (COLUMNS[i][0] === name) return i + 1;
  return COLUMNS.length;
}
function clip_(v, n) { return String(v == null ? '' : v).trim().slice(0, n); }
function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
