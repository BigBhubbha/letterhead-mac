// Reply detection, labeling metadata, and end-to-end reply sending over IMAP + SMTP.
// Local only: in-process hoodiecrow IMAP and a local mock SMTP transport. No real mail.
const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const hoodiecrow = require('hoodiecrow-imap');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const E = require('../src/engine'), D = require('../src/drafts'), G = require('../src/replyguard');
const { Scheduler } = require('../src/scheduler');

// ---------- 1. detection ----------
const yes = ['Re: hi', 'RE: hi', 're:hi', 'Re[2]: x', 'RE(3): x', 'Fwd: x', 'FW: x', '[lab] Re: x', 'AW: Frage', 'SV: hej', 'Odp: x', 'RIF: x', 'Antw: x', 'Ответ: x', '回复：你好', '答复: x', '返信: x', '회신: x', 'رد: x', 'Re：x'];
const no = ['Hello', 'Research question', 'Regarding your paper', 'Interested in your work on BCI', 'Summer research assistant, inner speech decoding', 'Reaching out', 'Fwding is not a word', 'Resume attached', ''];
for (const s of yes) assert(G.subjectReason(s), 'should detect reply subject ' + s);
for (const s of no) assert(!G.subjectReason(s), 'should not flag normal subject ' + s);

const r1 = G.inspectReply('To: a@b.example\r\nIN-REPLY-TO: <x@y>\r\nSubject: Hello\r\n\r\nbody');
assert.strictEqual(r1.isReply, true, 'uppercase In-Reply-To');
assert.strictEqual(r1.inReplyTo, '<x@y>');

const r2 = G.inspectReply('To: a@b.example\r\nreferences:\r\n <x@y>\r\n <z@y>\r\nSubject: Hello\r\n\r\nbody');
assert.strictEqual(r2.isReply, true, 'folded lowercase References');
assert.deepStrictEqual(r2.references, ['<x@y>', '<z@y>']);

assert(G.inspectReply('To: a@b.example\nSubject: =?UTF-8?B?UmU6IGhp?=\n\nbody').isReply, 'encoded subject Re:');
assert.strictEqual(G.inspectReply('To: a@b.example\r\nSubject: Hello there\r\n\r\nbody').isReply, false, 'normal new email');
assert(G.messageReplyReason({ subject: 'Hi', inReplyTo: '<x@y>' }));
assert(G.messageReplyReason({ subject: 'Hi', headers: { 'In-Reply-To': '<x@y>' } }));
assert.strictEqual(G.messageReplyReason({ subject: 'Hi Ada', text: 'x' }), null);
console.log('detection ok:', yes.length, 'reply subjects detected,', no.length, 'normal subjects clean, headers & encoding ok');

// ---------- 2. prepareRaw RFC 5322 threading ----------
const acct = { host: '127.0.0.1', port: 2599, security: 'none', user: 'tester@example.com', pass: 'abcdabcdabcdabcd', fromEmail: 'tester@example.com', fromName: 'Shabd Warar', imapHost: '127.0.0.1', imapPort: 1190, imapSecurity: 'none' };

// In-Reply-To without References -> synthesizes References
const rawIrtOnly = D.prepareRaw(
  'From: Shabd <tester@example.com>\r\nTo: prof@uni.edu\r\nSubject: Re: Paper\r\nIn-Reply-To: <orig-1@uni.edu>\r\nX-GM-THRID: 99999\r\n\r\nThanks!',
  acct
).toString('utf8');
assert(/In-Reply-To: <orig-1@uni\.edu>/i.test(rawIrtOnly), 'In-Reply-To preserved');
assert(/References: <orig-1@uni\.edu>/i.test(rawIrtOnly), 'References synthesized from In-Reply-To');
assert(!/X-GM-THRID/i.test(rawIrtOnly), 'Gmail draft header dropped');

