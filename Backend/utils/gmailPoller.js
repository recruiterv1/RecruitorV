const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');

// Mail written straight to a user's @recruiterv.com address reaches this mailbox
// by forwarding (Hostinger catch-all → Gmail). Forwarding keeps To/Cc; BCC'd
// mail only names the address in the delivery headers.
const DELIVERY_HEADERS = ['delivered-to', 'x-original-to', 'envelope-to', 'x-forwarded-to'];
function platformRecipients(parsed) {
  const found = [...(parsed.to?.value || []), ...(parsed.cc?.value || [])].map(a => a.address || '');
  for (const h of (parsed.headerLines || [])) {
    if (!DELIVERY_HEADERS.includes(h.key)) continue;
    found.push(...(h.line.slice(h.line.indexOf(':') + 1).match(/[^\s<>,;:"']+@[^\s<>,;:"']+/g) || []));
  }
  return [...new Set(found.map(a => a.trim().toLowerCase())
    .filter(a => a.endsWith('@recruiterv.com') && a !== 'noreply@recruiterv.com'))];
}

async function fetchGmailReplies() {
  const user = process.env.GMAIL_REPLY_USER || 'recruiterv.replies@gmail.com';
  const pass = process.env.GMAIL_REPLY_PASS;

  if (!pass) throw new Error('GMAIL_REPLY_PASS not configured');

  const client = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user, pass },
    logger: false,
  });

  await client.connect();
  const results = [];

  try {
    const lock = await client.getMailboxLock('INBOX');
    try {
      const uids = await client.search({ seen: false }, { uid: true });
      console.log(`gmailPoller: ${uids.length} unseen message(s)`);

      if (uids.length > 0) {
        const processedUids = [];

        // Collect all messages first, mark seen after — flagging inside fetch loop deadlocks IMAP
        for await (const msg of client.fetch(uids, { source: true }, { uid: true })) {
          try {
            const parsed = await simpleParser(msg.source);
            const toList = [...(parsed.to?.value || []), ...(parsed.cc?.value || [])];

            const message = {
              from: parsed.from?.value?.[0]?.address || '',
              fromName: parsed.from?.value?.[0]?.name || '',
              subject: parsed.subject || '(no subject)',
              body: parsed.html || (parsed.text
                ? `<pre style="font-family:inherit;white-space:pre-wrap">${parsed.text}</pre>`
                : '(empty)'),
              messageId: parsed.messageId || `gmail-uid-${msg.uid}`,
            };
            let isReply = false;

            for (const addr of toList) {
              const m = (addr.address || '').match(/^recruiterv\.replies\+([^@+]+)@gmail\.com$/i);
              if (m) {
                console.log(`gmailPoller: reply from ${parsed.from?.text} → recruiterId ${m[1]}`);
                results.push({ recruiterId: m[1], ...message });
                isReply = true;
                break;
              }
            }

            const directTo = isReply ? [] : platformRecipients(parsed);
            if (directTo.length) {
              results.push({ directTo, files: parsed.attachments || [], ...message });
            }
          } catch (e) {
            console.error('gmailPoller: parse error uid', msg.uid, e.message);
          }
          processedUids.push(msg.uid);
        }

        // Mark all processed messages as seen after fetch loop completes
        if (processedUids.length > 0) {
          await client.messageFlagsAdd(processedUids, ['\\Seen'], { uid: true });
          console.log(`gmailPoller: marked ${processedUids.length} message(s) as seen`);
        }
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout();
  }

  return results;
}

module.exports = { fetchGmailReplies, platformRecipients };
