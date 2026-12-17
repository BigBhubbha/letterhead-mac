'use strict';
// Detects whether a draft or outgoing message is a reply (or forward of a thread)
// so Letterhead can label replies clearly everywhere in the UI and preserve threading headers.

// RFC 2047 encoded words (=?charset?B|Q?...?=).
function decodeWords(v) {
  return String(v).replace(/\?=\s+=\?/g, '?==?').replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g, (m, cs, enc, txt) => {
    const bytes = enc.toUpperCase() === 'B' ? Buffer.from(txt, 'base64')
      : Buffer.from(txt.replace(/_/g, ' ').replace(/=([0-9a-fA-F]{2})/g, (x, h) => String.fromCharCode(parseInt(h, 16))), 'binary');
    return new TextDecoder(cs.split('*')[0].trim().toLowerCase(), { fatal: true }).decode(bytes);
  });
}

// Reply / forward prefixes in many languages, matched case-insensitively at the start of the
// subject (after brackets like "[list]"), with optional counters such as "Re[2]:" or "RE(3):".
const PREFIXES = [
  're', 'r', 'aw', 'sv', 'vs', 'antw', 'antwort', 'odp', 'rif', 'ref', 'res', 'resp', 'rv', 'ynt', 'vá', 'va', 'atb', 'v', 'bls',
  'fw', 'fwd', 'tr', 'wg', 'enc', 'i', 'pd', 'fs', 'vl', 'továbbítás', 'doorst',
  'отв', 'ответ', 'на', 'пер', 'πρθ', 'απ', 'σχετ', 'הועבר', 'השב', 'תשובה', 'رد', 'إعادة توجيه', 'ح',
  '回复', '回覆', '答复', '答覆', '转发', '轉寄', '返信', '転送', '회신', '답장', '전달', 'جواب',
];
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const PREFIX_RE = new RegExp('^\\s*(?:\\[[^\\]]*\\]\\s*)*(?:' + PREFIXES.map(esc).join('|') + ')\\s*(?:\\[\\d+\\]|\\(\\d+\\)|\\d+)?\\s*[:：]', 'iu');

function subjectReason(subject) {
  if (subject == null) return null;
  const s = String(subject).normalize('NFKC');
  if (PREFIX_RE.test(s)) return 'Subject starts like a reply or forward ("' + s.trim().slice(0, 40) + '")';
  return null;
}

function decodeSubject(v) {
  if (!/=\?/.test(v)) return v;
  return decodeWords(v);
}

// Unfolded header blocks of a raw RFC 822 message. Throws when there is no usable header.
function headerBlocks(raw) {
  const s = Buffer.isBuffer(raw) ? raw.toString('binary') : String(raw == null ? '' : raw);
  let i = s.indexOf('\r\n\r\n'); if (i < 0) i = s.indexOf('\n\n');
  const head = i < 0 ? s : s.slice(0, i);
  const blocks = [];
  for (const l of head.split(/\r?\n/)) {
    if (/^[ \t]/.test(l) && blocks.length) blocks[blocks.length - 1] += ' ' + l.trim();
    else if (l.length) blocks.push(l);
  }
  const out = [];
  for (const b of blocks) {
    const c = b.indexOf(':');
    if (c <= 0) throw new Error('malformed header line');
    out.push({ name: b.slice(0, c).trim().toLowerCase(), value: b.slice(c + 1).trim() });
  }
  if (!out.length) throw new Error('no headers');
  return out;
}

const THREAD_HEADERS = new Set(['in-reply-to', 'references', 'thread-index', 'thread-topic', 'x-forwarded-message-id', 'resent-from', 'resent-to', 'resent-message-id', 'resent-date']);

function extractMessageIds(val) {
  if (!val) return [];
  const matches = String(val).match(/<[^<>\s]+>/g);
  return matches ? matches : (String(val).trim() ? [String(val).trim()] : []);
}

// Inspects a raw RFC 822 draft (plus optional parsed subject) and returns reply metadata.
function inspectReply(raw, subject) {
  let hs = [];
  try { hs = headerBlocks(raw); } catch (e) {
    const sr = subjectReason(subject);
    return { isReply: !!sr, reason: sr, inReplyTo: null, references: [] };
  }
  let inReplyTo = null;
  const references = [];
  let reason = null;
  for (const h of hs) {
    if (h.name === 'in-reply-to' && h.value) {
      const ids = extractMessageIds(h.value);
      if (ids.length && !inReplyTo) inReplyTo = ids[0];
    }
    if (h.name === 'references' && h.value) {
      for (const id of extractMessageIds(h.value)) if (!references.includes(id)) references.push(id);
    }
    if (!reason && THREAD_HEADERS.has(h.name) && h.name !== 'thread-topic' && h.value) {
      reason = 'Draft is a reply (' + h.name.replace(/(^|-)\w/g, m => m.toUpperCase()) + ' header)';
    }
  }
  if (!reason) {
    const subs = hs.filter(h => h.name === 'subject');
    if (subs.length) {
      try {
        const v = decodeSubject(Buffer.from(subs[0].value, 'binary').toString('utf8'));
        reason = subjectReason(v);
      } catch (e) {
        reason = subjectReason(subject);
      }
    } else if (subject) {
      reason = subjectReason(subject);
    }
  }
  return { isReply: !!reason, reason, inReplyTo, references };
}

// Returns null when this raw message is a plain new email, otherwise a reason string.
function rawReplyReason(raw) {
  return inspectReply(raw).reason;
}

// For nodemailer message objects (letter batches, test sends).
function messageReplyReason(msg) {
  if (!msg || typeof msg !== 'object') return null;
  if (msg.raw != null) return rawReplyReason(msg.raw);
  if (msg.inReplyTo || msg.references) return 'Message is a reply (In-Reply-To/References)';
  if (msg.headers) {
    const entries = Array.isArray(msg.headers) ? msg.headers.map(h => [h.key, h.value]) : Object.entries(msg.headers);
    for (const [k, v] of entries) if (THREAD_HEADERS.has(String(k).toLowerCase()) && v) return 'Message is a reply (' + k + ' header)';
  }
  return subjectReason(msg.subject);
}

class ReplyBlocked extends Error { constructor(reason) { super(reason); this.replyBlocked = true; } }

module.exports = { subjectReason, rawReplyReason, messageReplyReason, inspectReply, extractMessageIds, ReplyBlocked, headerBlocks };
