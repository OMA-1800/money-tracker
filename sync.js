// Sync: share one set of records between phones through Firebase (Firestore + email login).
// Without sync the app works exactly as before: everything stays in this phone's localStorage.
//
// How it works
// - A "book" (books/{id}) lists its members. Records live in books/{id}/items, one doc per
//   record, debt, goal, transfer, account or budget, plus one "meta" doc (quick picks, start).
// - The phone keeps the hash of every item as it last agreed with the server ("base").
//   Anything that differs from base was changed on this phone and is sent up; everything
//   else follows the server. So two people can add records at the same time without losing any.
// - The Firebase code only loads when sync is used, so the app still opens offline.

const FB_VER = '10.14.1';
const CFG = {
  apiKey: 'AIzaSyCsxsTGoowkTCYXSBE-kHviy4hoT2_rolY',
  authDomain: 'money-tracker-sync-79ce9.firebaseapp.com',
  projectId: 'money-tracker-sync-79ce9',
  storageBucket: 'money-tracker-sync-79ce9.firebasestorage.app',
  messagingSenderId: '498110849359',
  appId: '1:498110849359:web:8ede058734f9c42674253a'
};
const BASE_KEY = 'moneytracker.base';
const BACKUP_KEY = 'moneytracker.beforeSync';
const LAST_KEY = 'moneytracker.lastBook';

// Shared with index.html, which draws the Settings card from it.
const SY = window.SYNC = { loading: false, user: null, book: null, code: null, names: {}, status: 'off', msg: '', busy: false };

let fb = null;            // { A: auth module, F: firestore module, auth, db }
let base = new Map();     // item id -> hash, as last agreed with the server
let fresh = false;        // just joined: take the server's data as it is
let unsubItems = null, unsubBook = null;

let fbP = null;
function loadFb() {
  return fbP ??= (async () => {
    if (window.__fbMock) return (fb = window.__fbMock); // used only by tests
    const u = n => `https://www.gstatic.com/firebasejs/${FB_VER}/firebase-${n}.js`;
    const [app, A, F] = await Promise.all([import(u('app')), import(u('auth')), import(u('firestore'))]);
    const a = app.initializeApp(CFG);
    let db;
    try { db = F.initializeFirestore(a, { localCache: F.persistentLocalCache({ tabManager: F.persistentMultipleTabManager() }) }); }
    catch (e) { db = F.getFirestore(a); }
    return (fb = { A, F, auth: A.getAuth(a), db });
  })().catch(e => { fbP = null; throw e; });
}

