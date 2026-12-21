const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'db.json');

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Helper: Password Hash ----------
function hashPassword(pwd) {
  return crypto.createHash('sha256').update(String(pwd)).digest('hex');
}

// ---------- Auto Database Init ----------
function initDB() {
  if (!fs.existsSync(DB_FILE)) {
    const initial = {
      users: [
        {
          id: 1,
          username: 'POONAM KUMARI',
          password_hash: hashPassword('POONAM@900'),
          full_name: 'Poonam Kumari',
          phone: '',
          role: 'admin',
          is_active: 1,
          created_at: new Date().toISOString()
        }
      ],
      customers: [],
      collections: [],
      sms_logs: [],
      settings: {
        agency_name: 'ROYAL FINANCE SERVICE',
        owner_name: 'Poonam Kumari',
        tagline: 'हर महीने बचत, सुरक्षित भविष्य',
        sms_enabled: true,
        sms_sender_id: 'RFSRD',
        late_fee_percent: 0,
        default_tenure: 60
      },
      counters: { customer: 0, receipt: 0 }
    };
    fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2));
  }
}
initDB();

function readDB() {
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}
function writeDB(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

// ---------- Simple Token Auth ----------
const sessions = new Map();

function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.replace('Bearer ', '').trim();
  if (!token || !sessions.has(token)) {
    return res.status(401).json({ error: 'Unauthorized. कृपया लॉगिन करें।' });
  }
  req.user = sessions.get(token);
  next();
}

function adminOnly(req, res, next) {
  if (req.user.role !== 'admin') {
    return res.status(403).json({ error: 'केवल Admin यह कार्य कर सकता है।' });
  }
  next();
}

// ---------- Date Helpers ----------
function addMonths(dateStr, months) {
  const d = new Date(dateStr);
  d.setMonth(d.getMonth() + Number(months));
  return d.toISOString().split('T')[0];
}

function monthsElapsed(startDate) {
  const start = new Date(startDate);
  const now = new Date();
  let months = (now.getFullYear() - start.getFullYear()) * 12 + (now.getMonth() - start.getMonth());
  if (now.getDate() < start.getDate()) months -= 1;
  return Math.max(0, months) + 1;
}

function monthListFromStart(startDate, tenureMonths) {
  const list = [];
  const start = new Date(startDate);
  for (let i = 0; i < tenureMonths; i++) {
    const d = new Date(start.getFullYear(), start.getMonth() + i, 1);
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    list.push(ym);
  }
  return list;
}

// ---------- Customer Bakaya Calculation ----------
function enrichCustomer(c, collections, settings) {
  const custCollections = collections.filter(col => col.customer_id === c.id);
  const totalPaid = custCollections.reduce((s, x) => s + Number(x.amount), 0);
  const elapsed = monthsElapsed(c.start_date);
  const monthsDue = Math.min(elapsed, Number(c.tenure_months));
  const totalDue = monthsDue * Number(c.monthly_kist);
  let bakaya = Math.max(0, totalDue - totalPaid);
  const lateFee = settings.late_fee_percent
    ? Math.round((bakaya * Number(settings.late_fee_percent)) / 100)
    : 0;
  const paidMonths = [...new Set(custCollections.map(x => x.month_year))];

  return {
    ...c,
    total_paid: totalPaid,
    months_due: monthsDue,
    total_due: totalDue,
    bakaya,
    late_fee: lateFee,
    payable_now: bakaya + lateFee,
    paid_months: paidMonths,
    is_matured: elapsed >= Number(c.tenure_months)
  };
}

// ================= AUTH ROUTES =================
app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body;
  const db = readDB();
  const user = db.users.find(
    u => u.username.toUpperCase() === String(username || '').trim().toUpperCase() && u.is_active
  );
  if (!user || user.password_hash !== hashPassword(password)) {
    return res.status(401).json({ error: 'गलत Username या Password!' });
  }
  const token = crypto.randomBytes(24).toString('hex');
  const sessionUser = {
    id: user.id,
    username: user.username,
    full_name: user.full_name,
    role: user.role
  };
  sessions.set(token, sessionUser);
  res.json({ token, user: sessionUser });
});

app.get('/api/auth/me', authMiddleware, (req, res) => {
  res.json({ user: req.user });
});

app.post('/api/auth/logout', authMiddleware, (req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
  sessions.delete(token);
  res.json({ ok: true });
});

// ================= CUSTOMERS =================
app.get('/api/customers', authMiddleware, (req, res) => {
  const db = readDB();
  let list = db.customers;
  if (req.user.role === 'employee') {
    list = list.filter(c => c.agent_id === req.user.id || c.allow_all_view);
  }
  const enriched = list.map(c => enrichCustomer(c, db.collections, db.settings));
  res.json(enriched);
});

