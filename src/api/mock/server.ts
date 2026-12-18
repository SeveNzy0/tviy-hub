// Browser-side stand-in for the Spring backend, used on GitHub Pages (VITE_MOCK_API=true).
// Seed data lives in seed.json; runtime changes are persisted to localStorage.
import seed from './seed.json';

type Row = Record<string, any>;
interface Db {
  users: Row[]; workspaces: Row[]; tariffs: Row[]; schedule: Row; closedDays: Row[]; floorplan: unknown;
  gallery: Row[]; bookings: Row[]; subscriptions: Row[]; payments: Row[]; pending: Record<string, Row>; seq: number;
}
const KEY = 'tviy-hub-mock-db-v1';
const NO_CONTENT = Symbol('204');
class HttpError extends Error { constructor(public status: number, message: string, public errors?: Record<string, string>) { super(message); } }

function load(): Db {
  try { const raw = localStorage.getItem(KEY); if (raw) return JSON.parse(raw); } catch { /* fall through to seed */ }
  return { ...structuredClone(seed), pending: {}, seq: 1000 } as unknown as Db;
}
let db = load();
function save() { try { localStorage.setItem(KEY, JSON.stringify(db)); } catch { /* quota: keep in memory */ } }
export function resetMockDb() { localStorage.removeItem(KEY); db = load(); }
const nextId = () => ++db.seq;

const toMin = (t: string) => { const [h, m] = t.split(':'); return Number(h) * 60 + Number(m); };
const hhmm = (t: string | null | undefined) => (t ?? '').slice(0, 5);
const dayName = (date: string) => ['SUNDAY', 'MONDAY', 'TUESDAY', 'WEDNESDAY', 'THURSDAY', 'FRIDAY', 'SATURDAY'][new Date(`${date}T12:00:00Z`).getUTCDay()];
const today = () => new Date().toISOString().slice(0, 10);
const publicUser = ({ password: _p, blocked: _b, ...u }: Row) => u;

function currentUser(init: RequestInit, admin = false): Row {
  const token = new Headers(init.headers).get('Authorization')?.replace('Bearer ', '') ?? '';
  const match = /^mock-access-(\d+)-/.exec(token);
  const user = match && db.users.find(u => u.id === Number(match[1]));
  if (!user) throw new HttpError(401, 'Authentication required');
  if (user.blocked) throw new HttpError(403, 'Account is blocked');
  if (admin && user.role !== 'ADMIN') throw new HttpError(403, 'Access denied');
  return user;
}
function tokens(user: Row) {
  return {
    accessToken: `mock-access-${user.id}-${Date.now()}`, refreshToken: `mock-refresh-${user.id}-${Date.now()}`,
    tokenType: 'Bearer', expiresInSeconds: 3600, refreshExpiresInSeconds: 86400 * 7,
  };
}
function page<T>(items: T[], params: URLSearchParams) {
  const size = Number(params.get('size') || 10), number = Number(params.get('page') || 0);
  return { content: items.slice(number * size, (number + 1) * size), page: number, size, totalElements: items.length, totalPages: Math.max(1, Math.ceil(items.length / size)) };
}

