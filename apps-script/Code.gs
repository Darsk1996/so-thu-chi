/**
 * SỔ THU CHI – Đồng bộ Gmail & SMS (Google Apps Script, chạy trong tài khoản Google của bạn)
 * 1) Mỗi 10 phút đọc email biến động số dư của ngân hàng -> ghi vào Google Sheet "Sổ thu chi – Hộp thư".
 * 2) Nhận SMS do Phím tắt (Shortcuts) iPhone gửi tới -> ghi vào cùng Sheet.
 * 3) 21:30 mỗi ngày gửi email "Tổng kết ngày sổ" cho chính bạn (Gmail sẽ báo trên điện thoại).
 * 4) App Sổ thu chi bấm "Đồng bộ" để lấy các dòng mới (cần URL + mã bí mật).
 * Không gửi dữ liệu cho bên thứ ba: dữ liệu chỉ nằm trong Gmail/Sheet của bạn và app trên máy bạn.
 */
var CONFIG = {
  // Email của ngân hàng nào thì thêm tên miền vào đây
  GMAIL_QUERY: 'from:(cake.vn OR mbbank.com.vn OR vietcombank.com.vn OR techcombank.com.vn OR tpb.com.vn OR vpbank.com.vn OR timo.vn OR woori OR bidv.com.vn OR vietinbank.vn OR momo.vn OR acb.com.vn OR vib.com.vn) -from:me newer_than:3d',
  TZ: 'Asia/Ho_Chi_Minh',
  CUTOFF: '21:30',          // giao dịch từ giờ này trở đi tính vào ngày hôm sau
  SEND_SUMMARY: true,       // gửi email tổng kết hằng ngày
  SUMMARY_TO: '',           // để trống = gửi cho chính bạn
  MAX_TEXT: 3000,
};
var HEADERS = ['id', 'nguon', 'nguoi_gui', 'tieu_de', 'nhan_luc', 'chieu', 'so_tien', 'ngay', 'gio', 'noi_dung', 'doi_tac', 'ngan_hang', 'so_du', 'van_ban'];

// ---- Bộ đọc tin ngân hàng (giống trong app) ----
// ===== Nhận dạng giao dịch từ SMS / email / thông báo ngân hàng Việt Nam =====
// Chạy hoàn toàn trên máy. Trả về { amount (>0), dir: 'in'|'out', balance, date, time, desc, account, bank, counterparty, fee, ref, confidence }

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function htmlToText(html) {
  if (!html) return '';
  return String(html)
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|tr|li|h\d|table)>/gi, '\n').replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => ENT[n.toLowerCase()] ?? m)
    .replace(/[ \t\r ]+/g, ' ').replace(/ *\n[\s|]*/g, '\n').trim();
}

/** Bỏ dấu, chữ thường – giữ nguyên độ dài ký tự tương đương để dò từ khoá */
function fold(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();
}

/** Chuyển chuỗi số kiểu VN/quốc tế -> số. '38,400.00'->38400 ; '2.000'->2000 ; '1.234.567,5'->1234567.5 */
function parseAmount(raw) {
  if (raw == null) return null;
  let s = String(raw).replace(/\s/g, '').replace(/[^\d.,]/g, '');
  if (!s || !/\d/.test(s)) return null;
  const lastDot = s.lastIndexOf('.'), lastComma = s.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    const dec = lastDot > lastComma ? '.' : ',';
    const th = dec === '.' ? ',' : '.';
    s = s.split(th).join('').replace(dec, '.');
  } else if (lastDot >= 0 || lastComma >= 0) {
    const sep = lastDot >= 0 ? '.' : ',';
    const parts = s.split(sep);
    const tail = parts[parts.length - 1];
    if (parts.length > 2 || tail.length === 3) s = parts.join('');
    else s = parts.slice(0, -1).join('') + '.' + tail; // thập phân
  }
  const n = Number(s);
  return isFinite(n) ? n : null;
}

