const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const DB_FILE = path.join(__dirname, 'db.json');

app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function hashPassword(pwd) {
  return crypto.createHash('sha256').update(String(pwd)).digest('hex');
}

function defaultCustomerPassword(phone) {
  const clean = String(phone || '').replace(/\D/g, '');
  if (clean.length >= 4) return clean.slice(-4);
  return '1234';
}

function localDateStr(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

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
      payment_requests: [],
      sms_logs: [],
      settings: {
        agency_name: 'ROYAL FINANCE SERVICE',
        owner_name: 'Poonam Kumari',
        tagline: 'हर महीने बचत, सुरक्षित भविष्य',
        sms_enabled: true,
        sms_sender_id: 'RFSRD',
        late_fee_percent: 0,
        default_tenure: 60,
        upi_id: 'poonam@ybl',
        upi_name: 'ROYAL FINANCE SERVICE'
      },
      counters: { customer: 0, receipt: 0 }
    };
    fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2));
  } else {
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    db.payment_requests = db.payment_requests || [];
    db.settings = db.settings || {};
    if (!db.settings.upi_id) db.settings.upi_id = 'poonam@ybl';
    if (!db.settings.upi_name) db.settings.upi_name = db.settings.agency_name || 'ROYAL FINANCE SERVICE';
    db.customers = (db.customers || []).map(c => {
      if (!c.login_id) c.login_id = c.customer_code;
      if (!c.password_hash) c.password_hash = hashPassword(defaultCustomerPassword(c.phone));
      if (!c.plan_type) c.plan_type = 'daily';
      if (!c.daily_kist) c.daily_kist = Math.max(1, Math.round((Number(c.monthly_kist) || 1500) / 30));
      if (!c.monthly_kist) c.monthly_kist = Number(c.daily_kist) * 30;
      return c;
    });
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
  }
}
initDB();