function validateSlot(date: string, startTime?: string, endTime?: string) {
  const day = dayName(date);
  if (db.schedule.closedDaysOfWeek.includes(day)) throw new HttpError(409, `The hub is closed on ${date}`);
  const closed = db.closedDays.find(c => c.date === date);
  if (closed) throw new HttpError(409, `The hub is closed on ${date}`);
  if (startTime && endTime && toMin(endTime) <= toMin(startTime)) throw new HttpError(400, 'Invalid time slot: end time must be after start time');
}
function slotFor(type: string, startTime?: string | null, endTime?: string | null): [number, number] {
  const open = toMin(db.schedule.openTime), mid = toMin(db.schedule.middayTime), close = toMin(db.schedule.closeTime);
  if (type === 'DAILY') return [open, close];
  if (type === 'HALF_DAY') return startTime && toMin(startTime) >= mid ? [mid, close] : [open, mid];
  return [toMin(startTime!), toMin(endTime!)];
}
function conflict(workspaceId: number, date: string, type: string, startTime?: string | null, endTime?: string | null): string | null {
  const [s, e] = slotFor(type, startTime, endTime);
  if (db.subscriptions.some(x => x.workspaceId === workspaceId && ['ACTIVE', 'PENDING_PAYMENT'].includes(x.status) && x.startDate <= date && date <= x.endDate))
    return 'This desk is occupied by an active subscription for this date';
  for (const b of db.bookings.filter(b => b.workspaceId === workspaceId && b.bookingDate === date && b.status !== 'CANCELLED')) {
    const [bs, be] = slotFor(b.bookingType, b.startTime, b.endTime);
    if (s < be && bs < e) return b.bookingType === 'DAILY' ? 'Workspace is already booked for the whole day (DAILY)'
      : type === 'DAILY' ? 'Cannot book for the whole day. Hourly bookings already exist' : 'Selected time slot overlaps with an existing booking';
  }
  return null;
}
function price(data: Row): number {
  const ws = db.workspaces.find(w => w.id === data.workspaceId);
  if (!ws) throw new HttpError(404, 'Workspace not found');
  if (ws.type === 'MEETING_ROOM' && data.bookingType !== 'HOURLY') throw new HttpError(400, 'The meeting room can be booked by the hour only.');
  const tariff = db.tariffs.find(t => t.workspaceType === ws.type && t.bookingType === data.bookingType);
  if (!tariff) throw new HttpError(404, 'Tariff not found for this resource and booking type');
  const dates: string[] = data.bookingDates ?? [];
  let hours = 1;
  if (data.bookingType === 'HOURLY') {
    if (!data.startTime || !data.endTime) throw new HttpError(400, 'Invalid time slot: end time must be after start time');
    if (!/:00(:00)?$/.test(data.startTime) || !/:00(:00)?$/.test(data.endTime)) throw new HttpError(400, 'Hourly booking is restricted to fixed 1-hour slots. Minutes must be 00.');
    validateSlot(dates[0] ?? today(), data.startTime, data.endTime);
    hours = (toMin(data.endTime) - toMin(data.startTime)) / 60;
  }
  return tariff.price * hours * dates.length;
}
function bookingView(b: Row): Row {
  const payment = db.payments.find(p => p.bookingId === b.id);
  return { ...b, paymentId: payment?.id ?? null, paymentStatus: payment?.status ?? 'UNPAID' };
}
function historyView(b: Row) {
  const v = bookingView(b);
  const ws = db.workspaces.find(w => w.id === b.workspaceId) ?? { id: b.workspaceId, name: b.workspaceName, type: 'DESK' };
  return { id: v.id, bookingDate: v.bookingDate, startTime: v.startTime, endTime: v.endTime, bookingType: v.bookingType, status: v.status, paymentStatus: v.paymentStatus, paymentId: v.paymentId, createdAt: v.createdAt, paymentDeadline: v.paymentDeadline, totalPrice: v.totalPrice, workspace: ws };
}
function subView(s: Row): Row {
  const payment = db.payments.find(p => p.subscriptionId === s.id);
  return { ...s, paymentId: payment?.id ?? null, paymentStatus: payment?.status ?? 'UNPAID' };
}
function days(date: string, n: number) { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result)); r.onerror = () => reject(r.error); r.readAsDataURL(file); });
}
function required(body: Row, ...fields: string[]) {
  const errors: Record<string, string> = {};
  for (const f of fields) if (body[f] === undefined || body[f] === null || String(body[f]).trim() === '') errors[f] = 'must not be blank';
  if (Object.keys(errors).length) throw new HttpError(400, 'Validation failed', errors);
}