const BANKS = [
  ['Woori', /woori/], ['Techcombank', /techcombank|tcb\b/], ['MB', /\bmb\b|mbbank|mb ebanking|mbebanking/], ['BIDV', /bidv/],
  ['VietinBank', /vietinbank|vietin\b|ctg\b/], ['Vietcombank', /vietcombank|vcb\b/], ['Timo', /timo/], ['Cake', /\bcake\b/],
  ['MoMo', /momo/], ['ZaloPay', /zalopay/], ['VPBank', /vpbank/], ['ACB', /\bacb\b/], ['TPBank', /tpbank/], ['Agribank', /agribank/], ['Sacombank', /sacombank/], ['VIB', /\bvib\b/],
];
function detectBank(text, sender = '') {
  // Ưu tiên người gửi/tiêu đề (email CAKE có nhắc tên ngân hàng nhận trong nội dung)
  for (const src of [fold(sender), fold(String(text).slice(0, 160)), fold(String(text).slice(0, 600))]) {
    for (const [name, re] of BANKS) if (re.test(src)) return name;
  }
  return '';
}

const NUM = String.raw`[0-9][0-9.,]*[0-9]|[0-9]`;
const CUR = String.raw`(?:\s*(?:vnd|vnđ|đ|d|dong)\b)?`;

const WEAK = new Set(['gd', 'ps', 'giao dich', 'tien', 'bien dong']);
function findLabeled(f, labels, { signed = false } = {}) {
  // f: chuỗi đã fold. Tìm "nhãn ... [:] [(vnd)] [+-]số". Nhãn ngắn dễ nhầm (vd "SO GD: 999") chỉ nhận khi có dấu hoặc đơn vị tiền.
  for (const lb of labels) {
    const re = new RegExp(`(?:^|[^a-z])${lb}\\s*[:=]?\\s*\\|?\\s*(?:\\(vnd\\)\\s*)?(${signed ? '[+-]?\\s*' : ''})(${NUM})(\\s*(?:vnd|vnđ|đ|d|dong)\\b)?`, 'gi');
    let m;
    while ((m = re.exec(f))) {
      if (WEAK.has(lb) && !(m[1] && m[1].trim()) && !m[3]) continue;
      if (/^(so|ma) /.test(f.slice(Math.max(0, m.index - 3), m.index + 1).trim() + ' ') && WEAK.has(lb)) continue;
      return { sign: m[1] ? m[1].trim() : '', num: parseAmount(m[2]), index: m.index };
    }
  }
  return null;
}

function findText(orig, f, labels, stop = /\s*(?:\||\n|$|\.\s+(?:so du|sd|cam on|tran trong)|\bsd\s*[:]|\bso du\b|\bluc\b|\bref\b)/i) {
  for (const lb of labels) {
    const re = new RegExp(`(?:^|[^a-z])${lb}\\s*[:=]?\\s*\\|?\\s*`, 'i');
    const m = re.exec(f);
    if (!m) continue;
    const start = m.index + m[0].length;
    const rest = f.slice(start);
    const e = stop.exec(rest);
    const end = start + (e ? e.index : rest.length);
    const val = orig.slice(start, end).replace(/[|\s]+$/g, '').replace(/^[|\s]+/g, '').trim();
    if (val) return val;
  }
  return '';
}

function findDate(f) {
  // dd/mm/yyyy hh:mm(:ss) | dd-mm-yyyy | dd/mm/yy | dd/mm hh:mm | yyyy-mm-dd
  let m = /(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})(?:[ ,;t]+(?:luc\s*)?(\d{1,2})[:h](\d{2})(?::(\d{2}))?)?/.exec(f);
  if (m) {
    let y = +m[3]; if (y < 100) y += 2000;
    const d = +m[1], mo = +m[2];
    let time = m[4] ? `${String(m[4]).padStart(2, '0')}:${m[5]}` : '';
    if (!time) { const b = /(\d{1,2}):(\d{2})(?::\d{2})?\s*[,;]?\s*$/.exec(f.slice(Math.max(0, m.index - 12), m.index)); if (b) time = `${String(b[1]).padStart(2, '0')}:${b[2]}`; }
    if (!time) { const a = /^[^0-9]{0,12}?(\d{1,2}):(\d{2})/.exec(f.slice(m.index + m[0].length, m.index + m[0].length + 16)); if (a && /^\s*(luc|vao|,|;)?\s*\d/.test(f.slice(m.index + m[0].length, m.index + m[0].length + 10))) time = `${String(a[1]).padStart(2, '0')}:${a[2]}`; }
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) return { date: `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`, time };
  }
  m = /(\d{1,2}):(\d{2})(?::\d{2})?\s+(\d{1,2})\/(\d{1,2})\/(\d{2,4})/.exec(f); // hh:mm dd/mm/yyyy
  if (m) { let y = +m[5]; if (y < 100) y += 2000; return { date: `${y}-${String(m[4]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`, time: `${String(m[1]).padStart(2, '0')}:${m[2]}` }; }
  m = /(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})/.exec(f); // dd/mm hh:mm (không năm)
  if (m) return { date: `?-${String(m[2]).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`, time: `${String(m[3]).padStart(2, '0')}:${m[4]}` };
  m = /(\d{4})-(\d{2})-(\d{2})/.exec(f);
  if (m) return { date: `${m[1]}-${m[2]}-${m[3]}`, time: '' };
  return null;
}