app.post('/api/customers', authMiddleware, (req, res) => {
  const db = readDB();
  const { name, phone, address, rd_amount, monthly_kist, start_date, tenure_months, maturity_date } = req.body;
  if (!name || !phone || !monthly_kist || !start_date || !tenure_months) {
    return res.status(400).json({ error: 'कृपया सभी जरूरी जानकारी भरें।' });
  }
  db.counters.customer += 1;
  const code = `RFS-${String(db.counters.customer).padStart(4, '0')}`;
  const maturity = maturity_date || addMonths(start_date, tenure_months - 1);
  const newCust = {
    id: Date.now(),
    customer_code: code,
    name: name.trim(),
    phone: phone.trim(),
    address: (address || '').trim(),
    rd_amount: Number(rd_amount) || Number(monthly_kist) * Number(tenure_months),
    monthly_kist: Number(monthly_kist),
    start_date,
    tenure_months: Number(tenure_months),
    maturity_date: maturity,
    agent_id: req.user.id,
    agent_name: req.user.full_name,
    status: 'active',
    created_at: new Date().toISOString()
  };
  db.customers.push(newCust);
  writeDB(db);
  res.json(enrichCustomer(newCust, db.collections, db.settings));
});

app.put('/api/customers/:id', authMiddleware, (req, res) => {
  const db = readDB();
  const id = Number(req.params.id);
  const idx = db.customers.findIndex(c => c.id === id);
  if (idx === -1) return res.status(404).json({ error: 'ग्राहक नहीं मिला।' });

  const cust = db.customers[idx];
  const isAdmin = req.user.role === 'admin';
  if (!isAdmin && cust.agent_id !== req.user.id) {
    return res.status(403).json({ error: 'आप केवल अपने ग्राहकों को एडिट कर सकते हैं।' });
  }

  const body = req.body;
  db.customers[idx] = {
    ...cust,
    name: body.name ?? cust.name,
    phone: body.phone ?? cust.phone,
    address: body.address ?? cust.address,
    rd_amount: body.rd_amount !== undefined ? Number(body.rd_amount) : cust.rd_amount,
    monthly_kist: body.monthly_kist !== undefined ? Number(body.monthly_kist) : cust.monthly_kist,
    start_date: body.start_date ?? cust.start_date,
    tenure_months: body.tenure_months !== undefined ? Number(body.tenure_months) : cust.tenure_months,
    maturity_date: body.maturity_date ?? cust.maturity_date,
    status: isAdmin && body.status ? body.status : cust.status
  };
  writeDB(db);
  res.json(enrichCustomer(db.customers[idx], db.collections, db.settings));
});

app.delete('/api/customers/:id', authMiddleware, adminOnly, (req, res) => {
  const db = readDB();
  const id = Number(req.params.id);
  db.customers = db.customers.filter(c => c.id !== id);
  db.collections = db.collections.filter(col => col.customer_id !== id);
  writeDB(db);
  res.json({ ok: true });
});

// Customer Ledger
app.get('/api/customers/:id/ledger', authMiddleware, (req, res) => {
  const db = readDB();
  const id = Number(req.params.id);
  const cust = db.customers.find(c => c.id === id);
  if (!cust) return res.status(404).json({ error: 'ग्राहक नहीं मिला।' });
  const collections = db.collections.filter(col => col.customer_id === id)
    .sort((a, b) => a.month_year.localeCompare(b.month_year));
  const allMonths = monthListFromStart(cust.start_date, cust.tenure_months);
  const ledger = allMonths.map(ym => {
    const paid = collections.filter(x => x.month_year === ym);
    const paidAmt = paid.reduce((s, x) => s + Number(x.amount), 0);
    return {
      month_year: ym,
      due: Number(cust.monthly_kist),
      paid: paidAmt,
      receipt_no: paid.map(p => p.receipt_no).join(', ') || '-',
      status: paidAmt >= Number(cust.monthly_kist) ? 'PAID' : (paidAmt > 0 ? 'PARTIAL' : 'DUE')
    };
  });
  res.json({
    customer: enrichCustomer(cust, db.collections, db.settings),
    ledger
  });
});

// ================= COLLECTIONS =================
app.get('/api/collections', authMiddleware, (req, res) => {
  const db = readDB();
  let list = db.collections;
  if (req.user.role === 'employee') {
    list = list.filter(c => c.employee_id === req.user.id);
  }
  if (req.query.date) list = list.filter(c => c.collection_date === req.query.date);
  if (req.query.month) list = list.filter(c => c.collection_date.startsWith(req.query.month));
  if (req.query.year) list = list.filter(c => c.collection_date.startsWith(req.query.year));
  res.json(list.sort((a, b) => b.id - a.id));
});

