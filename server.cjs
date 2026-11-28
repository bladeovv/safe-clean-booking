const { createServer } = require("node:http");
const { DatabaseSync } = require("node:sqlite");
const { randomBytes, randomUUID, timingSafeEqual } = require("node:crypto");
const { mkdirSync, readFileSync } = require("node:fs");
const { dirname, join, resolve } = require("node:path");
const { CONFIG, cleaningBasePrice } = require("./pricing.js");

const configuredAdminPassword = process.env.ADMIN_PASSWORD || process.env.BOOKING_ADMIN_PASSWORD;
const adminPassword = configuredAdminPassword || randomBytes(24).toString("base64url");
const adminAuthorization = Buffer.from("Basic " + Buffer.from("admin:" + adminPassword).toString("base64"));
const database = resolve(process.env.BOOKING_DB || "data/bookings.sqlite");
mkdirSync(dirname(database), { recursive: true });
const db = new DatabaseSync(database);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS slots (
    id INTEGER PRIMARY KEY, day TEXT NOT NULL, team TEXT NOT NULL,
    start INTEGER NOT NULL, finish INTEGER NOT NULL, open INTEGER NOT NULL DEFAULT 1,
    UNIQUE(day, team, start)
  );
  CREATE TABLE IF NOT EXISTS bookings (
    id TEXT PRIMARY KEY, request_id TEXT UNIQUE NOT NULL, slot_id INTEGER NOT NULL,
    day TEXT NOT NULL, team TEXT NOT NULL, start INTEGER NOT NULL,
    reserved_until INTEGER NOT NULL, details TEXT NOT NULL, cancelled INTEGER NOT NULL DEFAULT 0,
    confirmed INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS schedule_setup (id INTEGER PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS deleted_requests (request_id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS manual_requests (
    id TEXT PRIMARY KEY, request_id TEXT UNIQUE NOT NULL, details TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, cancelled INTEGER NOT NULL DEFAULT 0,
    confirmed INTEGER NOT NULL DEFAULT 0
  );
`);
const minutes = { regular: [90, 1.5], deep: [120, 3], renovation: [150, 4], upholstery: [90, 45], windows: [90, 25], carpets: [90, 10], move: [120, 3], kitchen: [60, 120] };
const timeFormatter = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Moscow", dateStyle: "short", timeStyle: "short" });
const channels = new Set(["call", "telegram", "whatsapp", "max"]);
const get = (object, key) => Object.hasOwn(object, key) ? object[key] : undefined;
const dateKey = (date) => timeFormatter.format(date).slice(0, 10);
const clock = (m) => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");

function reject(status, message) {
  throw Object.assign(new Error(message), { status });
}

function quote({ service: key, zone: region, quantity, extras = [] }) {
  const service = get(CONFIG.services, key);
  const zone = get(CONFIG.zones, region);
  if (!service || !zone || !Number.isInteger(quantity) || quantity < 1 || quantity > service.max || !Array.isArray(extras) || extras.length > 8) {
    reject(400, "Выберите услугу, объём и зону выезда.");
  }
  const unique = [...new Set(extras)].map((extra) => get(CONFIG.extras, extra));
  if (unique.some((extra) => !extra || extra.excludedFor === key)) reject(400, "Проверьте дополнительные услуги.");
  const [minimum, perUnit] = minutes[key];
  const duration = Math.ceil((minimum + quantity * perUnit + unique.length * 30) / 30) * 30;
  return {
    service: service.label, quantity, unit: service.unit, zone: zone.label, extras: unique.map((extra) => extra.label),
    duration, total: cleaningBasePrice(service, quantity) + zone.surcharge + unique.reduce((sum, extra) => sum + extra.price, 0),
  };
}

// Каждая строка остаётся местом конкретной бригады. Одинаковые интервалы показываем вместе.
function slotGroups(rows) {
  const groups = new Map();
  for (const row of rows) {
    const key = `${row.day}/${row.start}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  return groups.values();
}

const activeBooking = db.prepare(`SELECT 1 FROM bookings WHERE slot_id=? AND cancelled=0 LIMIT 1`);
const overlappingBooking = db.prepare(`SELECT 1 FROM bookings WHERE team=? AND cancelled=0
  AND unixepoch(day)/60 + start < unixepoch(?)/60 + ? AND unixepoch(day)/60 + reserved_until > unixepoch(?)/60 + ? LIMIT 1`);

function futureSlot(slot, now) {
  return Date.parse(slot.day + "T" + clock(slot.start) + ":00+03:00") > now.getTime();
}

function isAvailable(slot, duration, now) {
  const end = slot.start + duration;
  return slot.open && !slot.deleted && futureSlot(slot, now)
    && !overlappingBooking.get(slot.team, slot.day, end + 30, slot.day, slot.start);
}

function schedule(selection, selectedDay) {
  const estimate = quote(selection);
  const now = new Date();
  if (selectedDay != null && (!validDay(selectedDay) || selectedDay < dateKey(now))) reject(400, "Выберите сегодняшнюю или будущую дату.");
  const days = selectedDay ? [{ day: selectedDay, slots: [] }] : Array.from({ length: 14 }, (_, i) => ({ day: dateKey(new Date(now.getTime() + i * 86400000)), slots: [] }));
  const slots = db.prepare("SELECT * FROM slots WHERE deleted=0 AND day BETWEEN ? AND ? ORDER BY day,start,finish,id")
    .all(days[0].day, days.at(-1).day);
  for (const group of slotGroups(slots)) {
    const { id, day, start, finish } = group[0];
    if (group.some((slot) => isAvailable(slot, estimate.duration, now))) {
      days.find((entry) => entry.day === day).slots.push({ id, start, finish, label: clock(start) });
    }
  }
  return { estimate, days };
}

function book(input) {
  const estimate = quote(input);
  if (typeof input.requestId !== "string" || !/^[a-f0-9-]{36}$/i.test(input.requestId)) reject(400, "Обновите форму записи.");
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const address = typeof input.address === "string" ? input.address.trim() : "";
  const phone = typeof input.phone === "string" ? input.phone.trim() : "";
  const comment = typeof input.comment === "string" ? input.comment.trim() : "";
  const custom = typeof input.custom === "string" ? input.custom.trim() : "";
  const manual = input.mode === "manual";
  const digits = phone.replace(/\D/g, "");
  if (!name || name.length > 80 || !address || address.length > 250 || phone.length > 24 ||
      !/^\+?[\d ()-]+$/.test(phone) || !/^(?:[78]\d{10}|\d{10})$/.test(digits) || !channels.has(input.channel) ||
      comment.length > 500 || custom.length > 240 || (!manual && (!Number.isSafeInteger(input.slotId) || custom))) {
    reject(400, "Проверьте имя, телефон, адрес и параметры записи.");
  }
  // Блокировка записи держится до завершения транзакции, включая повторную проверку окна.
  db.exec("BEGIN IMMEDIATE");
  try {
    if (db.prepare("SELECT 1 FROM deleted_requests WHERE request_id=?").get(input.requestId)) {
      reject(410, "Эта заявка удалена. Оформите новую запись.");
    }
    const existing = db.prepare("SELECT details, confirmed FROM bookings WHERE request_id=? UNION ALL SELECT details, confirmed FROM manual_requests WHERE request_id=?")
      .get(input.requestId, input.requestId);
    if (existing) {
      const receipt = { ...JSON.parse(existing.details), confirmed: Boolean(existing.confirmed) };
      db.exec("COMMIT");
      return receipt;
    }
    if (input.expectedTotal !== estimate.total) reject(409, "Стоимость обновилась. Проверьте новый расчёт перед отправкой.");
    const id = randomUUID();
    const local = digits.slice(-10);
    const formattedPhone = `+7 (${local.slice(0, 3)}) ${local.slice(3, 6)}-${local.slice(6, 8)}-${local.slice(8)}`;
    const details = { id, ...estimate, name, address, phone: formattedPhone, comment, custom, channel: input.channel };
    if (manual) {
      // Заявка без слота сохраняется даже при сбое чтения расписания.
      const receipt = { ...details, mode: "manual", preferredDay: validDay(input.preferredDay) ? input.preferredDay : undefined };
      db.prepare("INSERT INTO manual_requests(id,request_id,details) VALUES (?,?,?)").run(id, input.requestId, JSON.stringify(receipt));
      db.exec("COMMIT");
      return receipt;
    }
    const anchor = db.prepare("SELECT * FROM slots WHERE id=? AND deleted=0").get(input.slotId);
    const now = new Date();
    const slot = anchor && matchingSlots(anchor).find((place) => isAvailable(place, estimate.duration, now));
    if (!slot) reject(409, "Это время уже недоступно. Выберите другое окно.");
    const receipt = { ...details, mode: "booking", day: slot.day, arrival: clock(slot.start), confirmed: false };
    db.prepare("INSERT INTO bookings (id,request_id,slot_id,day,team,start,reserved_until,details) VALUES (?,?,?,?,?,?,?,?)")
      .run(id, input.requestId, slot.id, slot.day, slot.team, slot.start, slot.start + estimate.duration + 30, JSON.stringify(receipt));
    db.exec("COMMIT");
    return receipt;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function send(res, status, payload, contentType = "application/json; charset=utf-8") {
  res.writeHead(status, { "Content-Type": contentType, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(contentType.startsWith("application/json") ? JSON.stringify(payload) : payload);
}

async function readBody(req) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") reject(415, "Ожидается JSON.");
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 8192) reject(413, "Слишком длинный запрос.");
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {}
  reject(400, "Проверьте данные запроса.");
}

function authorize(req, res) {
  const actual = Buffer.from(req.headers.authorization || "");
  if (actual.length === adminAuthorization.length && timingSafeEqual(actual, adminAuthorization)) return true;
  res.setHeader("WWW-Authenticate", 'Basic realm="Safe Clean", charset="UTF-8"');
  send(res, 401, { error: "Войдите в панель записи." });
  return false;
}

function validDay(day) {
  return typeof day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day)
    && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
}

function matchingSlots({ day, start }) {
  return db.prepare("SELECT * FROM slots WHERE day=? AND start=? AND deleted=0 ORDER BY id")
    .all(day, start);
}

function saveSlot({ day, start, finish = start + 1, capacity = 1 }, now = new Date()) {
  if (!validDay(day) || !Number.isInteger(start) || !Number.isInteger(finish) ||
      start < 480 || start > 1200 || finish > 1260 || finish <= start ||
      !Number.isInteger(capacity) || capacity < 1 || capacity > 20) {
    reject(400, "Укажите дату, начало с 08:00 до 20:00, конец до 21:00 и от 1 до 20 бригад.");
  }
  if (!futureSlot({ day, start }, now)) reject(400, "Выберите время в будущем.");
  if (matchingSlots({ day, start, finish }).length) reject(409, "Такой интервал уже есть в расписании.");
  addPlaces(day, start, finish, capacity, true);
}

// Пакет сохраняется в транзакции editSlot. Существующие окна остаются со своими настройками.
function saveSlots({ day, starts, capacity }) {
  const now = new Date();
  if (!validDay(day) || day < dateKey(now)) reject(400, "Выберите сегодняшнюю или будущую дату.");
  if (!Array.isArray(starts) || !starts.length || starts.length > 11 ||
      starts.some((start) => !Number.isInteger(start) || start < 480 || start > 1200) ||
      !Number.isInteger(capacity) || capacity < 1 || capacity > 20) {
    reject(400, "Выберите время с 08:00 до 20:00 и укажите от 1 до 20 бригад.");
  }
  const result = { added: 0, existing: [], past: [] };
  for (const start of [...new Set(starts)].sort((a, b) => a - b)) {
    if (!futureSlot({ day, start }, now)) result.past.push(start);
    else if (matchingSlots({ day, start }).length) result.existing.push(start);
    else {
      saveSlot({ day, start, capacity }, now);
      result.added++;
    }
  }
  return result;
}

function addPlaces(day, start, finish, capacity, open) {
  const insert = db.prepare("INSERT INTO slots(day,team,start,finish,open) VALUES (?,?,?,?,?)");
  const exact = db.prepare("SELECT * FROM slots WHERE day=? AND team=? AND start=?");
  const overlaps = db.prepare("SELECT 1 FROM slots WHERE day=? AND team=? AND deleted=0 AND start<? AND finish>? LIMIT 1");
  // Бригады с одним номером сохраняют общий график на весь день.
  for (let number = 1, added = 0; added < capacity; number++) {
    const team = "Бригада " + number;
    const previous = exact.get(day, team, start);
    if (overlaps.get(day, team, finish, start)) continue;
    if (previous) {
      if (!previous.deleted || previous.finish !== finish || activeBooking.get(previous.id)) continue;
      db.prepare("UPDATE slots SET open=?, deleted=0 WHERE id=?").run(Number(open), previous.id);
    } else {
      insert.run(day, team, start, finish, Number(open));
    }
    added++;
  }
}

// Копируем настройки окон. Совпадающие часы на новой дате сохраняем как есть.
function copySlots({ sourceDay, targetDay }) {
  const now = new Date();
  if (!validDay(sourceDay) || !validDay(targetDay) || targetDay < dateKey(now) || targetDay === sourceDay) {
    reject(400, "Выберите другую дату, начиная с сегодняшнего дня.");
  }
  const slots = db.prepare("SELECT * FROM slots WHERE day=? AND deleted=0 ORDER BY start,id").all(sourceDay);
  let copied = 0;
  let skipped = 0;
  for (const group of slotGroups(slots)) {
    const { start } = group[0];
    if (!futureSlot({ day: targetDay, start }, now) || matchingSlots({ day: targetDay, start }).length) {
      skipped++;
      continue;
    }
    for (const place of group) addPlaces(targetDay, start, place.finish, 1, Boolean(place.open));
    copied++;
  }
  return { copied, skipped };
}

function editSlot(data) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const { action, id } = data;
    let result = { ok: true };
    if (action === "add") {
      saveSlot(data);
    } else if (action === "add-many") {
      result = saveSlots(data);
    } else if (action === "copy") {
      result = copySlots(data);
    } else {
      if (!["open", "close", "delete", "resize"].includes(action) || !Number.isSafeInteger(id)) reject(400, "Выберите действие и окно.");
      const anchor = db.prepare("SELECT * FROM slots WHERE id=? AND deleted=0").get(id);
      if (!anchor) reject(404, "Окно уже удалено.");
      const group = matchingSlots(anchor);
      if (action === "resize") {
        const capacity = data.capacity;
        const removable = group.filter((slot) => !activeBooking.get(slot.id)).reverse();
        if (!Number.isInteger(capacity) || capacity < 1 || capacity > 20) reject(400, "Укажите от 1 до 20 мест.");
        if (capacity < group.length - removable.length) reject(409, "Количество мест меньше числа действующих записей.");
        if (capacity > group.length) addPlaces(anchor.day, anchor.start, anchor.finish, capacity - group.length, group.some((slot) => slot.open));
        else for (const slot of removable.slice(0, group.length - capacity)) {
          db.prepare("UPDATE slots SET deleted=1, open=0 WHERE id=?").run(slot.id);
        }
      } else {
        if (action === "open" && !futureSlot(anchor, new Date())) reject(400, "Это окно уже прошло.");
        const update = db.prepare("UPDATE slots SET open=?, deleted=? WHERE id=?");
        for (const slot of group) update.run(Number(action === "open"), Number(action === "delete"), slot.id);
      }
    }
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// Удаляем контакты и бронь, сохраняя только идентификатор запроса для защиты от повторной отправки.
function deleteOrders({ id, all }) {
  if (all !== true && (typeof id !== "string" || !id)) reject(400, "Укажите номер заявки.");
  const condition = all === true ? "" : " WHERE id=?";
  const parameters = all === true ? [] : [id];
  db.exec("BEGIN IMMEDIATE");
  try {
    let deleted = 0;
    for (const table of ["bookings", "manual_requests"]) {
      db.prepare("INSERT OR IGNORE INTO deleted_requests SELECT request_id FROM " + table + condition).run(...parameters);
      deleted += db.prepare("DELETE FROM " + table + condition).run(...parameters).changes;
    }
    db.exec("COMMIT");
    return { deleted };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function adminSchedule(day, now) {
  const rows = db.prepare("SELECT * FROM slots WHERE day=? AND deleted=0 ORDER BY start,finish,id").all(day);
  return Array.from(slotGroups(rows), (group) => {
    const { id, start, finish } = group[0];
    const past = !futureSlot(group[0], now);
    const booked = group.filter((slot) => activeBooking.get(slot.id)).length;
    const free = group.filter((slot) => isAvailable(slot, 0, now)).length;
    const activeUnbooked = group.filter((slot) => slot.open && !activeBooking.get(slot.id)).length;
    return {
      id, start, finish, capacity: group.length, open: group.some((slot) => slot.open),
      past, booked, free, blocked: past ? 0 : Math.max(0, activeUnbooked - free),
    };
  });
}

// Миграция идёт в одной транзакции. Демо-окна создаём только в новой пустой базе.
function initializeSchedule() {
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!db.prepare("PRAGMA table_info(slots)").all().some((column) => column.name === "deleted")) {
      db.exec("ALTER TABLE slots ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0");
    }
    if (!db.prepare("PRAGMA table_info(manual_requests)").all().some((column) => column.name === "confirmed")) {
      db.exec("ALTER TABLE manual_requests ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 0");
    }
    if (!db.prepare("PRAGMA table_info(bookings)").all().some((column) => column.name === "confirmed")) {
      // Записи старой версии уже были подтверждены клиенту. Новый порядок действует только на будущие заявки.
      db.exec("ALTER TABLE bookings ADD COLUMN confirmed INTEGER NOT NULL DEFAULT 0; UPDATE bookings SET confirmed=1;");
    }
    const firstRun = db.prepare("INSERT OR IGNORE INTO schedule_setup(id) VALUES (1)").run().changes;
    const hasData = db.prepare("SELECT 1 FROM slots UNION ALL SELECT 1 FROM bookings UNION ALL SELECT 1 FROM manual_requests LIMIT 1").get();
    if (firstRun && !hasData) {
      const now = new Date();
      const insert = db.prepare("INSERT INTO slots(day,team,start,finish) VALUES (?, ?, ?, ?)");
      for (let offset = 0; offset < 3; offset++) {
        const day = dateKey(new Date(now.getTime() + offset * 86400000));
        for (const start of [600, 780, 960, 1140]) {
          if (futureSlot({ day, start }, now)) insert.run(day, "Демо-бригада", start, start + 30);
        }
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

initializeSchedule();

const files = {
  "/": ["index.html", "text/html"], "/index.html": ["index.html", "text/html"],
  "/style.css": ["style.css", "text/css"], "/pricing.js": ["pricing.js", "text/javascript"],
  "/script.js": ["script.js", "text/javascript"], "/booking.js": ["booking.js", "text/javascript"],
  "/admin": ["admin.html", "text/html"], "/admin.js": ["admin.js", "text/javascript"],
};

const host = process.env.BIND_HOST || "0.0.0.0";
const port = Number(process.env.PORT || 8765);

const server = createServer(async (req, res) => {
  let path = "/";
  try {
    const url = new URL(req.url, "http://localhost");
    path = url.pathname;
    const query = url.searchParams;
    if ((path === "/admin" || path.startsWith("/api/admin/")) && !authorize(req, res)) return;
    if (path === "/api/availability") {
      if (req.method === "POST") return send(res, 200, schedule(await readBody(req)));
      if (req.method !== "GET") {
        res.setHeader("Allow", "GET, POST");
        reject(405, "Для загрузки расписания используйте GET.");
      }
      const service = query.get("service") ?? "regular";
      const selection = {
        service,
        quantity: query.has("quantity") ? Number(query.get("quantity")) : get(CONFIG.services, service)?.initial,
        zone: query.get("zone") ?? "moscow",
        extras: query.getAll("extra"),
      };
      return send(res, 200, schedule(selection, query.get("day")));
    }
    if (req.method === "POST" && path === "/api/bookings") {
      const receipt = book(await readBody(req));
      console.info(`[Safe Clean] POST /api/bookings → 201: ${receipt.mode === "manual" ? "заявка на подбор времени" : "запись"}, № ${receipt.id.slice(0, 8)}`);
      return send(res, 201, receipt);
    }
    if (req.method === "GET" && path === "/api/admin/schedule") {
      const now = new Date();
      const today = dateKey(now);
      const tomorrow = dateKey(new Date(now.getTime() + 86400000));
      const day = query.get("day") ?? today;
      if (!validDay(day)) reject(400, "Укажите корректную дату.");
      const slots = adminSchedule(day, now);
      const bookings = db.prepare("SELECT team, details, cancelled, confirmed FROM bookings ORDER BY day DESC,start DESC LIMIT 200").all()
        .map((entry) => ({ ...JSON.parse(entry.details), team: entry.team, cancelled: Boolean(entry.cancelled), confirmed: Boolean(entry.confirmed) }));
      const requests = db.prepare("SELECT details, cancelled, confirmed FROM manual_requests ORDER BY rowid DESC LIMIT 200").all()
        .map((entry) => ({ ...JSON.parse(entry.details), cancelled: Boolean(entry.cancelled), confirmed: Boolean(entry.confirmed) }));
      return send(res, 200, { today, tomorrow, day, slots, bookings: [...requests, ...bookings] });
    }
    if (req.method === "POST" && path === "/api/admin/slots") {
      return send(res, 200, editSlot(await readBody(req)));
    }
    if (req.method === "POST" && path === "/api/admin/orders/delete") {
      return send(res, 200, deleteOrders(await readBody(req)));
    }
    if (req.method === "POST" && path === "/api/admin/orders/confirm") {
      const { id } = await readBody(req);
      if (typeof id !== "string" || !id) reject(400, "Укажите номер заявки.");
      // Выбранное окно уже удерживается. Подтверждение меняет только статус.
      const updated = db.prepare("UPDATE bookings SET confirmed=1 WHERE id=? AND cancelled=0").run(id).changes
        || db.prepare("UPDATE manual_requests SET confirmed=1 WHERE id=? AND cancelled=0").run(id).changes;
      if (!updated) {
        if (db.prepare("SELECT 1 FROM bookings WHERE id=? UNION ALL SELECT 1 FROM manual_requests WHERE id=?").get(id, id)) {
          reject(409, "Заявка уже отменена.");
        }
        reject(404, "Заявка не найдена.");
      }
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && path === "/api/admin/cancel") {
      const { id } = await readBody(req);
      if (typeof id !== "string") reject(400, "Укажите номер записи.");
      db.prepare("UPDATE bookings SET cancelled=1 WHERE id=?").run(id);
      db.prepare("UPDATE manual_requests SET cancelled=1 WHERE id=?").run(id);
      return send(res, 200, { ok: true });
    }
    const asset = get(files, path) || (/^\/images\/[a-z0-9-]+\.jpg$/.test(path) && [path.slice(1), "image/jpeg"]);
    if (!asset || req.method !== "GET") reject(404, "Страница не найдена.");
    let bytes;
    try { bytes = readFileSync(join(__dirname, asset[0])); } catch (error) {
      if (error.code === "ENOENT") reject(404, "Файл не найден.");
      throw error;
    }
    return send(res, 200, bytes, asset[1] + (asset[1].startsWith("text/") ? "; charset=utf-8" : ""));
  } catch (error) {
    const status = error.status || (path === "/api/availability" ? 503 : 500);
    if (path === "/api/availability" || path === "/api/bookings" || status >= 500) {
      console.error(`[Safe Clean] ${req.method} ${path} → ${status}: ${error.code || error.name}: ${error.message}`);
    }
    const fallback = path === "/api/availability" ? "Расписание временно недоступно." : "Сервис записи временно недоступен.";
    send(res, status, { error: error.status ? error.message : fallback });
  }
});

server.listen(port, host, () => {
  console.info(`[Safe Clean] Сервер запущен на http://${host}:${server.address().port}`);
  if (!configuredAdminPassword && !process.env.RENDER && process.env.NODE_ENV !== "production") {
    console.info(`[Safe Clean] Временный локальный пароль для /admin: ${adminPassword}`);
  }
});