const IN_WORDS = /(ghi co|\bnhan\b|nhan tien|nhan duoc|\btang\b|duoc cong|\bcredit|\+\s*\d|tien vao|hoan tien|\bhoan\b)/;
const OUT_WORDS = /(ghi no|trich no|\btru\b|\bgiam\b|chuyen tien|chuyen khoan|thanh toan|\bdebit|-\s*\d|tien ra|rut tien|\bchi\b|mua hang|tai khoan chuyen)/;

/**
 * @param {string} text  nội dung (text hoặc HTML)
 * @param {object} meta  { sender, subject, receivedAt (ISO), refYear }
 */
function parseMessage(text, meta = {}) {
  const raw = /<[a-z][\s\S]*>/i.test(text) ? htmlToText(text) : String(text || '');
  const orig = raw.replace(/\s+/g, ' ').trim();
  const f = fold(orig);
  if (!/\d/.test(f)) return null;
  const bank = detectBank(orig, (meta.sender || '') + ' ' + (meta.subject || ''));
  const res = { bank, raw: orig.slice(0, 1200), confidence: 0 };

  // ---- Số tiền
  let a = findLabeled(f, ['so tien giao dich', 'so tien gd', 'so tien', 'sotien', 'gd', 'ps', 'giao dich', 'bien dong', 'amount', 'tien'], { signed: true });
  let amt = null, sign = '';
  if (a && a.num) { amt = a.num; sign = a.sign; res.confidence += 2; }
  if (!amt) {
    const m = new RegExp(`([+-])\\s*(${NUM})\\s*(?:vnd|vnđ|đ|d|dong)\\b`, 'i').exec(f) || new RegExp(`(?:^|[\\s(])()(${NUM})\\s*(?:vnd|vnđ|đ|d|dong)\\b`, 'i').exec(f)
      || new RegExp(`(?:^|[\\s:|])([+-])\\s?(\\d{1,3}(?:[.,]\\d{3})+)(?=[\\s.;,|]|$)`, 'i').exec(f);
    if (m) { amt = parseAmount(m[2]); sign = m[1] || ''; res.confidence += 1; }
  }
  if (!amt || amt <= 0) return null;
  res.amount = amt;

  // ---- Chiều tiền
  if (sign === '+') res.dir = 'in';
  else if (sign === '-') res.dir = 'out';
  else {
    const near = f.slice(Math.max(0, (a?.index ?? 0) - 60), (a?.index ?? 0) + 60);
    if (/tai khoan trich no|thong bao giao dich thanh cong.*mb|chuyen tien nhanh/.test(f) && !/ghi co/.test(f)) res.dir = 'out';
    else if (IN_WORDS.test(near) && !OUT_WORDS.test(near)) res.dir = 'in';
    else if (OUT_WORDS.test(near)) res.dir = 'out';
    else if (IN_WORDS.test(f) && !OUT_WORDS.test(f)) res.dir = 'in';
    else res.dir = 'out';
    res.confidence -= 0.5;
  }
  if (sign) res.confidence += 1;

  // ---- Số dư sau giao dịch
  const b = findLabeled(f, ['so du cuoi', 'so du kha dung', 'so du hien tai', 'so du', 'sdc', 'sd', 'balance', 'sodu']);
  if (b && b.num !== null && b.index !== a?.index) { res.balance = b.num; res.confidence += 1; }

  // ---- Phí
  const fee = findLabeled(f, ['phi giao dich', 'phi gd', 'phi']);
  if (fee && fee.num > 0 && fee.num < amt) res.fee = fee.num;

  // ---- Ngày giờ
  const dateLbl = /(ngay,? gio giao dich|ngay gio giao dich|thoi gian|ngay giao dich|luc)/.exec(f);
  const d = findDate(dateLbl ? f.slice(dateLbl.index) : f) || findDate(f);
  if (d) {
    let date = d.date;
    if (date.startsWith('?')) date = (meta.refYear || new Date().getFullYear()) + date.slice(1);
    res.date = date; res.time = d.time;
  } else if (meta.receivedAt) {
    const dt = new Date(meta.receivedAt);
    res.date = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
    res.time = `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
  }

  // ---- Nội dung
  res.desc = findText(orig, f, ['noi dung chuyen tien', 'noi dung giao dich', 'noi dung', 'nd', 'description', 'dien giai', 'mo ta', 'content'],
    /\s*(?:\||$|\bso du\b|\bsd\s*[:]|\bsdc\b|\bcach thuc\b|\bngay nhap\b|\bthoi gian\b|\btinh trang\b|\bcam on\b|\bthan men\b)/i).slice(0, 200);
  res.counterparty = findText(orig, f, ['ten nguoi nhan', 'nguoi thu huong', 'ten nguoi chuyen', 'nguoi chuyen', 'tu tk'],
    /\s*(?:\||$|\bngan hang\b|\bthong tin\b|\bso tien\b|\bloai giao dich\b|\bnoi dung\b)/i).replace(/\s*-\s*\d{6,}$/, '').slice(0, 80);
  res.ref = findText(orig, f, ['so tham chieu', 'ma giao dich', 'ma gd', 'ref', 'so gd'], /\s*(?:\||$|\s)/i).slice(0, 40);
  // Tài khoản: lấy dãy số (có thể che x/*) sau TK
  const acc = /(?:tai khoan trich no|tai khoan chuyen|tai khoan|\btk\b|so tk|acc(?:ount)?)\s*[:|]?\s*\|?\s*([0-9x*.]{4,})/.exec(f);
  if (acc) res.account = acc[1].replace(/\.$/, '');
  if (res.date) res.confidence += 0.5;
  if (res.desc) res.confidence += 0.5;
  return res;
}

/** Tách nhiều tin trong 1 khối văn bản (file SMS tích luỹ từ Phím tắt) */
function splitMessages(text) {
  const t = String(text || '').replace(/\r/g, '');
  if (/^-{3,}\s*$/m.test(t)) return t.split(/^-{3,}\s*$/m).map(s => s.trim()).filter(Boolean);
  const blocks = t.split(/\n\s*\n/).map(s => s.trim()).filter(Boolean);
  return blocks.length ? blocks : [t.trim()];
}

/** Khoá chống trùng */
function dedupKey(p) {
  return [p.bank || '', (p.account || '').slice(-4), p.dir, Math.round(p.amount), p.date || '', (p.time || '').slice(0, 5), p.ref || ''].join('|');
}


// ================= CÀI ĐẶT (chạy 1 lần) =================
function setup() {
  var p = PropertiesService.getScriptProperties();
  if (!p.getProperty('TOKEN')) p.setProperty('TOKEN', Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '').slice(0, 8));
  var ss = getSheet_().getParent();
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'tick') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('tick').timeBased().everyMinutes(10).create();
  var info = ss.getSheetByName('Cài đặt') || ss.insertSheet('Cài đặt');
  info.clear();
  info.getRange(1, 1, 4, 2).setValues([
    ['Mã bí mật (dán vào app)', p.getProperty('TOKEN')],
    ['Bước tiếp theo', 'Deploy > New deployment > Web app (Execute as: Me, Who has access: Anyone) rồi copy Web app URL vào app'],
    ['Giờ chốt sổ', CONFIG.CUTOFF],
    ['Ghi chú', 'Không chia sẻ mã bí mật & URL cho người khác'],
  ]);
  scanGmail();
  Logger.log('Đã cài xong. Mã bí mật: ' + p.getProperty('TOKEN'));
  Logger.log('Sheet: ' + ss.getUrl());
}

function getSheet_() {
  var p = PropertiesService.getScriptProperties();
  var id = p.getProperty('SHEET_ID'), ss = null;
  if (id) { try { ss = SpreadsheetApp.openById(id); } catch (e) { ss = null; } }
  if (!ss) { ss = SpreadsheetApp.create('Sổ thu chi – Hộp thư'); p.setProperty('SHEET_ID', ss.getId()); }
  var sh = ss.getSheetByName('Hộp thư');
  if (!sh) { sh = ss.getSheets()[0]; sh.setName('Hộp thư'); sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold'); sh.setFrozenRows(1); }
  return sh;
}
function safe_(v) { v = v == null ? '' : String(v); return /^[=+\-@]/.test(v) ? "'" + v : v; }
function nowParts_() { var n = new Date(); return { date: Utilities.formatDate(n, CONFIG.TZ, 'yyyy-MM-dd'), time: Utilities.formatDate(n, CONFIG.TZ, 'HH:mm'), iso: Utilities.formatDate(n, CONFIG.TZ, "yyyy-MM-dd'T'HH:mm:ss") }; }
function existingIds_(sh) { var n = sh.getLastRow(); var set = {}; if (n < 2) return set; sh.getRange(2, 1, n - 1, 1).getValues().forEach(function (r) { set[r[0]] = 1; }); return set; }

function appendRow_(sh, id, source, sender, subject, receivedIso, text) {
  var p = null;
  try { p = parseMessage(text, { sender: sender, subject: subject, receivedAt: receivedIso }); } catch (e) { p = null; }
  if (!p || !p.amount) { sh.appendRow([id, 'bo_qua', '', '', receivedIso, '', '', '', '', '', '', '', '', '']); return; } // không phải email giao dịch: chỉ ghi mã để khỏi đọc lại, KHÔNG lưu nội dung
  var plain = /<[a-z][\s\S]*>/i.test(text) ? htmlToText(text) : String(text || '');
  sh.appendRow([id, source, safe_(sender), safe_(subject), receivedIso, p ? p.dir : '', p ? p.amount : '', p ? p.date || '' : '', p ? p.time || '' : '',
    safe_(p ? p.desc : ''), safe_(p ? p.counterparty : ''), p ? p.bank : '', p && p.balance != null ? p.balance : '', safe_(plain.slice(0, CONFIG.MAX_TEXT))]);
}

// ================= ĐỌC GMAIL =================
function scanGmail() {
  var lock = LockService.getScriptLock(); if (!lock.tryLock(20000)) return;
  try {
    var sh = getSheet_(), have = existingIds_(sh);
    var threads = GmailApp.search(CONFIG.GMAIL_QUERY, 0, 100);
    threads.forEach(function (th) {
      th.getMessages().forEach(function (m) {
        var id = 'gm-' + m.getId();
        if (have[id]) return;
        var body = m.getBody() || m.getPlainBody();
        var iso = Utilities.formatDate(m.getDate(), CONFIG.TZ, "yyyy-MM-dd'T'HH:mm:ss");
        appendRow_(sh, id, 'gmail', m.getFrom(), m.getSubject(), iso, body);
        have[id] = 1;
      });
    });
  } finally { lock.releaseLock(); }
}

// Xoá nội dung các dòng không phải giao dịch (email công việc lỡ khớp bộ lọc), chỉ giữ mã để khỏi đọc lại
function donDongKhongPhaiGiaoDich() {
  var sh = getSheet_(), n = sh.getLastRow(); if (n < 2) return;
  var vals = sh.getRange(2, 1, n - 1, HEADERS.length).getValues(), cleaned = 0;
  vals.forEach(function (v, i) {
    if (v[6] === '' || v[6] === null) { sh.getRange(i + 2, 2, 1, HEADERS.length - 1).setValues([['bo_qua', '', '', v[4], '', '', '', '', '', '', '', '', '']]); cleaned++; }
  });
  Logger.log('Đã xoá nội dung ' + cleaned + ' dòng không phải giao dịch');
}

// Chép Sheet sang file mới (không kèm lịch sử phiên bản) và dùng file mới từ nay. File cũ cần xoá thủ công trong Drive.
function lamMoiSheet() {
  var p = PropertiesService.getScriptProperties(), oldSh = getSheet_(), oldSs = oldSh.getParent();
  var data = oldSh.getDataRange().getValues();
  var ss = SpreadsheetApp.create('Sổ thu chi – Hộp thư'), sh = ss.getSheets()[0];
  sh.setName('Hộp thư'); sh.getRange(1, 1, data.length, data[0].length).setNumberFormat('@').setValues(data.map(function (r) { return r.map(function (v) { return v instanceof Date ? Utilities.formatDate(v, CONFIG.TZ, "yyyy-MM-dd'T'HH:mm:ss") : v; }); }));
  sh.getRange(1, 1, 1, HEADERS.length).setFontWeight('bold'); sh.setFrozenRows(1);
  var info = ss.insertSheet('Cài đặt');
  info.getRange(1, 1, 4, 2).setValues([['Mã bí mật (dán vào app)', p.getProperty('TOKEN')], ['Bước tiếp theo', 'Đã triển khai Web app'], ['Giờ chốt sổ', CONFIG.CUTOFF], ['Ghi chú', 'Không chia sẻ mã bí mật & URL cho người khác']]);
  p.setProperty('SHEET_ID', ss.getId());
  Logger.log('File cũ (xoá đi): ' + oldSs.getId() + ' | File mới: ' + ss.getUrl() + ' | ' + data.length + ' dòng');
}

// ================= LẤY EMAIL CŨ (chạy tay khi cần) =================
// Đổi ngày ở dòng dưới rồi bấm Chạy hàm backfill. Email đã có trong Sheet sẽ bỏ qua.
var BACKFILL_FROM = '2026/10/01';
function backfill() {
  var lock = LockService.getScriptLock(); if (!lock.tryLock(20000)) return;
  var started = Date.now(), added = 0;
  try {
    var sh = getSheet_(), have = existingIds_(sh);
    var q = CONFIG.GMAIL_QUERY.replace(/\s*newer_than:\S+/, '') + ' after:' + BACKFILL_FROM;
    for (var start = 0; start < 3000; start += 100) {
      var threads = GmailApp.search(q, start, 100);
      if (!threads.length) break;
      threads.forEach(function (th) {
        th.getMessages().forEach(function (m) {
          var id = 'gm-' + m.getId();
          if (have[id]) return;
          var iso = Utilities.formatDate(m.getDate(), CONFIG.TZ, "yyyy-MM-dd'T'HH:mm:ss");
          if (iso.slice(0, 10).replace(/-/g, '/') < BACKFILL_FROM) return;
          appendRow_(sh, id, 'gmail', m.getFrom(), m.getSubject(), iso, m.getBody() || m.getPlainBody());
          have[id] = 1; added++;
        });
      });
      if (Date.now() - started > 300000) { Logger.log('Hết giờ chạy, bấm Chạy lại để lấy tiếp'); break; }
    }
  } finally { lock.releaseLock(); }
  Logger.log('Đã thêm ' + added + ' email từ ' + BACKFILL_FROM);
}

// ================= GIÁ VÀNG (SJC + Bảo Tín Minh Châu) =================
// App gọi ?action=gold. Giá trả về theo đ/lượng. Lưu tạm 10 phút để không gọi web quá nhiều.
function goldPrices_() {
  var cache = CacheService.getScriptCache(), c = cache.get('gold2');
  if (c) return JSON.parse(c);
  var rows = [], errors = [];
  try { rows = rows.concat(sjcPrices_()); } catch (e) { errors.push('SJC: ' + e); }
  try { rows = rows.concat(btmcPrices_()); } catch (e) { errors.push('BTMC: ' + e); }
  var out = { ok: rows.length > 0, at: Date.now(), rows: rows, errors: errors };
  if (rows.length) cache.put('gold2', JSON.stringify(out), 600);
  return out;
}
function goldNum_(v) {
  v = Number(String(v == null ? '' : v).replace(/[^0-9.]/g, '')) || 0;
  if (!v) return 0;
  if (v < 1000) v *= 1e6;          // "150,1" triệu/lượng
  else if (v < 1e6) v *= 1000;     // nghìn đồng/lượng
  if (v < 60000000) v *= 10;       // giá theo chỉ -> lượng
  return Math.round(v);
}
function sjcPrices_() {
  var d = Utilities.formatDate(new Date(), CONFIG.TZ, 'dd/MM/yyyy');
  var r = UrlFetchApp.fetch('https://sjc.com.vn/GoldPrice/Services/PriceService.ashx', { method: 'post', payload: { method: 'GetSJCGoldPriceByDate', toDate: d }, muteHttpExceptions: true, followRedirects: true });
  var j = JSON.parse(r.getContentText());
  return (j.data || []).map(function (x) { return { src: 'SJC', name: String(x.TypeName || '') + (x.BranchName ? ' · ' + x.BranchName : ''), buy: goldNum_(x.BuyValue), sell: goldNum_(x.SellValue) }; })
    .filter(function (x) { return x.buy > 0; });
}
function btmcPrices_() {
  var r = UrlFetchApp.fetch('http://api.btmc.vn/api/BTMCAPI/getpricebtmc?key=3kd8ub1llcg9t45hnoh8hmn7t5kc2v', { muteHttpExceptions: true });
  var j = JSON.parse(r.getContentText()), list = (j.DataList && j.DataList.Data) || [];
  return list.map(function (x) {
    var n = x['@row'];
    return { src: 'BTMC', name: String(x['@n_' + n] || '') + (x['@h_' + n] ? ' ' + x['@h_' + n] : ''), buy: goldNum_(x['@pb_' + n]), sell: goldNum_(x['@ps_' + n]) };
  }).filter(function (x) { return x.buy > 0 && x.name; });
}
function testGold() { Logger.log(JSON.stringify(goldPrices_()).slice(0, 2000)); }

// ================= WEB APP: app đồng bộ (GET) & Phím tắt gửi SMS (POST) =================
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function tokenOk_(t) { var tk = PropertiesService.getScriptProperties().getProperty('TOKEN'); return tk && t && String(t) === tk; }

function doGet(e) {
  var q = (e && e.parameter) || {};
  if (!tokenOk_(q.token)) return json_({ ok: false, error: 'Sai mã bí mật' });
  if (q.action === 'ping') return json_({ ok: true, version: 2 });
  if (q.action === 'gold') return json_(goldPrices_());
  var sh = getSheet_(), last = sh.getLastRow(), after = Math.max(1, Number(q.after || 1));
  var rows = [];
  if (last > after) {
    var vals = sh.getRange(after + 1, 1, Math.min(last - after, 500), HEADERS.length).getValues();
    vals.forEach(function (v, i) {
      var o = { row: after + 1 + i };
      HEADERS.forEach(function (h, j) { o[h] = v[j] instanceof Date ? Utilities.formatDate(v[j], CONFIG.TZ, h === 'gio' ? 'HH:mm' : h === 'ngay' ? 'yyyy-MM-dd' : "yyyy-MM-dd'T'HH:mm:ss") : v[j]; });
      rows.push(o);
    });
  }
  return json_({ ok: true, rows: rows, last: rows.length ? rows[rows.length - 1].row : after, total: last });
}

function doPost(e) {
  var body = {};
  try { body = JSON.parse(e.postData.contents); } catch (err) { body = (e && e.parameter) || {}; }
  if (!tokenOk_(body.token || (e.parameter || {}).token)) return json_({ ok: false, error: 'Sai mã bí mật' });
  var text = String(body.text || '').trim();
  if (!text) return json_({ ok: false, error: 'Thiếu nội dung' });
  var lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    var sh = getSheet_();
    var id = 'sms-' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, (body.sender || '') + '|' + text)).slice(0, 22);
    if (existingIds_(sh)[id]) return json_({ ok: true, duplicate: true });
    appendRow_(sh, id, body.source || 'sms', body.sender || '', '', nowParts_().iso, text);
    return json_({ ok: true });
  } finally { lock.releaseLock(); }
}

// ================= CHẠY ĐỊNH KỲ & TỔNG KẾT 21:30 =================
function tick() {
  scanGmail();
  if (!CONFIG.SEND_SUMMARY) return;
  var n = nowParts_(), p = PropertiesService.getScriptProperties();
  var mins = toMin_(n.time), cut = toMin_(CONFIG.CUTOFF);
  if (mins >= cut && mins < cut + 25 && p.getProperty('LAST_SUMMARY') !== n.date) {
    sendSummary(n.date);
    p.setProperty('LAST_SUMMARY', n.date);
  }
}
function toMin_(hhmm) { var a = String(hhmm).split(':'); return Number(a[0]) * 60 + Number(a[1] || 0); }
function bookDate_(date, time) {
  if (!date) return '';
  if (!toMin_(CONFIG.CUTOFF) || toMin_(time || '00:00') < toMin_(CONFIG.CUTOFF)) return date;
  var d = new Date(date + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + 1);
  return Utilities.formatDate(d, 'UTC', 'yyyy-MM-dd');
}
function fmt_(n) { return Utilities.formatString('%s', Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ' đ'; }

/** Tổng kết ngày sổ bd (từ 21:30 hôm trước đến 21:30 hôm nay) – chỉ gồm giao dịch tự động từ Gmail/SMS */
function sendSummary(bd) {
  bd = bd || nowParts_().date;
  var sh = getSheet_(), last = sh.getLastRow();
  var list = [];
  if (last >= 2) sh.getRange(2, 1, last - 1, HEADERS.length).getValues().forEach(function (v) {
    var o = {}; HEADERS.forEach(function (h, j) { o[h] = v[j]; });
    if (!o.so_tien) return;
    var date = o.ngay instanceof Date ? Utilities.formatDate(o.ngay, CONFIG.TZ, 'yyyy-MM-dd') : String(o.ngay).slice(0, 10);
    var time = o.gio instanceof Date ? Utilities.formatDate(o.gio, CONFIG.TZ, 'HH:mm') : (String(o.gio || '').match(/(\d{2}:\d{2})(?::\d{2})?$/) || ['', ''])[1];
    if (bookDate_(date, time) === bd) { o.date = date; o.time = time; list.push(o); }
  });
  var tin = 0, tout = 0;
  list.forEach(function (o) { if (o.chieu === 'in') tin += Number(o.so_tien); else tout += Number(o.so_tien); });
  var d = bd.split('-');
  var title = 'Sổ thu chi ' + d[2] + '/' + d[1] + ': Chi ' + fmt_(tout) + ' · Thu ' + fmt_(tin);
  var rows = list.map(function (o) {
    return '<tr><td>' + o.date.slice(8, 10) + '/' + o.date.slice(5, 7) + ' ' + o.time + '</td><td>' + (o.ngan_hang || '') + '</td><td>' + esc_(o.noi_dung || o.doi_tac || '') + '</td><td style="text-align:right;color:' + (o.chieu === 'in' ? '#1e7a3f' : '#b42318') + '">' + (o.chieu === 'in' ? '+' : '−') + fmt_(o.so_tien) + '</td></tr>';
  }).join('');
  var html = '<div style="font-family:Arial,sans-serif;font-size:14px;color:#1a2230"><h2 style="color:#0f6e5c;margin:0 0 6px">Tổng kết ngày sổ ' + d[2] + '/' + d[1] + '/' + d[0] + '</h2>'
    + '<p style="color:#555;margin:0 0 12px">Từ ' + CONFIG.CUTOFF + ' hôm trước đến ' + CONFIG.CUTOFF + ' hôm nay · ' + list.length + ' giao dịch tự động</p>'
    + '<p style="font-size:16px"><b>Chi: <span style="color:#b42318">' + fmt_(tout) + '</span></b> &nbsp; · &nbsp; <b>Thu: <span style="color:#1e7a3f">' + fmt_(tin) + '</span></b></p>'
    + (rows ? '<table cellpadding="6" style="border-collapse:collapse;border:1px solid #ddd;font-size:13px"><tr style="background:#f3f6f5"><th align="left">Giờ</th><th align="left">NH</th><th align="left">Nội dung</th><th align="right">Số tiền</th></tr>' + rows + '</table>' : '<p>Không có giao dịch tự động nào hôm nay.</p>')
    + '<p style="color:#777;font-size:12px;margin-top:14px">Mở app Sổ thu chi (biểu tượng trên màn hình chính) để chọn mục cho từng giao dịch và chốt sổ. Email này do Apps Script trong tài khoản của bạn tự gửi.</p></div>';
  var to = CONFIG.SUMMARY_TO || Session.getEffectiveUser().getEmail();
  MailApp.sendEmail({ to: to, subject: title, htmlBody: html, name: 'Sổ thu chi' });
}
function esc_(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

/** Chạy thử: gửi ngay email tổng kết ngày sổ hiện tại */
function testSummary() { sendSummary(bookDate_(nowParts_().date, nowParts_().time)); }
