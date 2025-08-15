import express from "express";
import cors from "cors";
import jwt from "jsonwebtoken";
import dotenv from "dotenv";
import { Low } from "lowdb";
import { JSONFile } from "lowdb/node";
import { nanoid } from "nanoid";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 8080;
const JWT_SECRET = process.env.JWT_SECRET || "devsecret";
const ORIGIN = process.env.ORIGIN || "*";

app.use(cors({ origin: ORIGIN, credentials: true }));
app.use(express.json());

// ---- DB Setup ----
const adapter = new JSONFile("./db.json");
const db = new Low(adapter, {});
await db.read();
db.data ||= { users: [], patients: [], healthRecords: [], needs: [], messages: [], assignments: [] };

// ---- Helpers ----
function genToken(user) {
  return jwt.sign({ id: user.id, role: user.role, username: user.username }, JWT_SECRET, { expiresIn: "12h" });
}

function authRequired(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth) return res.status(401).json({ error: "No token" });
  const token = auth.split(" ")[1];
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch (e) {
    return res.status(401).json({ error: "Invalid token" });
  }
}

function roleRequired(role) {
  return (req, res, next) => {
    if (req.user?.role !== role) return res.status(403).json({ error: "Forbidden" });
    next();
  };
}

// ---- Auth ----
app.post("/api/login", async (req, res) => {
  const { username, password } = req.body;
  const user = db.data.users.find(u => u.username === username && u.password === password);
  if (!user) return res.status(401).json({ error: "Invalid credentials" });
  const token = genToken(user);
  return res.json({ token, role: user.role, userId: user.id });
});

// ---- Admin Overview ----
app.get("/api/admin/overview", authRequired, (req, res) => {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Forbidden" });
  const { patients, healthRecords, needs, messages, assignments, users } = db.data;
  const caretakers = users.filter(u => u.role === "caretaker");
  res.json({ patients, healthRecords, needs, messages, assignments, caretakers });
});

// Admin: assign patients to caretaker (max 3 per caretaker)
app.post("/api/admin/assign", authRequired, (req, res) => {
  if (req.user.role !== "admin") return res.status(403).json({ error: "Forbidden" });
  const { caretakerId, patientIds } = req.body;
  if (!Array.isArray(patientIds) || patientIds.length > 3) {
    return res.status(400).json({ error: "Each caretaker can be assigned up to 3 patients" });
  }
  const found = db.data.assignments.find(a => a.caretakerId === caretakerId);
  if (found) found.patientIds = patientIds;
  else db.data.assignments.push({ caretakerId, patientIds });
  // Update patients caretakerId
  db.data.patients.forEach(p => {
    if (patientIds.includes(p.id)) p.caretakerId = caretakerId;
  });
  db.write();
  res.json({ ok: true });
});

// ---- Family: messages and patient status ----
app.get("/api/family/patient", authRequired, (req, res) => {
  if (req.user.role !== "family") return res.status(403).json({ error: "Forbidden" });
  const patient = db.data.patients.find(p => p.familyUserId === req.user.id) || db.data.patients.find(p => p.id === "p1");
  if (!patient) return res.status(404).json({ error: "No linked patient" });
  const records = db.data.healthRecords.filter(h => h.patientId === patient.id).slice(-10);
  const msgs = db.data.messages.filter(m => m.patientId === patient.id).slice(-50);
  const latest = records[records.length-1];
  const interrupt = latest && latest.spo2 !== undefined && latest.spo2 < 85;
  res.json({ patient, records, messages: msgs, interrupt });
});

app.post("/api/family/message", authRequired, (req, res) => {
  if (req.user.role !== "family") return res.status(403).json({ error: "Forbidden" });
  const patient = db.data.patients.find(p => p.familyUserId === req.user.id) || db.data.patients.find(p => p.id === "p1");
  const { text } = req.body;
  db.data.messages.push({ id: nanoid(), patientId: patient.id, from: "family", text, timestamp: Date.now() });
  db.write();
  res.json({ ok: true });
});