function readDB() {
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}
function writeDB(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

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

function addMonths(dateStr, months) {
  const d = new Date(dateStr);
  d.setMonth(d.getMonth() + Number(months));
  return localDateStr(d);
}

function daysElapsed(startDate) {
  const start = new Date(startDate);
  start.setHours(0, 0, 0, 0);
  const now = new Date();
  now.setHours(0, 0, 0, 0);
  const diff = Math.floor((now - start) / (1000 * 60 * 60 * 24));
  return Math.max(0, diff) + 1;
}

function monthsElapsed(startDate) {
  const start = new Date(startDate);
  const now = new Date();
  let months = (now.getFullYear() - start.getFullYear()) * 12 + (now.getMonth() - start.getMonth());
  if (now.getDate() < start.getDate()) months -= 1;
  return Math.max(0, months) + 1;
}

function buildMonthlySummary(cust, custCollections) {
  const planType = cust.plan_type || 'daily';
  const dailyKist = Number(cust.daily_kist) || Math.round(Number(cust.monthly_kist) / 30) || 50;
  const start = new Date(cust.start_date);
  const tenureMonths = Number(cust.tenure_months);
  const months = [];
  const todayStr = localDateStr();

  for (let i = 0; i < tenureMonths; i++) {
    const mDate = new Date(start.getFullYear(), start.getMonth() + i, 1);
    const ym = `${mDate.getFullYear()}-${String(mDate.getMonth() + 1).padStart(2, '0')}`;
    const daysInMonth = new Date(mDate.getFullYear(), mDate.getMonth() + 1, 0).getDate();

    // इस महीने में योजना के कितने दिन आते हैं
    let activeDays = 0;
    if (planType === 'daily') {
      for (let d = 1; d <= daysInMonth; d++) {
        const cur = new Date(mDate.getFullYear(), mDate.getMonth(), d);
        const curStr = localDateStr(cur);
        if (curStr >= cust.start_date && curStr <= cust.maturity_date) activeDays++;
      }
    }
    const due = planType === 'daily' ? activeDays * dailyKist : Number(cust.monthly_kist);
    const paidList = custCollections.filter(col => (col.collection_date || '').startsWith(ym));
    const paid = paidList.reduce((s, x) => s + Number(x.amount), 0);

    months.push({
      month_year: ym,
      due,
      paid,
      receipt_no: paidList.map(p => p.receipt_no).join(', ') || '-',
      status: paid >= due && due > 0 ? 'PAID' : (paid > 0 ? 'PARTIAL' : (ym <= todayStr.slice(0, 7) ? 'DUE' : 'UPCOMING'))
    });
  }
  return months;
}

function enrichCustomer(c, collections, settings) {
  const planType = c.plan_type || 'daily';
  const dailyKist = Number(c.daily_kist) || Math.max(1, Math.round(Number(c.monthly_kist || 1500) / 30));
  const monthlyKist = Number(c.monthly_kist) || dailyKist * 30;
  const custCollections = collections.filter(col => col.customer_id === c.id)
    .sort((a, b) => (a.collection_date || '').localeCompare(b.collection_date || ''));
  const totalPaid = custCollections.reduce((s, x) => s + Number(x.amount), 0);

  const totalDays = Number(c.tenure_months) * 30;
  const elapsedDays = daysElapsed(c.start_date);
  const elapsedMonths = monthsElapsed(c.start_date);

  let totalDue, daysDue, monthsDue;
  if (planType === 'daily') {
    daysDue = Math.min(elapsedDays, totalDays);
    monthsDue = Math.min(Math.ceil(daysDue / 30), Number(c.tenure_months));
    totalDue = daysDue * dailyKist;
  } else {
    monthsDue = Math.min(elapsedMonths, Number(c.tenure_months));
    daysDue = monthsDue * 30;
    totalDue = monthsDue * monthlyKist;
  }

  const bakaya = Math.max(0, totalDue - totalPaid);
  const lateFee = settings.late_fee_percent
    ? Math.round((bakaya * Number(settings.late_fee_percent)) / 100)
    : 0;

  // आज का हिसाब
  const todayStr = localDateStr();
  const todayPaid = custCollections
    .filter(col => col.collection_date === todayStr)
    .reduce((s, x) => s + Number(x.amount), 0);
  const todayDue = (planType === 'daily' && todayStr >= c.start_date && todayStr <= c.maturity_date)
    ? dailyKist : 0;
  const todayPending = Math.max(0, todayDue - todayPaid);

  const monthlySummary = buildMonthlySummary(c, custCollections);

  return {
    ...c,
    password_hash: undefined,
    default_password: defaultCustomerPassword(c.phone),
    plan_type: planType,
    daily_kist: dailyKist,
    monthly_kist: monthlyKist,
    total_paid: totalPaid,
    days_due: daysDue,
    months_due: monthsDue,
    total_due: totalDue,
    bakaya,
    late_fee: lateFee,
    payable_now: bakaya + lateFee,
    today_due: todayDue,
    today_paid: todayPaid,
    today_pending: todayPending,
    is_matured: elapsedDays >= totalDays,
    monthly_summary: monthlySummary,
    collections: custCollections
  };
}

// ================= AUTH =================
app.post('/api/auth/login', (req, res) => {
  const { username, password, loginType } = req.body;
  const db = readDB();
  const uStr = String(username || '').trim();

  if (loginType !== 'customer') {
    const user = db.users.find(
      u => u.username.toUpperCase() === uStr.toUpperCase() && u.is_active
    );
    if (user && user.password_hash === hashPassword(password)) {
      const token = crypto.randomBytes(24).toString('hex');
      const sessionUser = {
        id: user.id,
        username: user.username,
        full_name: user.full_name,
        role: user.role
      };
      sessions.set(token, sessionUser);
      return res.json({ token, user: sessionUser });
    }
  }

  const cust = db.customers.find(c =>
    String(c.login_id || '').toUpperCase() === uStr.toUpperCase() ||
    String(c.customer_code || '').toUpperCase() === uStr.toUpperCase() ||
    String(c.phone || '') === uStr
  );
  if (cust) {
    const expectedHash = cust.password_hash || hashPassword(defaultCustomerPassword(cust.phone));
    if (expectedHash === hashPassword(password)) {
      const token = crypto.randomBytes(24).toString('hex');
      const sessionUser = {
        id: cust.id,
        customer_id: cust.id,
        username: cust.login_id || cust.customer_code,
        full_name: cust.name,
        role: 'customer'
      };
      sessions.set(token, sessionUser);
      return res.json({ token, user: sessionUser });
    }
  }

  return res.status(401).json({ error: 'गलत Username/ID या Password!' });
});

app.get('/api/auth/me', authMiddleware, (req, res) => res.json({ user: req.user }));

app.post('/api/auth/logout', authMiddleware, (req, res) => {
  const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
  sessions.delete(token);
  res.json({ ok: true });
});

// ================= CUSTOMER SELF PORTAL =================
app.get('/api/customer/me', authMiddleware, (req, res) => {
  if (req.user.role !== 'customer') return res.status(403).json({ error: 'केवल ग्राहक के लिए' });
  const db = readDB();
  const cust = db.customers.find(c => c.id === req.user.customer_id);
  if (!cust) return res.status(404).json({ error: 'ग्राहक नहीं मिला' });
  const enriched = enrichCustomer(cust, db.collections, db.settings);
  const myRequests = db.payment_requests
    .filter(r => r.customer_id === cust.id)
    .sort((a, b) => b.id - a.id);
  res.json({
    customer: enriched,
    pendingRequests: myRequests,
    settings: {
      agency_name: db.settings.agency_name,
      owner_name: db.settings.owner_name,
      upi_id: db.settings.upi_id,
      upi_name: db.settings.upi_name
    }
  });
});

app.post('/api/customer/pay-request', authMiddleware, (req, res) => {
  if (req.user.role !== 'customer') return res.status(403).json({ error: 'केवल ग्राहक के लिए' });
  const db = readDB();
  const cust = db.customers.find(c => c.id === req.user.customer_id);
  if (!cust) return res.status(404).json({ error: 'ग्राहक नहीं मिला' });

  const { month_year, amount, utr_no, notes } = req.body;
  if (!amount || Number(amount) <= 0) {
    return res.status(400).json({ error: 'सही राशि चुनें।' });
  }
  if (!utr_no || String(utr_no).trim().length < 4) {
    return res.status(400).json({ error: 'कृपया UPI Transaction ID / UTR नंबर डालें।' });
  }

  const reqEntry = {
    id: Date.now(),
    customer_id: cust.id,
    customer_code: cust.customer_code,
    customer_name: cust.name,
    customer_phone: cust.phone,
    month_year: month_year || localDateStr().slice(0, 7),
    amount: Number(amount),
    utr_no: String(utr_no).trim(),
    notes: notes || '',
    pay_date: localDateStr(),
    status: 'pending',
    created_at: new Date().toISOString()
  };
  db.payment_requests.push(reqEntry);
  writeDB(db);
  res.json(reqEntry);
});

// ================= ADMIN: PAYMENT APPROVALS =================
app.get('/api/payment-requests', authMiddleware, adminOnly, (req, res) => {
  const db = readDB();
  res.json(db.payment_requests.sort((a, b) => b.id - a.id));
});

app.post('/api/payment-requests/:id/approve', authMiddleware, adminOnly, (req, res) => {
  const db = readDB();
  const id = Number(req.params.id);
  const idx = db.payment_requests.findIndex(r => r.id === id);
  if (idx === -1) return res.status(404).json({ error: 'रिक्वेस्ट नहीं मिली' });
  const pr = db.payment_requests[idx];
  if (pr.status !== 'pending') return res.status(400).json({ error: 'यह पहले ही प्रोसेस हो चुकी है' });

  const cust = db.customers.find(c => c.id === pr.customer_id);
  if (!cust) return res.status(404).json({ error: 'ग्राहक नहीं मिला' });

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
    employee_name: req.user.full_name + ' (Online Approve)',
    month_year: pr.month_year,
    amount: Number(pr.amount),
    payment_mode: 'upi',
    collection_date: pr.pay_date || localDateStr(),
    notes: `UPI UTR: ${pr.utr_no}`,
    created_at: new Date().toISOString()
  };
  db.collections.push(entry);
  pr.status = 'approved';
  pr.receipt_no = receipt_no;
  pr.approved_at = new Date().toISOString();

  if (db.settings.sms_enabled && cust.phone) {
    db.sms_logs.push({
      id: Date.now() + 1,
      customer_id: cust.id,
      phone: cust.phone,
      message: `${db.settings.agency_name}: ₹${entry.amount} की किस्त जमा हो गई। Receipt: ${receipt_no}. धन्यवाद!`,
      status: 'sent',
      sent_at: new Date().toISOString()
    });
  }
  writeDB(db);
  res.json({ ok: true, collection: entry });
});