// References without In-Reply-To -> synthesizes In-Reply-To from last reference
const rawRefOnly = D.prepareRaw(
  'From: Shabd <tester@example.com>\r\nTo: prof@uni.edu\r\nSubject: Re: Paper\r\nReferences: <root@uni.edu>\r\n <mid@uni.edu>\r\n\r\nSounds good.',
  acct
).toString('utf8');
assert(/References: <root@uni\.edu>\r\n <mid@uni\.edu>/i.test(rawRefOnly), 'folded References preserved');
assert(/In-Reply-To: <mid@uni\.edu>/i.test(rawRefOnly), 'In-Reply-To synthesized from last reference');
console.log('prepareRaw threading ok');

// ---------- 3. end to end over IMAP with mock SMTP ----------
const FROM = 'From: Shabd <tester@example.com>';
const mk = (h, b = 'Hello there.') => ({ raw: [FROM, ...h, 'Content-Type: text/plain; charset=utf-8'].join('\r\n') + '\r\n\r\n' + b, flags: ['\\Draft'], internaldate: new Date() });

const BOUNDARY = '----=_Part_Reply_12345';
const fullGmailReplyRaw = [
  FROM,
  'To: prof@uni.edu',
  'Cc: mentor@uni.edu',
  'Bcc: archive@example.com',
  'Subject: Re: Summer Research Position',
  'Message-ID: <draft-gmail-reply@mail.gmail.com>',
  'In-Reply-To: <prof-msg-2@uni.edu>',
  'References: <root-msg-1@uni.edu>',
  ' <prof-msg-2@uni.edu>',
  'X-GM-THRID: 18123456789',
  'MIME-Version: 1.0',
  `Content-Type: multipart/mixed; boundary="${BOUNDARY}"`,
  '',
  `--${BOUNDARY}`,
  'Content-Type: text/html; charset=utf-8',
  '',
  '<p>Thank you! Attached is my updated resume.</p><div class="gmail_quote">On Thu, Prof wrote: ...</div>',
  `--${BOUNDARY}`,
  'Content-Type: application/pdf; name="resume.pdf"',
  'Content-Disposition: attachment; filename="resume.pdf"',
  'Content-Transfer-Encoding: base64',
  '',
  Buffer.from('%PDF-1.4 fake pdf bytes').toString('base64'),
  `--${BOUNDARY}--`,
].join('\r\n');

const drafts = [
  mk(['To: new@ok.example', 'Subject: Question about your decoder paper', 'Message-ID: <new-1@x>']),                                    // 1 normal
  mk(['To: hdr@reply.example', 'Subject: Following up', 'in-reply-to:', ' <orig@lab.example>', 'Message-ID: <hdr-1@x>']),              // 2 header-only reply
  mk(['To: subj@reply.example', 'Subject: RE: your paper', 'Message-ID: <subj-1@x>']),                                                 // 3 subject-only reply
  mk(['To: later@edit.example', 'Subject: Intro', 'Message-ID: <edit-1@x>']),                                                          // 4 edited into reply later
  { raw: fullGmailReplyRaw, flags: ['\\Draft'], internaldate: new Date() },                                                          // 5 full Gmail reply + Cc/Bcc/PDF
];
const storage = { INBOX: { messages: [] }, '': { separator: '/', folders: { '[Gmail]': { flags: ['\\Noselect'], folders: { Drafts: { 'special-use': '\\Drafts', messages: drafts }, 'Sent Mail': { 'special-use': '\\Sent', messages: [] } } } } } };
const port = 1190;
const server = hoodiecrow({ plugins: ['ID', 'ENABLE', 'NAMESPACE', 'UNSELECT', 'UIDPLUS', 'SPECIAL-USE', 'LITERALPLUS', 'MOVE'], storage, users: { 'tester@example.com': { password: 'abcdabcdabcdabcd' } } });
const sent = [];
const factory = () => ({ sendMail: async m => { sent.push(m); return { messageId: '<sent-' + sent.length + '@t>' }; }, close() {} });
const mem = () => { let n = 0; return { count: () => n, record: () => n++ }; };
const done = c => new Promise(r => { const f = u => { if (['done', 'cancelled'].includes(u.state) && !u.item) { c.off('update', f); r(u); } }; c.on('update', f); });