// ---- Caretaker: list assigned, update health & needs ----
app.get("/api/caretaker/patients", authRequired, (req, res) => {
  if (req.user.role !== "caretaker") return res.status(403).json({ error: "Forbidden" });
  const assignment = db.data.assignments.find(a => a.caretakerId === req.user.id);
  const patientIds = assignment?.patientIds || db.data.patients.filter(p => p.caretakerId === req.user.id).map(p => p.id);
  const patients = db.data.patients.filter(p => patientIds.includes(p.id));
  res.json({ patients });
});

app.get("/api/patients/:id/health/history", authRequired, (req, res) => {
  const { id } = req.params;
  const history = db.data.healthRecords.filter(h => h.patientId === id).slice(-50);
  res.json({ history });
});

app.post("/api/patients/:id/health", authRequired, (req, res) => {
  if (req.user.role !== "caretaker") return res.status(403).json({ error: "Forbidden" });
  const { id } = req.params;
  const { hr, spo2, rr, notes, ventMode, peep, fio2, pip, vt } = req.body;
  const rec = { id: nanoid(), patientId: id, hr, spo2, rr, ventMode, peep, fio2, pip, vt, notes, timestamp: Date.now() };
  db.data.healthRecords.push(rec);
  db.write();
  res.json({ ok: true, rec });
});

app.post("/api/patients/:id/needs", authRequired, (req, res) => {
  if (req.user.role !== "caretaker") return res.status(403).json({ error: "Forbidden" });
  const { id } = req.params;
  const { water, mouthCare, pain, assistance, tempAdjust, heat, cold, lights, noise, positionChange, comfort, emotionStatus, environment } = req.body;
  const item = {
    id: nanoid(), patientId: id,
    water, mouthCare, pain, assistance, tempAdjust, heat, cold, lights, noise, positionChange, comfort, emotionStatus, environment,
    timestamp: Date.now()
  };
  db.data.needs.push(item);
  db.write();
  res.json({ ok: true, item });
});

app.get("/api/patients/:id/needs/history", authRequired, (req, res) => {
  const { id } = req.params;
  const items = db.data.needs.filter(n => n.patientId === id).slice(-50);
  res.json({ items });
});

// ---- Admin: EHR/EMR for a patient ----
app.get("/api/patients/:id/ehr", authRequired, (req, res) => {
  const patient = db.data.patients.find(p => p.id === req.params.id);
  if (!patient) return res.status(404).json({ error: "Not found" });
  res.json({ ehr: patient.ehr, emr: patient.emr });
});

// ---- Patient-to-family message (simulated input) ----
app.post("/api/patients/:id/message", authRequired, (req, res) => {
  const { id } = req.params;
  const { text, from } = req.body; // from: 'patient' or 'caretaker'
  db.data.messages.push({ id: nanoid(), patientId: id, from: from || "patient", text, timestamp: Date.now() });
  db.write();
  res.json({ ok: true });
});

// ---- Health simulation (auto updates) ----
function randBetween(min, max) { return Math.floor(Math.random() * (max - min + 1)) + min; }

setInterval(() => {
  // For each patient, add a synthetic health record
  db.data.patients.forEach(p => {
    const base = p.id === "p1" ? { hr:[90,120], spo2:[82,96], rr:[16,30], fio2:[30,60] } : { hr:[80,110], spo2:[88,98], rr:[14,26], fio2:[21,50] };
    const rec = {
      id: nanoid(), patientId: p.id,
      hr: randBetween(...base.hr),
      spo2: randBetween(...base.spo2),
      rr: randBetween(...base.rr),
      ventMode: "AC-VC",
      peep: randBetween(5,12),
      fio2: randBetween(...base.fio2),
      pip: randBetween(18,32),
      vt: randBetween(350, 500),
      notes: "auto-simulated",
      timestamp: Date.now()
    };
    db.data.healthRecords.push(rec);
    // If dangerous SpO2 for family-linked patient, drop a system message
    if (p.familyUserId && rec.spo2 < 85) {
      db.data.messages.push({ id: nanoid(), patientId: p.id, from: "system", text: "Patient is not feeling good — low SpO₂", timestamp: Date.now() });
    }
  });
  db.write();
}, 10000);

// ---- Serve ----
app.get("/", (req, res) => res.json({ ok: true, msg: "API running" }));

app.listen(PORT, () => console.log(`Server listening on :${PORT}`));