app.post('/api/payment-requests/:id/reject', authMiddleware, adminOnly, (req, res) => {
  const db = readDB();
  const pr = db.payment_requests.find(r => r.id === Number(req.params.id));
  if (!pr) return res.status(404).json({ error: 'रिक्वेस्ट नहीं मिली' });
  pr.status = 'rejected';
  writeDB(db);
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
  const { name, phone, address, plan_type, daily_kist, monthly_kist, rd_amount, start_date, tenure_months, maturity_date, login_password } = req.body;
  if (!name || !phone || !start_date || !tenure_months) {
    return res.status(400).json({ error: 'कृपया सभी जरूरी जानकारी भरें।' });
  }
  const pType = plan_type === 'monthly' ? 'monthly' : 'daily';
  const dKist = pType === 'daily'
    ? (Number(daily_kist) || Math.max(1, Math.round(Number(monthly_kist || 1500) / 30)))
    : Math.max(1, Math.round(Number(monthly_kist || 1500) / 30));
  const mKist = pType === 'monthly' ? Number(monthly_kist) : dKist * 30;

  db.counters.customer += 1;
  const code = `RFS-${String(db.counters.customer).padStart(4, '0')}`;
  const maturity = maturity_date || addMonths(start_date, tenure_months - 1);
  const pwd = (login_password && String(login_password).trim()) || defaultCustomerPassword(phone);

  const newCust = {
    id: Date.now(),
    customer_code: code,
    login_id: code,
    password_hash: hashPassword(pwd),
    name: name.trim(),
    phone: phone.trim(),
    address: (address || '').trim(),
    plan_type: pType,
    daily_kist: dKist,
    monthly_kist: mKist,
    rd_amount: Number(rd_amount) || dKist * 30 * Number(tenure_months),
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
  const pType = body.plan_type ? (body.plan_type === 'monthly' ? 'monthly' : 'daily') : (cust.plan_type || 'daily');
  const dKist = body.daily_kist !== undefined ? Number(body.daily_kist) : Number(cust.daily_kist);
  const mKist = body.monthly_kist !== undefined ? Number(body.monthly_kist) : (pType === 'daily' ? dKist * 30 : Number(cust.monthly_kist));

  db.customers[idx] = {
    ...cust,
    name: body.name ?? cust.name,
    phone: body.phone ?? cust.phone,
    address: body.address ?? cust.address,
    plan_type: pType,
    daily_kist: dKist,
    monthly_kist: mKist,
    rd_amount: body.rd_amount !== undefined ? Number(body.rd_amount) : cust.rd_amount,
    start_date: body.start_date ?? cust.start_date,
    tenure_months: body.tenure_months !== undefined ? Number(body.tenure_months) : cust.tenure_months,
    maturity_date: body.maturity_date ?? cust.maturity_date,
    status: isAdmin && body.status ? body.status : cust.status,
    password_hash: body.login_password ? hashPassword(body.login_password) : cust.password_hash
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

app.get('/api/customers/:id/ledger', authMiddleware, (req, res) => {
  const db = readDB();
  const cust = db.customers.find(c => c.id === Number(req.params.id));
  if (!cust) return res.status(404).json({ error: 'ग्राहक नहीं मिला।' });
  const enriched = enrichCustomer(cust, db.collections, db.settings);
  res.json({
    customer: enriched,
    ledger: enriched.monthly_summary,
    collections: enriched.collections
  });
});

// ================= COLLECTIONS =================
app.get('/api/collections', authMiddleware, (req, res) => {
  const db = readDB();
  let list = db.collections;
  if (req.user.role === 'employee') list = list.filter(c => c.employee_id === req.user.id);
  if (req.query.date) list = list.filter(c => c.collection_date === req.query.date);
  if (req.query.month) list = list.filter(c => c.collection_date.startsWith(req.query.month));
  if (req.query.year) list = list.filter(c => c.collection_date.startsWith(req.query.year));
  res.json(list.sort((a, b) => b.id - a.id));
});

app.post('/api/collections', authMiddleware, (req, res) => {
  if (req.user.role === 'customer') return res.status(403).json({ error: 'ग्राहक सीधे कलेक्शन नहीं डाल सकता' });
  const db = readDB();
  const { customer_id, month_year, amount, payment_mode, collection_date, notes } = req.body;
  const cust = db.customers.find(c => c.id === Number(customer_id));
  if (!cust) return res.status(404).json({ error: 'ग्राहक नहीं मिला।' });
  if (!amount || Number(amount) <= 0) {
    return res.status(400).json({ error: 'सही राशि दर्ज करें।' });
  }

  const cDate = collection_date || localDateStr();
  db.counters.receipt += 1;
  const d = new Date(cDate);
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
    month_year: month_year || cDate.slice(0, 7),
    amount: Number(amount),
    payment_mode: payment_mode || 'cash',
    collection_date: cDate,
    notes: notes || '',
    created_at: new Date().toISOString()
  };

  db.collections.push(entry);
  if (db.settings.sms_enabled && cust.phone) {
    db.sms_logs.push({
      id: Date.now() + 1,
      customer_id: cust.id,
      phone: cust.phone,
      message: `${db.settings.agency_name}: ₹${entry.amount} की किस्त (${cDate}) जमा हो गई। Receipt: ${receipt_no}. धन्यवाद!`,
      status: 'sent',
      sent_at: new Date().toISOString()
    });
  }
  writeDB(db);
  res.json(entry);
});

app.delete('/api/collections/:id', authMiddleware, adminOnly, (req, res) => {
  const db = readDB();
  db.collections = db.collections.filter(c => c.id !== Number(req.params.id));
  writeDB(db);
  res.json({ ok: true });
});

// ================= REPORTS & DASHBOARD =================
app.get('/api/reports/daily', authMiddleware, (req, res) => {
  const db = readDB();
  const date = req.query.date || localDateStr();
  let list = db.collections.filter(c => c.collection_date === date);
  if (req.user.role === 'employee') list = list.filter(c => c.employee_id === req.user.id);

  const total = list.reduce((s, x) => s + Number(x.amount), 0);
  const byMode = { cash: 0, upi: 0, cheque: 0, bank: 0 };
  list.forEach(x => { byMode[x.payment_mode] = (byMode[x.payment_mode] || 0) + Number(x.amount); });
  res.json({ date, total, count: list.length, byMode, collections: list });
});

app.get('/api/reports/monthly', authMiddleware, (req, res) => {
  const db = readDB();
  const month = req.query.month || localDateStr().slice(0, 7);
  let list = db.collections.filter(c => (c.collection_date || '').startsWith(month));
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
  let list = db.collections.filter(c => (c.collection_date || '').startsWith(year));
  if (req.user.role === 'employee') list = list.filter(c => c.employee_id === req.user.id);

  const total = list.reduce((s, x) => s + Number(x.amount), 0);
  const monthWise = {};
  for (let m = 1; m <= 12; m++) monthWise[`${year}-${String(m).padStart(2, '0')}`] = 0;
  list.forEach(x => {
    const ym = (x.collection_date || '').slice(0, 7);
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

app.get('/api/dashboard', authMiddleware, (req, res) => {
  const db = readDB();
  const today = localDateStr();
  const thisMonth = today.slice(0, 7);

  let customers = db.customers;
  let collections = db.collections;
  if (req.user.role === 'employee') {
    customers = customers.filter(c => c.agent_id === req.user.id);
    collections = collections.filter(c => c.employee_id === req.user.id);
  }

  const enriched = customers.map(c => enrichCustomer(c, db.collections, db.settings));
  const todayCol = collections.filter(c => c.collection_date === today);
  const monthCol = collections.filter(c => (c.collection_date || '').startsWith(thisMonth));

  res.json({
    totalCustomers: customers.length,
    activeCustomers: customers.filter(c => c.status === 'active').length,
    todayCollection: todayCol.reduce((s, x) => s + Number(x.amount), 0),
    monthCollection: monthCol.reduce((s, x) => s + Number(x.amount), 0),
    totalBakaya: enriched.reduce((s, x) => s + Number(x.bakaya), 0),
    todayPendingCount: enriched.filter(c => c.today_pending > 0).length,
    pendingApprovals: db.payment_requests.filter(r => r.status === 'pending').length,
    recentCollections: collections.sort((a, b) => b.id - a.id).slice(0, 10)
  });
});

// ================= EMPLOYEES & SETTINGS =================
app.get('/api/employees', authMiddleware, adminOnly, (req, res) => {
  const db = readDB();
  res.json(db.users.map(u => ({ id: u.id, username: u.username, full_name: u.full_name, phone: u.phone, role: u.role, is_active: u.is_active })));
});

app.post('/api/employees', authMiddleware, adminOnly, (req, res) => {
  const db = readDB();
  const { username, password, full_name, phone } = req.body;
  if (!username || !password || !full_name) return res.status(400).json({ error: 'Username, Password और नाम जरूरी है।' });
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

app.delete('/api/employees/:id', authMiddleware, adminOnly, (req, res) => {
  const db = readDB();
  db.users = db.users.filter(u => !(u.id === Number(req.params.id) && u.role === 'employee'));
  writeDB(db);
  res.json({ ok: true });
});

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

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`✅ ROYAL FINANCE SERVICE Portal चालू है: http://localhost:${PORT}`);
  console.log(`👑 Admin Login: POONAM KUMARI / POONAM@900`);
});