app.post('/api/collections', authMiddleware, (req, res) => {
  const db = readDB();
  const { customer_id, month_year, amount, payment_mode, collection_date, notes } = req.body;
  const cust = db.customers.find(c => c.id === Number(customer_id));
  if (!cust) return res.status(404).json({ error: 'ग्राहक नहीं मिला।' });
  if (!month_year || !amount || Number(amount) <= 0) {
    return res.status(400).json({ error: 'सही महीना और राशि दर्ज करें।' });
  }

  db.counters.receipt += 1;
  const d = new Date();
  const ym = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`;
  const receipt_no = `RCPT-${ym}-${String(db.counters.receipt).padStart(4, '0')}`;

  const entry = {
    id: Date.now(),
    receipt_no,
    customer_id: cust.id,
    customer_name: cust.name,
    customer_code: cust.customer_code,
    customer_phone: cust.phone,
    employee_id: req.user.id,
    employee_name: req.user.full_name,
    month_year,
    amount: Number(amount),
    payment_mode: payment_mode || 'cash',
    collection_date: collection_date || new Date().toISOString().split('T')[0],
    notes: notes || '',
    created_at: new Date().toISOString()
  };

  db.collections.push(entry);

  if (db.settings.sms_enabled && cust.phone) {
    db.sms_logs.push({
      id: Date.now() + 1,
      customer_id: cust.id,
      phone: cust.phone,
      message: `${db.settings.agency_name}: ₹${entry.amount} की किस्त (${month_year}) जमा हो गई। Receipt: ${receipt_no}. धन्यवाद!`,
      status: 'sent',
      sent_at: new Date().toISOString()
    });
  }

  writeDB(db);
  res.json(entry);
});

app.delete('/api/collections/:id', authMiddleware, adminOnly, (req, res) => {
  const db = readDB();
  const id = Number(req.params.id);
  db.collections = db.collections.filter(c => c.id !== id);
  writeDB(db);
  res.json({ ok: true });
});

// ================= REPORTS =================
app.get('/api/reports/daily', authMiddleware, (req, res) => {
  const db = readDB();
  const date = req.query.date || new Date().toISOString().split('T')[0];
  let list = db.collections.filter(c => c.collection_date === date);
  if (req.user.role === 'employee') list = list.filter(c => c.employee_id === req.user.id);

  const total = list.reduce((s, x) => s + Number(x.amount), 0);
  const byMode = { cash: 0, upi: 0, cheque: 0, bank: 0 };
  list.forEach(x => { byMode[x.payment_mode] = (byMode[x.payment_mode] || 0) + Number(x.amount); });

  res.json({ date, total, count: list.length, byMode, collections: list });
});

app.get('/api/reports/monthly', authMiddleware, (req, res) => {
  const db = readDB();
  const month = req.query.month || new Date().toISOString().slice(0, 7);
  let list = db.collections.filter(c => c.collection_date.startsWith(month));
  if (req.user.role === 'employee') list = list.filter(c => c.employee_id === req.user.id);

  const total = list.reduce((s, x) => s + Number(x.amount), 0);
  const customerMap = {};
  list.forEach(x => {
    if (!customerMap[x.customer_id]) {
      customerMap[x.customer_id] = { customer_id: x.customer_id, name: x.customer_name, code: x.customer_code, total: 0 };
    }
    customerMap[x.customer_id].total += Number(x.amount);
  });

  res.json({ month, total, count: list.length, customerSummary: Object.values(customerMap), collections: list });
});

app.get('/api/reports/yearly', authMiddleware, (req, res) => {
  const db = readDB();
  const year = req.query.year || String(new Date().getFullYear());
  let list = db.collections.filter(c => c.collection_date.startsWith(year));
  if (req.user.role === 'employee') list = list.filter(c => c.employee_id === req.user.id);

  const total = list.reduce((s, x) => s + Number(x.amount), 0);
  const monthWise = {};
  for (let m = 1; m <= 12; m++) monthWise[`${year}-${String(m).padStart(2, '0')}`] = 0;
  list.forEach(x => {
    const ym = x.collection_date.slice(0, 7);
    monthWise[ym] = (monthWise[ym] || 0) + Number(x.amount);
  });

  res.json({ year, total, count: list.length, monthWise, collections: list });
});

app.get('/api/reports/outstanding', authMiddleware, (req, res) => {
  const db = readDB();
  let customers = db.customers;
  if (req.user.role === 'employee') customers = customers.filter(c => c.agent_id === req.user.id);
  const enriched = customers.map(c => enrichCustomer(c, db.collections, db.settings))
    .filter(c => c.bakaya > 0);
  res.json(enriched);
});

app.get('/api/reports/customer-statement/:id', authMiddleware, (req, res) => {
  const db = readDB();
  const cust = db.customers.find(c => c.id === Number(req.params.id));
  if (!cust) return res.status(404).json({ error: 'ग्राहक नहीं मिला।' });
  const cols = db.collections.filter(c => c.customer_id === cust.id)
    .sort((a, b) => a.collection_date.localeCompare(b.collection_date));
  const monthlyMap = {};
  const yearlyMap = {};
  cols.forEach(c => {
    const ym = c.month_year;
    const yr = c.collection_date.slice(0, 4);
    monthlyMap[ym] = (monthlyMap[ym] || 0) + Number(c.amount);
    yearlyMap[yr] = (yearlyMap[yr] || 0) + Number(c.amount);
  });
  res.json({
    customer: enrichCustomer(cust, db.collections, db.settings),
    monthly: monthlyMap,
    yearly: yearlyMap,
    collections: cols
  });
});

// ================= DASHBOARD =================
app.get('/api/dashboard', authMiddleware, (req, res) => {
  const db = readDB();
  const today = new Date().toISOString().split('T')[0];
  const thisMonth = today.slice(0, 7);

  let customers = db.customers;
  let collections = db.collections;
  if (req.user.role === 'employee') {
    customers = customers.filter(c => c.agent_id === req.user.id);
    collections = collections.filter(c => c.employee_id === req.user.id);
  }

  const enriched = customers.map(c => enrichCustomer(c, db.collections, db.settings));
  const todayCol = collections.filter(c => c.collection_date === today);
  const monthCol = collections.filter(c => c.collection_date.startsWith(thisMonth));

  res.json({
    totalCustomers: customers.length,
    activeCustomers: customers.filter(c => c.status === 'active').length,
    todayCollection: todayCol.reduce((s, x) => s + Number(x.amount), 0),
    monthCollection: monthCol.reduce((s, x) => s + Number(x.amount), 0),
    totalBakaya: enriched.reduce((s, x) => s + Number(x.bakaya), 0),
    recentCollections: collections.sort((a, b) => b.id - a.id).slice(0, 10)
  });
});

// ================= EMPLOYEES (Admin Only) =================
app.get('/api/employees', authMiddleware, adminOnly, (req, res) => {
  const db = readDB();
  res.json(db.users.map(u => ({ id: u.id, username: u.username, full_name: u.full_name, phone: u.phone, role: u.role, is_active: u.is_active })));
});

app.post('/api/employees', authMiddleware, adminOnly, (req, res) => {
  const db = readDB();
  const { username, password, full_name, phone } = req.body;
  if (!username || !password || !full_name) {
    return res.status(400).json({ error: 'Username, Password और नाम जरूरी है।' });
  }
  if (db.users.some(u => u.username.toUpperCase() === username.toUpperCase())) {
    return res.status(400).json({ error: 'यह Username पहले से मौजूद है।' });
  }
  const emp = {
    id: Date.now(),
    username: username.trim(),
    password_hash: hashPassword(password),
    full_name: full_name.trim(),
    phone: phone || '',
    role: 'employee',
    is_active: 1,
    created_at: new Date().toISOString()
  };
  db.users.push(emp);
  writeDB(db);
  res.json({ id: emp.id, username: emp.username, full_name: emp.full_name, role: emp.role });
});

app.put('/api/employees/:id', authMiddleware, adminOnly, (req, res) => {
  const db = readDB();
  const id = Number(req.params.id);
  const emp = db.users.find(u => u.id === id && u.role === 'employee');
  if (!emp) return res.status(404).json({ error: 'कर्मचारी नहीं मिला।' });
  const { full_name, phone, password, is_active } = req.body;
  if (full_name) emp.full_name = full_name;
  if (phone !== undefined) emp.phone = phone;
  if (password) emp.password_hash = hashPassword(password);
  if (is_active !== undefined) emp.is_active = is_active ? 1 : 0;
  writeDB(db);
  res.json({ ok: true });
});

app.delete('/api/employees/:id', authMiddleware, adminOnly, (req, res) => {
  const db = readDB();
  const id = Number(req.params.id);
  db.users = db.users.filter(u => !(u.id === id && u.role === 'employee'));
  writeDB(db);
  res.json({ ok: true });
});

// ================= SETTINGS =================
app.get('/api/settings', authMiddleware, (req, res) => {
  const db = readDB();
  res.json(db.settings);
});

app.put('/api/settings', authMiddleware, adminOnly, (req, res) => {
  const db = readDB();
  db.settings = { ...db.settings, ...req.body };
  writeDB(db);
  res.json(db.settings);
});

app.get('/api/sms/logs', authMiddleware, adminOnly, (req, res) => {
  const db = readDB();
  res.json(db.sms_logs.sort((a, b) => b.id - a.id).slice(0, 100));
});

app.listen(PORT, () => {
  console.log(`✅ ROYAL FINANCE SERVICE Portal चालू है: http://localhost:${PORT}`);
  console.log(`👑 Admin Login: POONAM KUMARI / POONAM@900`);
});