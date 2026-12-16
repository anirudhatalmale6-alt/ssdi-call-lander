/**
 * Disability Benefit Advocate — SSDI lead handler (for /apply)
 *
 * What it does, in order:
 *   1. Writes every lead to the "Leads" sheet        (always, first)
 *   2. Emails your team a readable copy             (optional)
 *   3. Tells Everflow the click became a lead        (optional)
 *   4. Sends the Lead to Meta's Conversions API     (optional)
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

/* Meta Conversions API (server side). Fill in the Pixel / Dataset ID here.
   The ACCESS TOKEN does not go in this file: in the Apps Script editor open
   Project Settings (gear icon) -> Script Properties -> Add script property,
   Property: META_CAPI_TOKEN   Value: the token from Events Manager.
   While testing, also add META_TEST_CODE with the code shown in Events
   Manager -> Test events, and delete it again when you are done.
   Leave META_PIXEL_ID '' to switch this off. */
var META_PIXEL_ID   = '';
var META_API        = 'https://graph.facebook.com/v27.0/';
/* Hashed email/phone improve Meta's matching, but this is a health-related
   offer and Meta's rules forbid sending health information. Keep false unless
   your compliance person has approved it. Nothing from the 6 answers is ever sent. */
var META_SEND_HASHED_CONTACT = false;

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
  ['Browser',            'user_agent'],
  /* added Dec 2026; new columns always go at the END so older rows stay aligned */
  ['Medium',             'src_utm_medium'],
  ['Keyword',            'src_utm_term'],
  ['FBCLID',             'src_fbclid'],
  ['Meta Event ID',      'meta_event_id'],
  ['Meta CAPI',          function(p){ return ''; }]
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

  if (META_PIXEL_ID) {
    var metaResult;
    try { metaResult = metaLead_(p); } catch (err3) { metaResult = 'failed: ' + String(err3).slice(0, 120); }
    sheet.getRange(rowNum, colOf_('Meta CAPI')).setValue(metaResult);
  }

  return json_({ ok: true });
}

/* One "Lead" event to Meta. Same event_id as the browser pixel, so Meta
   de-duplicates the two. No answers, no condition, no name. */
function metaLead_(p) {
  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty('META_CAPI_TOKEN');
  if (!token) return 'skipped: no META_CAPI_TOKEN in Script Properties';

  var user = { client_user_agent: String(p.user_agent || '').slice(0, 400) };
  if (p.fbc) user.fbc = String(p.fbc);
  if (p.fbp) user.fbp = String(p.fbp);
  if (META_SEND_HASHED_CONTACT) {
    var em = String(p.email || '').trim().toLowerCase();
    var ph = String(p.phone || '').replace(/\D/g, '');
    if (ph.length === 10) ph = '1' + ph;
    if (em) user.em = [sha256_(em)];
    if (ph) user.ph = [sha256_(ph)];
    user.country = [sha256_('us')];
  }

  var body = {
    data: [{
      event_name: 'Lead',
      event_time: Math.floor(Date.now() / 1000),
      event_id: String(p.meta_event_id || ''),
      action_source: 'website',
      event_source_url: String(p.page_url || '').slice(0, 500),
      user_data: user
    }]
  };
  var testCode = props.getProperty('META_TEST_CODE');
  if (testCode) body.test_event_code = testCode;

  var r = UrlFetchApp.fetch(META_API + META_PIXEL_ID + '/events?access_token=' + encodeURIComponent(token), {
    method: 'post', contentType: 'application/json', payload: JSON.stringify(body), muteHttpExceptions: true
  });
  var code = r.getResponseCode();
  if (code === 200) return 'sent' + (testCode ? ' (test)' : '');
  return 'error ' + code + ': ' + r.getContentText().slice(0, 150);
}

function sha256_(v) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, v, Utilities.Charset.UTF_8)
    .map(function(b){ return ('0' + (b & 255).toString(16)).slice(-2); }).join('');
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
  } else if (sh.getLastColumn() < COLUMNS.length) {
    /* An older sheet: add the headers for any new columns at the end. */
    var from = sh.getLastColumn() + 1;
    sh.getRange(1, from, 1, COLUMNS.length - from + 1)
      .setValues([COLUMNS.slice(from - 1).map(function(c){ return c[0]; })]);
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