// ---------- items ----------
// JSON with sorted keys, so the same data always gives the same text.
const stable = v => v === null || typeof v !== 'object' ? (JSON.stringify(v) ?? 'null')
  : Array.isArray(v) ? '[' + v.map(stable).join(',') + ']'
  : '{' + Object.keys(v).filter(k => v[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}';
function hash(s) { // cyrb53
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
const plain = o => JSON.parse(JSON.stringify(o));

// This phone's data as items: id -> { k, d }
function localItems() {
  const m = new Map(), put = (id, k, d) => m.set(id, { k, d: plain(d) });
  S.tx.forEach(x => put('tx_' + x.id, 'tx', x));
  S.transfers.forEach(x => put('tr_' + x.id, 'tr', x));
  S.debts.forEach(x => put('debt_' + x.id, 'debt', x));
  S.goals.forEach(x => put('goal_' + x.id, 'goal', x));
  (S.products || []).forEach(x => put('prod_' + x.id, 'prod', x));
  (S.recurring || []).forEach(x => put('rec_' + x.id, 'rec', x));
  S.accounts.forEach((x, i) => put('acc_' + x.id, 'acc', { ...x, ord: i }));
  S.budgets.forEach(x => put('bud_' + encodeURIComponent(x.cat.toLowerCase()), 'bud', x));
  put('meta', 'meta', { cats: S.cats, start: S.start ?? null, cur: S.cur || null, rates: S.rates || {} });
  return m;
}
function applyItems(items) {
  const all = [...items.values()], of = k => all.filter(x => x.k === k).map(x => plain(x.d));
  S.tx = of('tx'); S.transfers = of('tr'); S.debts = of('debt'); S.goals = of('goal'); S.budgets = of('bud'); S.products = of('prod'); S.recurring = of('rec');
  const accs = of('acc').sort((a, b) => (a.ord ?? 0) - (b.ord ?? 0)).map(({ ord, ...a }) => a);
  if (accs.length) S.accounts = accs;
  const meta = items.get('meta');
  if (meta) { S.cats = plain(meta.d.cats); S.start = meta.d.start ?? null; if (meta.d.cur) S.cur = meta.d.cur; else delete S.cur; S.rates = plain(meta.d.rates || {}); }
  localStorage.setItem(KEY, JSON.stringify(S)); // not save(): that would push again
}
function saveBase() {
  localStorage.setItem(BASE_KEY, JSON.stringify({ book: SY.book, h: Object.fromEntries(base) }));
}
function loadBase(book) {
  try { const b = JSON.parse(localStorage.getItem(BASE_KEY)); if (b && b.book === book) return new Map(Object.entries(b.h)); } catch (e) {}
  return new Map();
}

// Merge: what changed on this phone (vs base) wins; everything else follows the server.
// server = null means "nothing new from the server, just send my changes".
function reconcile(server) {
  if (!fb || !SY.book || !SY.user) return;
  const { F, db } = fb;
  const local = localItems();
  const ids = new Set([...local.keys(), ...base.keys(), ...(server ? server.keys() : [])]);
  const result = new Map(), writes = [];
  let differsFromLocal = false;
  for (const id of ids) {
    const l = local.get(id), ls = l ? stable(l) : null, lh = l ? hash(ls) : null;
    const changedHere = lh !== (base.get(id) ?? null);
    if (changedHere || !server) {
      if (l) result.set(id, l);
      const s = server ? server.get(id) : undefined;
      const same = server && (s ? stable(s) === ls : !l);
      if (changedHere && !same) writes.push([id, l]);
    } else {
      const s = server.get(id);
      if (s) result.set(id, s);
      if ((s ? stable(s) : null) !== ls) differsFromLocal = true;
    }
  }
  if (writes.length) {
    const col = F.collection(db, 'books', SY.book, 'items');
    let batch = F.writeBatch(db), n = 0;
    const commits = [], flush = () => { commits.push(batch.commit()); batch = F.writeBatch(db); n = 0; };
    for (const [id, v] of writes) {
      if (v) batch.set(F.doc(col, id), { k: v.k, d: v.d, t: F.serverTimestamp(), by: SY.user.uid });
      else batch.delete(F.doc(col, id));
      if (++n >= 400) flush();
    }
    if (n) flush();
    Promise.all(commits).catch(err => { console.error(err); setStatus('error', err.code === 'permission-denied' ? 'This phone is no longer allowed in the shared book.' : 'Could not save to the cloud.'); });
  }
  base = new Map([...result].map(([id, v]) => [id, hash(stable(v))]));
  saveBase();
  if (differsFromLocal) { applyItems(result); window.afterRemote?.(); }
}

// index.html calls this after every save().
window.syncPush = () => { if (SY.book && SY.user && fb && !fresh) reconcile(null); };

// ---------- status ----------
function setStatus(st, msg) {
  SY.status = st; SY.msg = msg || '';
  const dot = document.getElementById('syncDot');
  if (dot) {
    dot.hidden = !SY.book;
    dot.className = 'syncdot ' + st;
    dot.textContent = { synced: 'Synced', saving: 'Saving…', offline: 'Offline', error: 'Sync error', connecting: 'Connecting…' }[st] || '';
  }
  if (view === 'set') rerender();
}
function rerender() {
  const a = document.activeElement;
  if (a && document.getElementById('main').contains(a) && /INPUT|SELECT|TEXTAREA/.test(a.tagName)) return;
  render();
}

// ---------- connect ----------
function connect(book, code, isFresh) {
  const { F, db } = fb;
  disconnect();
  SY.book = book; SY.code = code; fresh = isFresh;
  S.sync = { book, code }; localStorage.setItem(KEY, JSON.stringify(S));
  base = isFresh ? new Map() : loadBase(book);
  setStatus('connecting');
  unsubBook = F.onSnapshot(F.doc(db, 'books', book), snap => {
    if (!snap.exists()) return;
    const b = snap.data();
    SY.names = b.names || {}; SY.code = b.code || SY.code;
    if (view === 'set') rerender();
  }, err => { if (err.code === 'permission-denied') setStatus('error', 'You are not a member of this shared book anymore.'); });
  unsubItems = F.onSnapshot(F.collection(db, 'books', book, 'items'), { includeMetadataChanges: true }, snap => {
    const m = snap.metadata;
    if (fresh) {
      if (m.fromCache) return; // wait for the real data from the server
      const server = new Map();
      snap.forEach(d => { const x = d.data(); server.set(d.id, { k: x.k, d: x.d }); });
      fresh = false;
      applyItems(server);
      base = new Map([...server].map(([id, v]) => [id, hash(stable(v))]));
      saveBase(); window.afterRemote?.();
    } else if (m.fromCache && snap.empty && base.size) {
      // This phone's Firebase cache was cleared: wait for the server instead of wiping the records.
    } else if (snap.docChanges().length || !m.hasPendingWrites) {
      const server = new Map();
      snap.forEach(d => { const x = d.data(); server.set(d.id, { k: x.k, d: x.d }); });
      reconcile(server);
    }
    setStatus(m.hasPendingWrites ? 'saving' : m.fromCache ? 'offline' : 'synced');
  }, err => { console.error(err); setStatus('error', err.code === 'permission-denied' ? 'You are not a member of this shared book anymore.' : 'Sync stopped. Reopen the app to try again.'); });
}
function disconnect() {
  unsubItems?.(); unsubBook?.(); unsubItems = unsubBook = null;
}

// Find the book this account belongs to (signing in on a new phone).
async function findBook() {
  const { F, db } = fb;
  const q = F.query(F.collection(db, 'books'), F.where('members', 'array-contains', SY.user.uid), F.limit(1));
  const r = await F.getDocs(q);
  return r.empty ? null : { id: r.docs[0].id, code: r.docs[0].data().code };
}

const hasData = () => S.tx.length || S.debts.length || S.goals.length || S.transfers.length || S.products.length;
// Keep a copy of this phone's data before it is replaced by a shared book's.
function keepBackup() {
  if (hasData()) localStorage.setItem(BACKUP_KEY, JSON.stringify({ at: new Date().toISOString(), data: S }));
}
function clearSynced() {
  S.tx = []; S.transfers = []; S.debts = []; S.goals = []; S.budgets = []; S.products = []; S.recurring = [];
}

async function afterSignIn() {
  if (S.sync?.book) {
    connect(S.sync.book, S.sync.code, false);
    return;
  }
  const found = await findBook().catch(() => null);
  if (found && found.id === localStorage.getItem(LAST_KEY)) {
    // Same book this phone was synced with before signing out: reconnect and send
    // whatever was added here in the meantime.
    connect(found.id, found.code, false); toast('Connected to your shared book');
  } else if (found) {
    const ok = !hasData() || confirm('Your account already has a shared book. Connect this phone to it?\n\nThe records on this phone will be replaced by the shared ones. A copy of this phone\'s records is kept, and you can restore it from Settings.');
    if (ok) { keepBackup(); clearSynced(); connect(found.id, found.code, true); toast('Connected to your shared book'); }
  }
  if (view === 'set') rerender();
}

// ---------- actions ----------
const ALPH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from(crypto.getRandomValues(new Uint32Array(8)), n => ALPH[n % ALPH.length]).join('');
const showCode = c => c ? c.slice(0, 4) + '-' + c.slice(4) : '';
const authMsg = e => ({
  'auth/invalid-email': 'That email doesn\'t look right.',
  'auth/missing-password': 'Type a password.',
  'auth/weak-password': 'Use a password with at least 6 characters.',
  'auth/email-already-in-use': 'That email already has an account. Tap "Sign in" instead.',
  'auth/invalid-credential': 'Wrong email or password.',
  'auth/wrong-password': 'Wrong email or password.',
  'auth/user-not-found': 'No account with that email. Tap "Create account" first.',
  'auth/too-many-requests': 'Too many tries. Wait a few minutes and try again.',
  'auth/network-request-failed': 'No internet connection.'
}[e.code] || 'Something went wrong. Try again.');

async function run(fn) {
  if (SY.busy) return;
  SY.busy = true; rerender();
  try { await fn(); }
  catch (e) { console.error(e); toast(e.code?.startsWith('auth/') ? authMsg(e) : e.message && !e.code ? e.message : 'Could not reach the server. Check your internet.', 3200); }
  finally { SY.busy = false; rerender(); }
}

async function act(a, form) {
  // Read the fields now: the card is redrawn (and emptied) while working.
  const em = form?.email ?? (document.getElementById('syEmail')?.value || '').trim();
  const pw = form?.pass ?? (document.getElementById('syPass')?.value || '');
  const cd = form?.code ?? (document.getElementById('syCode')?.value || '');
  const email = () => em, pass = () => pw;
  if (a === 'signin' || a === 'signup') return run(async () => {
    const { A, auth } = await loadFb();
    if (a === 'signup') await A.createUserWithEmailAndPassword(auth, email(), pass());
    else await A.signInWithEmailAndPassword(auth, email(), pass());
    toast(a === 'signup' ? 'Account created' : 'Signed in');
  });
  if (a === 'reset') return run(async () => {
    if (!email()) throw new Error('Type your email first, then tap "Forgot password?"');
    const { A, auth } = await loadFb();
    await A.sendPasswordResetEmail(auth, email());
    toast('Check your email for a link to reset your password', 3200);
  });
  if (a === 'create') return run(async () => {
    const { F, db } = fb;
    const ref = F.doc(F.collection(db, 'books')), code = newCode(), u = SY.user;
    await F.setDoc(ref, { owner: u.uid, members: [u.uid], names: { [u.uid]: u.email }, code, created: F.serverTimestamp() });
    await F.setDoc(F.doc(db, 'invites', code), { book: ref.id });
    connect(ref.id, code, false);
    reconcile(null); // send this phone's records up
    toast('Shared book created. Send the invite code to your partner.', 3200);
  });
  if (a === 'join') return run(async () => {
    const code = cd.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (code.length !== 8) throw new Error('The invite code has 8 letters and numbers, like ABCD-2345');
    const { F, db } = fb, u = SY.user;
    const inv = await F.getDoc(F.doc(db, 'invites', code));
    if (!inv.exists()) throw new Error('No shared book with that code. Check it and try again.');
    if (hasData() && !confirm('Join this shared book?\n\nThe records on this phone will be replaced by the shared ones. A copy of this phone\'s records is kept, and you can restore it from Settings.')) return;
    const book = inv.data().book;
    await F.updateDoc(F.doc(db, 'books', book), { members: F.arrayUnion(u.uid), ['names.' + u.uid]: u.email });
    keepBackup(); clearSynced();
    connect(book, code, true);
    toast('Joined! Loading the shared records…', 2800);
  });
  if (a === 'share') {
    const text = `Join my Money Tracker shared book.\n1. Open https://oma-1800.github.io/money-tracker/\n2. Settings → Share with others → sign in\n3. Enter this invite code: ${showCode(SY.code)}`;
    if (navigator.share) navigator.share({ text }).catch(() => {});
    else { navigator.clipboard?.writeText(text); toast('Invite copied'); }
    return;
  }
  if (a === 'signout') {
    if (!confirm(SY.book ? 'Sign out and stop syncing on this phone?\n\nThe records stay on this phone, but new changes won\'t be shared until you sign in again.' : 'Sign out?')) return;
    disconnect();
    if (SY.book) localStorage.setItem(LAST_KEY, SY.book);
    delete S.sync; localStorage.setItem(KEY, JSON.stringify(S));
    SY.book = SY.code = null; SY.names = {};
    await fb?.A.signOut(fb.auth);
    setStatus('off'); toast('Signed out');
    return;
  }
  if (a === 'restore') {
    let b; try { b = JSON.parse(localStorage.getItem(BACKUP_KEY)); } catch (e) {}
    if (!b) return;
    if (!confirm(`Add back the records this phone had before syncing (saved ${new Date(b.at).toLocaleDateString()})?\n\nThey are added to the current records${SY.book ? ' and shared with your partner' : ''}. Records already here are kept.`)) return;
    const d = b.data, have = (arr, x) => arr.some(y => y.id === x.id);
    for (const k of ['tx', 'transfers', 'debts', 'goals', 'products', 'recurring']) (d[k] || []).forEach(x => { if (!have(S[k], x)) S[k].push(x); });
    (d.accounts || []).forEach(x => { if (!have(S.accounts, x)) S.accounts.push(x); });
    localStorage.removeItem(BACKUP_KEY);
    save(); render(); toast('Old records added back');
  }
}

document.getElementById('main').addEventListener('click', e => {
  const b = e.target.closest('[data-sync]');
  if (b) act(b.dataset.sync);
});
document.getElementById('main').addEventListener('submit', e => {
  if (e.target.id === 'syAuthForm') act('signin');
  if (e.target.id === 'syJoinForm') act('join');
});

// ---------- Settings card ----------
window.syncCard = () => {
  const esc2 = esc, busy = SY.busy ? 'disabled' : '';
  const backup = localStorage.getItem(BACKUP_KEY)
    ? `<button class="btn ghost" data-sync="restore" ${busy}>Add back this phone's old records</button>` : '';
  let body;
  if (SY.loading) body = '<p class="muted">Loading…</p>';
  else if (!SY.user) body = `
    <p class="muted">Track money together with a partner on different phones. Each of you signs in with your own email, then you share one invite code. Records you add show up on the other phone.</p>
    <form id="syAuthForm" autocomplete="on">
      <label class="f">Email<input id="syEmail" type="email" autocomplete="username" inputmode="email" placeholder="you@email.com"></label>
      <label class="f">Password<input id="syPass" type="password" autocomplete="current-password" placeholder="At least 6 characters"></label>
      <div class="two2"><button class="btn primary" type="submit" ${busy}>Sign in</button><button class="btn" type="button" data-sync="signup" ${busy}>Create account</button></div>
      <button class="btn ghost" type="button" data-sync="reset" style="color:var(--mut)">Forgot password?</button>
    </form>`;
  else if (!SY.book) body = `
    <p class="muted">Signed in as <b>${esc2(SY.user.email)}</b>.</p>
    <div class="lbl" style="margin-top:6px">Start sharing</div>
    <p class="muted">Makes a shared book with the records on this phone, and gives you a code for your partner.</p>
    <button class="btn primary" data-sync="create" ${busy}>Create a shared book</button>
    <div class="lbl" style="margin-top:16px">Or join your partner's</div>
    <form class="addcat" id="syJoinForm"><input class="in" id="syCode" maxlength="9" autocapitalize="characters" placeholder="Invite code, e.g. ABCD-2345"><button ${busy}>Join</button></form>
    ${backup}
    <button class="btn ghost" data-sync="signout" style="color:var(--mut);margin-top:10px">Sign out</button>`;
  else {
    const others = Object.entries(SY.names).filter(([u]) => u !== SY.user.uid).map(([, e]) => e);
    body = `
    <p class="muted"><span class="syncdot ${SY.status}" style="position:static">${{ synced: 'Synced', saving: 'Saving…', offline: 'Offline', error: 'Sync error', connecting: 'Connecting…' }[SY.status] || ''}</span>
      ${SY.status === 'offline' ? ' Changes are saved on this phone and will sync when you\'re back online.' : ''}${SY.msg ? ' ' + esc2(SY.msg) : ''}</p>
    <p class="muted">Signed in as <b>${esc2(SY.user.email)}</b>.<br>${others.length ? 'Shared with: <b>' + others.map(esc2).join(', ') + '</b>' : 'Nobody has joined yet.'}</p>
    <div class="lbl">Invite code</div>
    <div class="sycode">${showCode(SY.code)}</div>
    <p class="muted" style="font-size:12px">Your partner opens the app, goes to Settings → Share with others, signs in with their own email, and enters this code.</p>
    <button class="btn" data-sync="share">Send invite</button>
    ${backup}
    <button class="btn ghost" data-sync="signout" style="color:var(--mut)">Sign out (stop syncing on this phone)</button>`;
  }
  return `<section class="card"><h3>Share with others (sync)</h3>${body}</section>`;
};

// ---------- start ----------
async function start() {
  if (!S.sync?.book) return; // only load Firebase on startup if this phone syncs
  SY.loading = true; SY.book = S.sync.book; SY.code = S.sync.code;
  setStatus('connecting');
  try { await ensureAuth(); } catch (e) { console.error(e); SY.loading = false; setStatus('offline'); }
}
async function initAuth() {
  const { A, auth } = await loadFb();
  A.onAuthStateChanged(auth, u => {
    SY.loading = false;
    const was = SY.user?.uid;
    SY.user = u ? { uid: u.uid, email: u.email } : null;
    if (u && u.uid !== was) afterSignIn().catch(console.error);
    if (!u) { disconnect(); if (SY.book) setStatus('error', 'Signed out. Sign in again to keep syncing.'); }
    rerender();
  });
}
// Sign-in buttons load Firebase on first use.
let authP = null;
const ensureAuth = () => authP ??= initAuth().catch(e => { authP = null; throw e; });
const origAct = act;
act = async a => {
  if (!['signin', 'signup', 'reset'].includes(a) && !fb) return;
  const form = {
    email: (document.getElementById('syEmail')?.value || '').trim(),
    pass: document.getElementById('syPass')?.value || '',
    code: document.getElementById('syCode')?.value || ''
  };
  if (!fb) { SY.loading = true; rerender(); }
  try { await ensureAuth(); } catch (e) { SY.loading = false; rerender(); toast('No internet connection'); return; }
  return origAct(a, form);
};

start();
if (view === 'set') render();