async function route(method: string, path: string, params: URLSearchParams, body: any, init: RequestInit): Promise<unknown> {
  let m: RegExpMatchArray | null;
  const is = (verb: string, re: RegExp) => method === verb && (m = path.match(re)) !== null;
  const bookingSlot = (b: Row) => `${b.bookingDate}T${hhmm(b.startTime) || '00:00'}`;
  const nowLocal = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}T${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

  // ----- public catalog
  if (is('GET', /^\/workspaces$/)) return db.workspaces;
  if (is('GET', /^\/workspaces\/floorplan$/)) return db.floorplan;
  if (is('GET', /^\/tariffs$/)) return db.tariffs;
  if (is('GET', /^\/schedule$/)) return db.schedule;
  if (is('GET', /^\/closed-days$/)) return db.closedDays;
  if (is('GET', /^\/gallery$/)) return page([...db.gallery].reverse(), params);
  if (is('GET', /^\/bookings\/availability$/)) {
    const date = params.get('date')!, start = params.get('startTime'), end = params.get('endTime');
    validateSlot(date, start ?? undefined, end ?? undefined);
    return db.workspaces.map(w => ({
      ...w,
      isAvailable: start && end ? !conflict(w.id, date, 'HOURLY', start, end) : !conflict(w.id, date, 'DAILY'),
    }));
  }

  // ----- auth
  if (is('POST', /^\/auth\/login$/)) {
    const user = db.users.find(u => u.email.toLowerCase() === String(body.email).trim().toLowerCase());
    if (!user || user.password !== body.password) throw new HttpError(401, 'Invalid email or password');
    if (user.blocked) throw new HttpError(403, 'Account is blocked');
    if (!user.emailVerified) throw new HttpError(403, 'Verify your email first');
    return tokens(user);
  }
  if (is('POST', /^\/auth\/register$/)) {
    required(body, 'name', 'phone', 'email', 'password');
    if (db.users.some(u => u.email.toLowerCase() === body.email.toLowerCase())) throw new HttpError(409, 'Email is already registered');
    if (db.users.some(u => u.phone === body.phone)) throw new HttpError(409, 'Phone is already registered');
    db.users.push({ id: nextId(), name: body.name, phone: body.phone, email: body.email, password: body.password, role: 'USER', emailVerified: false, blocked: false, createdAt: new Date().toISOString() });
    return { email: body.email, codeExpiresInSeconds: 600 };
  }
  if (is('POST', /^\/auth\/verify-email$/)) {
    const user = db.users.find(u => u.email === body.email);
    if (!user || body.code !== '123456') throw new HttpError(400, 'Invalid or expired code');
    user.emailVerified = true;
    return tokens(user);
  }
  if (is('POST', /^\/auth\/resend-verification$/) || is('POST', /^\/auth\/forgot-password$/)) return NO_CONTENT;
  if (is('POST', /^\/auth\/reset-password$/)) {
    const user = db.users.find(u => u.email === body.email);
    if (!user || body.code !== '123456') throw new HttpError(400, 'Invalid or expired code');
    user.password = body.newPassword;
    return NO_CONTENT;
  }
  if (is('POST', /^\/auth\/refresh$/)) {
    const id = Number(/^mock-refresh-(\d+)-/.exec(String(body.refreshToken))?.[1]);
    const user = db.users.find(u => u.id === id);
    if (!user) throw new HttpError(401, 'Invalid or expired refresh token');
    return tokens(user);
  }
  if (is('POST', /^\/auth\/logout$/)) return NO_CONTENT;

  // ----- current user
  if (is('GET', /^\/users\/me$/)) return publicUser(currentUser(init));
  if (is('PATCH', /^\/users\/me$/)) { const u = currentUser(init); required(body, 'name'); u.name = body.name.trim(); return publicUser(u); }
  if (is('POST', /^\/users\/me\/(email|phone|password)\/request$/)) {
    const u = currentUser(init), kind = m![1];
    if (kind === 'password' && body.currentPassword !== u.password) throw new HttpError(400, 'Current password is incorrect');
    db.pending[`${u.id}:${kind}`] = body;
    return NO_CONTENT;
  }
  if (is('POST', /^\/users\/me\/(email|phone|password)\/confirm$/)) {
    const u = currentUser(init), kind = m![1], pending = db.pending[`${u.id}:${kind}`];
    if (!pending || body.code !== '123456') throw new HttpError(400, 'Invalid or expired code');
    if (kind === 'email') u.email = pending.newEmail;
    if (kind === 'phone') u.phone = pending.newPhone;
    if (kind === 'password') u.password = pending.newPassword;
    delete db.pending[`${u.id}:${kind}`];
    return publicUser(u);
  }
  if (is('GET', /^\/users\/me\/bookings$/)) {
    const u = currentUser(init), scope = params.get('scope') || 'all', now = nowLocal();
    let items = db.bookings.filter(b => b.userId === u.id);
    if (scope === 'upcoming') items = items.filter(b => bookingSlot(b) >= now);
    else if (scope === 'past') items = items.filter(b => bookingSlot(b) < now);
    items.sort((a, b) => bookingSlot(b).localeCompare(bookingSlot(a)));
    return page(items.map(historyView), params);
  }

  // ----- bookings
  if (is('POST', /^\/bookings\/calculate-price$/)) { currentUser(init); return price(body); }
  if (is('POST', /^\/bookings$/)) {
    const u = currentUser(init), ws = db.workspaces.find(w => w.id === body.workspaceId);
    const total = price(body), each = total / body.bookingDates.length;
    for (const date of body.bookingDates) {
      validateSlot(date, body.startTime, body.endTime);
      const c = conflict(body.workspaceId, date, body.bookingType, body.startTime, body.endTime);
      if (c) throw new HttpError(409, c);
    }
    const created = body.bookingDates.map((date: string) => {
      const id = nextId(), now = new Date();
      const booking = {
        id, userId: u.id, workspaceId: ws!.id, workspaceName: ws!.name, bookingType: body.bookingType, bookingDate: date,
        startTime: body.bookingType === 'HOURLY' ? body.startTime : null, endTime: body.bookingType === 'HOURLY' ? body.endTime : null,
        totalPrice: each, status: 'PENDING_PAYMENT', createdAt: now.toISOString(), paymentDeadline: new Date(now.getTime() + 86400000).toISOString(),
      };
      db.bookings.push(booking);
      db.payments.push({ id: nextId(), status: 'UNPAID', amount: each, bookingId: id, subscriptionId: null, paymentMethod: 'CASH', createdAt: now.toISOString(), paidAt: null, refundedAt: null });
      return bookingView(booking);
    });
    return created;
  }
  if (is('GET', /^\/bookings$/)) {
    const u = currentUser(init), uid = params.get('userId');
    if (uid !== null && u.role !== 'ADMIN' && Number(uid) !== u.id) throw new HttpError(403, 'Access denied');
    const list = uid !== null ? db.bookings.filter(b => b.userId === Number(uid)) : u.role === 'ADMIN' ? db.bookings : db.bookings.filter(b => b.userId === u.id);
    return list.map(bookingView);
  }
  if (is('PATCH', /^\/bookings\/(\d+)\/cancel$/)) {
    const u = currentUser(init), b = db.bookings.find(x => x.id === Number(m![1]));
    if (!b) throw new HttpError(404, 'Booking not found');
    if (b.userId !== u.id && u.role !== 'ADMIN') throw new HttpError(403, 'You can only cancel your own bookings');
    if (b.status === 'CANCELLED') throw new HttpError(409, 'Booking is already cancelled');
    if (bookingSlot(b) < nowLocal()) throw new HttpError(409, 'Cannot cancel a booking that has already started or passed');
    b.status = 'CANCELLED';
    const p = db.payments.find(x => x.bookingId === b.id);
    if (p?.status === 'PAID') p.status = 'REFUND_PENDING';
    else if (p) p.status = 'CANCELLED';
    return bookingView(b);
  }

  // ----- subscriptions
  if (is('GET', /^\/subscriptions\/my$/)) { const u = currentUser(init); return db.subscriptions.filter(s => s.userId === u.id).map(subView); }
  if (is('POST', /^\/subscriptions$/)) {
    const u = currentUser(init), ws = db.workspaces.find(w => w.id === body.workspaceId);
    if (!ws) throw new HttpError(404, 'Workspace not found');
    if (ws.type !== 'DESK') throw new HttpError(400, 'Subscriptions can only be created for DESK resources. MEETING_ROOM is hourly only.');
    const end = days(body.startDate, 29);
    if (db.subscriptions.some(s => s.workspaceId === ws.id && ['ACTIVE', 'PENDING_PAYMENT'].includes(s.status) && s.startDate <= end && body.startDate <= s.endDate))
      throw new HttpError(409, 'The desk is already held or active for the selected dates');
    if (db.bookings.some(b => b.workspaceId === ws.id && b.status !== 'CANCELLED' && b.bookingDate >= body.startDate && b.bookingDate <= end))
      throw new HttpError(409, 'Cannot create subscription: this desk already has standard hourly/daily bookings within this period.');
    const tariff = db.tariffs.find(t => t.workspaceType === 'DESK' && t.bookingType === 'SUBSCRIPTION');
    if (!tariff) throw new HttpError(404, 'Tariff not found for this resource and booking type');
    const sub = { id: nextId(), userId: u.id, workspaceId: ws.id, startDate: body.startDate, endDate: end, status: 'PENDING_PAYMENT', createdAt: new Date().toISOString(), paymentDeadline: new Date(Date.now() + 86400000).toISOString() };
    db.subscriptions.push(sub);
    db.payments.push({ id: nextId(), status: 'UNPAID', amount: tariff.price, bookingId: null, subscriptionId: sub.id, paymentMethod: 'CASH', createdAt: sub.createdAt, paidAt: null, refundedAt: null });
    return subView(sub);
  }
  if (is('PATCH', /^\/subscriptions\/(\d+)\/cancel$/)) {
    const u = currentUser(init), s = db.subscriptions.find(x => x.id === Number(m![1]));
    if (!s || (s.userId !== u.id && u.role !== 'ADMIN')) throw new HttpError(404, 'Subscription not found');
    s.status = 'CANCELLED';
    const p = db.payments.find(x => x.subscriptionId === s.id);
    if (p) p.status = p.status === 'PAID' ? 'REFUND_PENDING' : 'CANCELLED';
    return subView(s);
  }

  // ----- payments (Stripe is not available in the demo)
  if (/^\/payments\//.test(path)) throw new HttpError(503, 'Online payment is unavailable in the demo');

  // ----- admin
  if (path.startsWith('/admin/')) {
    currentUser(init, true);
    if (is('GET', /^\/admin\/subscriptions$/)) return db.subscriptions.map(subView);
    if (is('DELETE', /^\/admin\/subscriptions\/(\d+)$/)) {
      const s = db.subscriptions.find(x => x.id === Number(m![1]));
      if (!s) throw new HttpError(404, 'Subscription not found');
      s.status = 'CANCELLED';
      const p = db.payments.find(x => x.subscriptionId === s.id);
      if (p) p.status = p.status === 'PAID' ? 'REFUND_PENDING' : 'CANCELLED';
      return subView(s);
    }
    if (is('PUT', /^\/admin\/subscriptions\/(\d+)\/extend$/)) {
      const s = db.subscriptions.find(x => x.id === Number(m![1])), n = Number(params.get('days'));
      if (!s) throw new HttpError(404, 'Subscription not found');
      if (s.status !== 'ACTIVE') throw new HttpError(409, 'Only ACTIVE subscriptions can be extended');
      if (!(n > 0)) throw new HttpError(400, 'Extension days must be greater than zero');
      const newEnd = days(s.endDate, n);
      if (db.subscriptions.some(o => o.id !== s.id && o.workspaceId === s.workspaceId && ['ACTIVE', 'PENDING_PAYMENT'].includes(o.status) && o.startDate <= newEnd && s.endDate < o.endDate))
        throw new HttpError(409, "Cannot extend subscription: the extension period conflicts with another client's upcoming subscription");
      if (db.bookings.some(b => b.workspaceId === s.workspaceId && b.status !== 'CANCELLED' && b.bookingDate > s.endDate && b.bookingDate <= newEnd))
        throw new HttpError(409, 'Cannot extend subscription: this desk already has standard hourly/daily bookings within the extension period.');
      s.endDate = newEnd;
      return subView(s);
    }
    if (is('GET', /^\/admin\/users$/)) {
      const q = (params.get('search') || '').toLowerCase(), sortBy = params.get('sortBy') || 'id', dir = params.get('direction') === 'desc' ? -1 : 1;
      const list = db.users.filter(u => !q || [u.name, u.email, u.phone].some(v => String(v ?? '').toLowerCase().includes(q)))
        .sort((a, b) => (a[sortBy] > b[sortBy] ? 1 : a[sortBy] < b[sortBy] ? -1 : 0) * dir);
      return page(list.map(u => ({ ...publicUser(u), blocked: u.blocked })), params);
    }
    if (is('POST', /^\/admin\/users\/(\d+)\/(block|unblock)$/)) {
      const admin = currentUser(init), u = db.users.find(x => x.id === Number(m![1]));
      if (!u) throw new HttpError(404, 'User not found');
      if (u.id === admin.id) throw new HttpError(400, 'You cannot block yourself');
      u.blocked = m![2] === 'block';
      return { ...publicUser(u), blocked: u.blocked };
    }
    if (is('GET', /^\/admin\/payments$/)) return db.payments;
    if (is('PUT', /^\/admin\/payments\/(\d+)\/status$/)) {
      const p = db.payments.find(x => x.id === Number(m![1]));
      if (!p) throw new HttpError(404, 'Payment not found');
      p.status = 'PAID'; p.paymentMethod = body.paymentMethod; p.paidAt = new Date().toISOString();
      const b = db.bookings.find(x => x.id === p.bookingId); if (b) b.status = 'CONFIRMED';
      const s = db.subscriptions.find(x => x.id === p.subscriptionId); if (s) s.status = 'ACTIVE';
      return p;
    }
    if (is('PATCH', /^\/admin\/payments\/(\d+)\/refund$/)) {
      const p = db.payments.find(x => x.id === Number(m![1]));
      if (!p) throw new HttpError(404, 'Payment not found');
      p.status = 'REFUNDED'; p.refundedAt = new Date().toISOString();
      return p;
    }
    if (is('POST', /^\/admin\/closed-days$/)) {
      required(body, 'date', 'reason');
      if (db.closedDays.some(c => c.date === body.date)) throw new HttpError(409, 'Day is already closed');
      const day = { date: body.date, reason: body.reason }; db.closedDays.push(day); return day;
    }
    if (is('DELETE', /^\/admin\/closed-days\/([\d-]+)$/)) { db.closedDays = db.closedDays.filter(c => c.date !== m![1]); return NO_CONTENT; }
    if (is('POST', /^\/admin\/workspaces$/)) { required(body, 'name', 'type'); const w = { id: nextId(), name: body.name, type: body.type }; db.workspaces.push(w); return w; }
    if (is('PUT', /^\/admin\/workspaces\/floorplan$/)) { db.floorplan = body; return body; }
    if (is('PUT', /^\/admin\/workspaces\/(\d+)$/)) {
      const w = db.workspaces.find(x => x.id === Number(m![1])); if (!w) throw new HttpError(404, 'Workspace not found');
      Object.assign(w, { name: body.name, type: body.type }); return w;
    }
    if (is('DELETE', /^\/admin\/workspaces\/(\d+)$/)) { db.workspaces = db.workspaces.filter(w => w.id !== Number(m![1])); return NO_CONTENT; }
    if (is('POST', /^\/admin\/tariffs$/)) {
      if (db.tariffs.some(t => t.workspaceType === body.workspaceType && t.bookingType === body.bookingType)) throw new HttpError(409, 'Tariff for this workspace and booking type already exists');
      if (body.workspaceType === 'MEETING_ROOM' && body.bookingType !== 'HOURLY') throw new HttpError(400, 'A meeting room can only have an hourly tariff.');
      const t = { id: nextId(), ...body }; db.tariffs.push(t); return t;
    }
    if (is('PUT', /^\/admin\/tariffs\/(\d+)$/)) {
      const t = db.tariffs.find(x => x.id === Number(m![1])); if (!t) throw new HttpError(404, 'Tariff not found');
      if (db.tariffs.some(o => o.id !== t.id && o.workspaceType === body.workspaceType && o.bookingType === body.bookingType)) throw new HttpError(409, 'Another tariff for this workspace and booking type already exists');
      if (body.workspaceType === 'MEETING_ROOM' && body.bookingType !== 'HOURLY') throw new HttpError(400, 'A meeting room can only have an hourly tariff.');
      Object.assign(t, body); return t;
    }
    if (is('DELETE', /^\/admin\/tariffs\/(\d+)$/)) { db.tariffs = db.tariffs.filter(t => t.id !== Number(m![1])); return NO_CONTENT; }
    if (is('POST', /^\/admin\/gallery$/)) {
      const file = (init.body as FormData).get('file') as File, caption = (init.body as FormData).get('caption');
      const item = { id: nextId(), caption: caption ? String(caption) : null, contentType: file.type, sizeBytes: file.size, url: await fileToDataUrl(file), createdAt: new Date().toISOString() };
      db.gallery.push(item); return item;
    }
    if (is('DELETE', /^\/admin\/gallery\/(\d+)$/)) { db.gallery = db.gallery.filter(g => g.id !== Number(m![1])); return NO_CONTENT; }
  }
  throw new HttpError(404, 'Not found');
}

/** Drop-in replacement for fetch(`${API_BASE}${path}`, init). */
export async function mockFetch(path: string, init: RequestInit): Promise<Response> {
  await new Promise(r => setTimeout(r, 120));
  const url = new URL(path, 'http://mock');
  let body: unknown = undefined;
  if (typeof init.body === 'string') { try { body = JSON.parse(init.body); } catch { body = undefined; } }
  try {
    const result = await route((init.method || 'GET').toUpperCase(), url.pathname, url.searchParams, body ?? {}, init);
    save();
    if (result === NO_CONTENT) return new Response(null, { status: 204 });
    return new Response(JSON.stringify(result ?? null), { status: 200, headers: { 'Content-Type': 'application/json' } });
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    return new Response(JSON.stringify({ status: e.status, message: e.message, ...(e.errors ? { errors: e.errors } : {}) }), { status: e.status, headers: { 'Content-Type': 'application/json' } });
  }
}
