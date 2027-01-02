// Every person gets their own @recruiterv.com address: first.last, and for
// people who share a name, first.last.<end of their account id>. Addresses are
// stored once assigned (platform_addresses, doc id = the address) so they never
// move from one person to another. "Person" = login email, so someone with a
// recruiter and a coach account has one address.

const DOMAIN = '@recruiterv.com';
const clean = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const lower = (s) => String(s || '').toLowerCase().trim();

const baseAddress = (name) => {
  const parts = String(name || '').trim().split(/\s+/);
  const first = clean(parts[0]) || 'recruiter';
  const last = clean(parts[1]);
  return (last ? `${first}.${last}` : first) + DOMAIN;
};

// Same order as resolveUser, so the name used here is the one the person signs in with.
const SOURCES = ['recruiter_db', 'google_users', 'admin_db', 'coach_db', 'expert_db'];

const millis = (v) => {
  if (!v) return Infinity;
  const ms = v.toMillis ? v.toMillis() : new Date(v).getTime();
  return Number.isFinite(ms) ? ms : Infinity;
};

const loadPeople = async (db) => {
  const people = new Map();
  for (const source of SOURCES) {
    const snap = await db.collection(source).get();
    for (const doc of snap.docs) {
      const d = doc.data();
      const email = lower(d.email);
      if (!email || d.isVerified === false) continue;
      // admin_db also holds admins and ClientSPOCs; only vendors get a derived address.
      if (source === 'admin_db' && lower(d.roleCategory || d.role) !== 'vendor') continue;
      const created = millis(d.createdAt || d.registrationDate);
      const known = people.get(email);
      if (known) known.created = Math.min(known.created, created);
      else people.set(email, { email, id: doc.id, name: d.name || '', created, access: false });
    }
  }
  const access = await db.collection('inbox_access').get();
  for (const doc of access.docs) {
    const person = people.get(lower(doc.id));
    if (person && doc.data().enabled === true) person.access = true;
  }
  return people;
};

// Who gets the plain address when a name is shared: Inbox users, then the oldest account.
const byPriority = (a, b) =>
  (b.access - a.access) || (a.created === b.created ? 0 : a.created - b.created) || a.email.localeCompare(b.email);

// Candidate addresses for one person, best first.
const choices = (person) => {
  const base = baseAddress(person.name);
  const local = base.slice(0, -DOMAIN.length);
  const id = clean(person.id) || clean(person.email);
  return [base, ...[4, 6, 8, id.length].map((n) => `${local}.${id.slice(-n)}${DOMAIN}`)];
};

const assignedTo = async (db, email) => {
  const snap = await db.collection('platform_addresses').where('loginEmail', '==', email).get();
  // Shortest first: if two requests ever raced, everyone settles on the same one.
  return snap.docs.map((d) => d.id).sort((a, b) => a.length - b.length || a.localeCompare(b))[0] || null;
};

const claim = async (db, person) => {
  const existing = await assignedTo(db, person.email);
  if (existing) return existing;
  for (const address of choices(person)) {
    const ref = db.collection('platform_addresses').doc(address);
    try {
      await ref.create({ address, loginEmail: person.email, ownerId: person.id, name: person.name, createdAt: new Date() });
      return address;
    } catch (err) {
      if (!(await ref.get()).exists) throw err;   // a real failure, not "already taken"
    }
  }
  throw new Error(`No free address for ${person.name}`);
};

// Assign everyone who shares this plain address, in priority order.
const settle = async (db, people, base) => {
  const group = [...people.values()].filter((p) => baseAddress(p.name) === base).sort(byPriority);
  for (const person of group) await claim(db, person);
};

// The address of a signed-in account.
const addressFor = async (db, { id, name, email }) => {
  const login = lower(email);
  if (!login) return baseAddress(name);
  const existing = await assignedTo(db, login);
  if (existing) return existing;
  const people = await loadPeople(db);
  if (!people.has(login)) people.set(login, { email: login, id, name: name || '', created: Infinity, access: false });
  await settle(db, people, baseAddress(people.get(login).name));
  return assignedTo(db, login);
};

// Who owns an address, for incoming mail. Returns { ownerId, name, loginEmail } or null.
const ownerOf = async (db, address) => {
  const ref = db.collection('platform_addresses').doc(lower(address));
  let doc = await ref.get();
  if (!doc.exists) {
    await settle(db, await loadPeople(db), lower(address));
    doc = await ref.get();
  }
  return doc.exists ? doc.data() : null;
};

module.exports = { baseAddress, loadPeople, byPriority, choices, addressFor, ownerOf };