(async () => {
  await new Promise(r => server.listen(port, '127.0.0.1', r));
  const L = await D.listDrafts(acct);
  const by = s => L.drafts.find(d => d.subject === s);
  assert.strictEqual(by('Question about your decoder paper').isReply, false, 'normal draft isReply=false');
  assert.strictEqual(by('Following up').isReply, true, 'header-only reply isReply=true');
  assert.strictEqual(by('Following up').inReplyTo, '<orig@lab.example>');
  assert.strictEqual(by('RE: your paper').isReply, true, 'subject-only reply isReply=true');
  assert.strictEqual(by('Intro').isReply, false);
  assert.strictEqual(by('Re: Summer Research Position').isReply, true, 'full Gmail reply isReply=true');
  assert.strictEqual(by('Re: Summer Research Position').inReplyTo, '<prof-msg-2@uni.edu>');
  assert.deepStrictEqual(by('Re: Summer Research Position').references, ['<root-msg-1@uni.edu>', '<prof-msg-2@uni.edu>']);
  console.log('listDrafts ok: replies labeled with isReply/inReplyTo/references, normal drafts clean');

  // Queue all 5 drafts plus a legacy item without metadata and a missing UID item
  const items = L.drafts.map(d => ({
    email: d.recipients[0],
    fields: { subject: d.subject, isReply: d.isReply },
    meta: { uid: d.uid, messageId: d.messageId, subject: d.subject, recipients: d.recipients, isReply: d.isReply, inReplyTo: d.inReplyTo },
  }));
  items.push({ email: 'legacy@x.example', fields: {}, meta: null });
  items.push({ email: 'gone@x.example', fields: {}, meta: { uid: 9999, recipients: ['gone@x.example'] } });

  // Edit draft 4 into a reply after queueing (new UID, same Message-ID, added References)
  const cl = new ImapFlow({ ...D.imapOptions(acct) }); await cl.connect();
  const edit = by('Intro');
  await cl.append('[Gmail]/Drafts', [FROM, 'To: later@edit.example', 'Subject: Intro', 'Message-ID: <edit-1@x>', 'References: <thread@lab.example>', '', 'now a reply'].join('\r\n'), ['\\Draft']);
  const lock = await cl.getMailboxLock('[Gmail]/Drafts'); await cl.messageDelete(String(edit.uid), { uid: true }); lock.release();

  const c = new E.Campaign({
    account: acct, mode: 'burst', usage: mem(), dailyCap: 0, recipients: items, transportFactory: factory,
    ...D.campaignHooks(acct, { folder: L.folder, sentFolder: L.sentFolder, gmail: true, deleteDraft: true, saveSent: true }),
  });
  const logs = [];
  c.on('log', l => logs.push(l));
  c.start();
  let u = await done(c);
  console.log('  run stats:', JSON.stringify(u.stats));
  assert.strictEqual(sent.length, 5, 'all 5 valid drafts (including all 4 replies) sent');
  assert.strictEqual(u.stats.sent, 5);
  assert.strictEqual(u.stats.blocked, 0, 'no replies blocked');
  assert.strictEqual(u.stats.failed, 2, 'only legacy-null and missing-UID failed');

  // Verify the full Gmail reply payload sent to SMTP!
  const gmailSent = sent.find(m => m.envelope.to.includes('prof@uni.edu'));
  assert(gmailSent, 'full Gmail reply reached SMTP');
  assert.deepStrictEqual(gmailSent.envelope.to, ['prof@uni.edu', 'mentor@uni.edu', 'archive@example.com'], 'To + Cc + Bcc in SMTP envelope');
  const parsed = await simpleParser(gmailSent.raw);
  assert.strictEqual(parsed.subject, 'Re: Summer Research Position');
  assert.strictEqual(parsed.inReplyTo, '<prof-msg-2@uni.edu>', 'In-Reply-To intact in SMTP MIME');
  assert.deepStrictEqual(parsed.references, ['<root-msg-1@uni.edu>', '<prof-msg-2@uni.edu>'], 'References chain intact in SMTP MIME');
  assert(!/^Bcc:/im.test(gmailSent.raw.toString('utf8')), 'Bcc stripped from raw headers');
  assert(parsed.html && parsed.html.includes('gmail_quote'), 'HTML quoted reply preserved');
  assert.strictEqual(parsed.attachments.length, 1, 'PDF attachment preserved');
  assert.strictEqual(parsed.attachments[0].filename, 'resume.pdf');
  assert.strictEqual(parsed.attachments[0].content.toString('utf8'), '%PDF-1.4 fake pdf bytes');

  // Verify header-only reply synthesized References and edited-into-reply synthesized In-Reply-To
  const hdrSent = sent.find(m => m.envelope.to.includes('hdr@reply.example'));
  const hdrParsed = await simpleParser(hdrSent.raw);
  assert.strictEqual(hdrParsed.inReplyTo, '<orig@lab.example>');
  assert.deepStrictEqual([].concat(hdrParsed.references), ['<orig@lab.example>']);

  const editSent = sent.find(m => m.envelope.to.includes('later@edit.example'));
  const editParsed = await simpleParser(editSent.raw);
  assert.strictEqual(editParsed.inReplyTo, '<thread@lab.example>');
  assert.strictEqual(c.items.find(i => i.email === 'later@edit.example').meta.isReply, true, 'edited-into-reply marked isReply=true');

  // Verify logs say "Reply sent." for replies and "Sent." for new emails
  assert(logs.some(l => l.kind === 'sent' && l.email === 'prof@uni.edu' && l.text === 'Reply sent.'), 'reply log message');
  assert(logs.some(l => l.kind === 'sent' && l.email === 'new@ok.example' && l.text === 'Sent.'), 'new draft log message');

  // Verify all 5 sent drafts were deleted from [Gmail]/Drafts
  const after = await D.listDrafts(acct);
  assert.strictEqual(after.drafts.length, 0, 'all sent drafts removed from Drafts folder');
  console.log('end-to-end IMAP -> SMTP reply sending & cleanup ok');

  // ---------- 4. Scheduler drafts batch with replies ----------
  await cl.append('[Gmail]/Drafts', [FROM, 'To: sched-reply@uni.edu', 'Subject: Re: Lab Meeting', 'In-Reply-To: <mtg-1@uni.edu>', 'References: <mtg-1@uni.edu>', '', 'See you at 3pm!'].join('\r\n'), ['\\Draft']);
  await cl.logout();
  const L2 = await D.listDrafts(acct);
  assert.strictEqual(L2.drafts.length, 1);
  assert.strictEqual(L2.drafts[0].isReply, true);

  const tmpFile = path.join(os.tmpdir(), 'lh-reply-sched-' + Date.now() + '.json');
  const now = Date.now();
  const sched = new Scheduler({
    file: tmpFile, autoTick: false, now: () => now,
    getAccount: () => acct,
    getSetting: (k, def) => (k === 'delDraft' ? true : k === 'saveSent' ? false : def),
    usage: mem(),
    hooksFor: (a, cfg) => ({ ...D.campaignHooks(a, cfg), transportFactory: factory }),
  });
  sent.length = 0;
  const saved = sched.upsert({
    name: 'Reply batch',
    kind: 'drafts',
    drafts: { folder: L2.folder, sentFolder: L2.sentFolder, gmail: true, items: L2.drafts.map(d => ({ uid: d.uid, messageId: d.messageId, subject: d.subject, recipients: d.recipients, isReply: d.isReply, inReplyTo: d.inReplyTo })) },
    scheduledAt: now,
    mode: 'burst',
  });
  assert.strictEqual(saved.replyCount, 1, 'publicBatch exposes replyCount=1');
  sched.tick();
  await new Promise(r => setTimeout(r, 600));
  if (sent.length !== 1) console.log('DEBUG sched:', JSON.stringify(sched.list()[0]));
  assert.strictEqual(sent.length, 1, 'scheduled reply batch sent');
  const schedParsed = await simpleParser(sent[0].raw);
  assert.strictEqual(schedParsed.inReplyTo, '<mtg-1@uni.edu>');
  assert.strictEqual(sched.list()[0].status, 'done');
  assert.strictEqual(sched.list()[0].replyCount, 1);
  try { fs.unlinkSync(tmpFile); fs.unlinkSync(tmpFile + '.journal'); } catch (e) {}
  console.log('scheduler reply batch ok');

  // ---------- 5. merge batches and test sends allow replies ----------
  sent.length = 0;
  const tpl = { subject: '{{prefix|Hello}} {{name}}', body: 'Hi {{name}}' };
  const m = new E.Campaign({
    account: acct, mode: 'burst', usage: mem(), template: tpl, transportFactory: factory,
    recipients: [{ email: 'a@ok.example', fields: { name: 'Ada' } }, { email: 'b@ok.example', fields: { prefix: 'Re:', name: 'Bo' } }],
  });
  m.start(); u = await done(m);
  assert.strictEqual(sent.length, 2, 'merge batch allows Re: subject');
  assert.strictEqual(u.stats.blocked, 0);
  const t = await E.sendTest(acct, { subject: 'Re: {{x}}', body: 'b' }, { x: 'y' }, factory);
  assert(t.ok && sent.length === 3, 'test send allows Re: subject');
  console.log('merge & test send ok');

  // ---------- 6. real local SMTPServer wire-level reply send ----------
  const { SMTPServer } = require('smtp-server');
  const received = [];
  const smtpPort = 2591;
  const smtp = new SMTPServer({
    disabledCommands: ['STARTTLS'],
    onAuth(auth, session, cb) { cb(null, { user: auth.username }); },
    onData(stream, session, cb) {
      const chunks = [];
      stream.on('data', ch => chunks.push(ch));
      stream.on('end', () => {
        received.push({ envelope: session.envelope, raw: Buffer.concat(chunks) });
        cb(null);
      });
    },
  });
  await new Promise(r => smtp.listen(smtpPort, '127.0.0.1', r));
  const cl2 = new ImapFlow({ ...D.imapOptions(acct) }); await cl2.connect();
  await cl2.append('[Gmail]/Drafts', fullGmailReplyRaw, ['\\Draft']);
  await cl2.logout();
  const L3 = await D.listDrafts(acct);
  assert.strictEqual(L3.drafts.length, 1);
  const wireAcct = { ...acct, port: smtpPort };
  const wireCamp = new E.Campaign({
    account: wireAcct, mode: 'burst', usage: mem(), dailyCap: 0,
    recipients: [{ email: 'prof@uni.edu', fields: { subject: L3.drafts[0].subject, isReply: true }, meta: { uid: L3.drafts[0].uid, messageId: L3.drafts[0].messageId, subject: L3.drafts[0].subject, recipients: L3.drafts[0].recipients, isReply: true, inReplyTo: L3.drafts[0].inReplyTo } }],
    ...D.campaignHooks(wireAcct, { folder: L3.folder, sentFolder: L3.sentFolder, gmail: true, deleteDraft: true, saveSent: false }),
  });
  wireCamp.start();
  const wu = await done(wireCamp);
  await new Promise(r => smtp.close(r));
  assert.strictEqual(wu.stats.sent, 1, 'wire SMTP sent reply');
  assert.strictEqual(received.length, 1, 'SMTPServer received 1 message');
  assert.deepStrictEqual(received[0].envelope.rcptTo.map(x => x.address), ['prof@uni.edu', 'mentor@uni.edu', 'archive@example.com']);
  const wireParsed = await simpleParser(received[0].raw);
  assert.strictEqual(wireParsed.subject, 'Re: Summer Research Position');
  assert.strictEqual(wireParsed.inReplyTo, '<prof-msg-2@uni.edu>');
  assert.deepStrictEqual(wireParsed.references, ['<root-msg-1@uni.edu>', '<prof-msg-2@uni.edu>']);
  assert.strictEqual(wireParsed.attachments.length, 1);
  assert.strictEqual(wireParsed.attachments[0].filename, 'resume.pdf');
  console.log('real SMTPServer wire-level reply transmission ok');

  console.log('\nALL REPLY SENDING TESTS PASSED');
  process.exit(0);
})().catch(e => { console.error('FAIL', e); process.exit(1); });
