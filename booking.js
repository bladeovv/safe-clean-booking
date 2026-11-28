"use strict";

const onlineForm = document.querySelector("#online-booking-form");
const onlineService = onlineForm.elements.namedItem("service");
const onlineQuantity = onlineForm.elements.namedItem("quantity");
const onlineZone = onlineForm.elements.namedItem("zone");
const onlineAddress = onlineForm.elements.namedItem("address");
const onlinePhone = onlineForm.elements.namedItem("phone");
const onlineStatus = document.querySelector("#booking-status");
const onlineQuote = document.querySelector("#online-quote");
const onlineConfirm = document.querySelector("#online-confirmation");
const onlineIntro = document.querySelector("#booking-intro");
const dateInput = document.querySelector("#booking-date");
const timeStatus = document.querySelector("#booking-time-status");
const loadingTimes = "Загружаем свободное время...";
const moscowDate = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Moscow", dateStyle: "short" });
dateInput.min = dateInput.value = moscowDate.format(new Date());
// Нативное поле отдаёт ISO-дату. Для локализованного ввода принимаем день, месяц и год.
function selectedBookingDay() {
  const value = dateInput.value.trim();
  const local = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/.exec(value);
  const day = local ? [local[3], local[2].padStart(2, "0"), local[1].padStart(2, "0")].join("-") : value;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < dateInput.min) return "";
  const parsed = new Date(day + "T12:00:00Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day ? day : "";
}

// Календарь может сообщить о выборе до или после закрытия, иногда двумя событиями подряд.
function refreshSelectedDate() {
  if (selectedBookingDay() !== shownDate) showAvailability();
}
for (const event of ["input", "change", "blur"]) dateInput.addEventListener(event, refreshSelectedDate);
const timeList = document.querySelector("#booking-times");
const onlineSubmit = onlineForm.querySelector('[type="submit"]');
const bookingDayFormat = new Intl.DateTimeFormat("ru-RU", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
const dayLabel = (day) => bookingDayFormat.format(new Date(day + "T12:00Z"));
const durationLabel = (duration) => (Math.floor(duration / 60) ? Math.floor(duration / 60) + " ч " : "") + (duration % 60 ? duration % 60 + " мин" : "");
let onlineExtras = [];
let onlineCustom = "";
let manualRequest = false;
let selectedSlot;
let shownDate;
let shownArrival;
let shownDuration;
let availabilityRequest;
let calendarSnapshot;
let pendingBooking;
let displayedTotal;
let lockedBookingFields = [];
let submitting = false;
const scheduleUpdates = typeof BroadcastChannel === "function" ? new BroadcastChannel("safe-clean-schedule") : null;
scheduleUpdates?.addEventListener("message", () => showAvailability({ background: true }));

for (const [key, service] of Object.entries(CONFIG.services)) onlineService.add(new Option(service.label, key));
for (const [key, zone] of Object.entries(CONFIG.zones)) onlineZone.add(new Option(zone.label, key));

function bookingSelection() {
  return { service: onlineService.value, quantity: onlineQuantity.valueAsNumber, zone: onlineZone.value, extras: onlineExtras };
}

function bookingTotal({ service, quantity, zone, extras }) {
  return cleaningBasePrice(CONFIG.services[service], quantity) + CONFIG.zones[zone].surcharge
    + extras.reduce((sum, key) => sum + CONFIG.extras[key].price, 0);
}

function addDetail(list, term, value) {
  const row = document.createElement("div");
  const key = document.createElement("dt");
  const detail = document.createElement("dd");
  key.textContent = term;
  detail.textContent = value;
  row.append(key, detail);
  list.append(row);
}

function renderBookingSummary() {
  const service = CONFIG.services[onlineService.value];
  const zone = CONFIG.zones[onlineZone.value];
  const amount = onlineQuantity.valueAsNumber;
  const extras = onlineExtras.map((key) => CONFIG.extras[key]);
  const total = onlineQuantity.validity.valid && Number.isFinite(amount)
    ? rubles(displayedTotal ?? bookingTotal(bookingSelection()))
    : "Укажите объём";
  onlineQuote.replaceChildren();
  for (const [label, value] of [
    ["Услуга", service.label],
    ["Объём", Number.isFinite(amount) ? amount + " " + service.unit : "—"],
    ["Допуслуги", extras.map((extra) => extra.label).join(", ") || "—"],
    ["Зона выезда", zone.label],
    ["Адрес выезда", onlineAddress.value.trim() || "Введите адрес"],
    ["Выезд", zone.surcharge ? "Доплата " + rubles(zone.surcharge) : "Входит в стоимость"],
    ["Дата приезда", shownDate ? dayLabel(shownDate) : manualRequest ? "Согласуем" : "Выберите день"],
    ["Интервал приезда", shownArrival || (manualRequest ? "Согласуем" : "Выберите время")],
    ["Длительность уборки", onlineCustom ? "Уточняется" : shownDuration ? "Около " + durationLabel(shownDuration).trim() : "—"],
    ["Ориентир по стоимости", total],
  ]) addDetail(onlineQuote, label, value);
  if (onlineCustom) addDetail(onlineQuote, "Своя услуга · отдельно", onlineCustom);
}

async function bookingApi(path, { method = "GET", data, controller = new AbortController(), timeout = 10000 } = {}) {
  // Обычный AbortController работает и в браузерах без AbortSignal.any/timeout.
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetch(path, {
      method, signal: controller.signal, cache: "no-store",
      headers: data ? { "Content-Type": "application/json" } : undefined,
      body: data ? JSON.stringify(data) : undefined,
    });
    const contentType = response.headers.get("content-type");
    if (!contentType?.includes("application/json")) {
      throw new Error(`HTTP ${response.status}: ожидался JSON, получен ${contentType || "ответ без Content-Type"}`);
    }
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result?.error || "Ошибка запроса"), { status: response.status });
    return result;
  } finally {
    clearTimeout(timer);
  }
}

/* Если ответ потерялся, повторяем тот же запрос. Сервер вернёт уже сохранённую заявку. */
async function submitBooking(draft) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const receipt = await bookingApi("/api/bookings", { method: "POST", data: draft });
      if (typeof receipt?.id !== "string" || receipt.mode !== draft.mode || !Array.isArray(receipt.extras)) {
        throw new Error("Сервер вернул неполное подтверждение записи.");
      }
      return receipt;
    } catch (error) {
      const status = error.status ? `HTTP ${error.status}` : error.name;
      console.warn(`[Safe Clean] POST /api/bookings, попытка ${attempt}, ${draft.mode}: ${status}: ${error.message}`);
      if (attempt === 2 || (error.status && error.status < 500)) throw error;
      onlineStatus.textContent = "Проверяем, получил ли сервер вашу заявку…";
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

function bookingRequestId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  // При доступе по HTTP в локальной сети randomUUID может быть недоступен.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}
function syncOnlineVolume(value) {
  const service = CONFIG.services[onlineService.value];
  onlineQuantity.max = service.max;
  onlineQuantity.value = value ?? service.initial;
  document.querySelector("#booking-quantity-label").textContent = "Объём · " + service.unit;
}

function bookingChoice(group, label, value, disabled, title = label) {
  const wrapper = document.createElement("label");
  const field = document.createElement("input");
  const text = document.createElement("span");
  field.type = "radio";
  field.name = group;
  field.value = value;
  field.disabled = disabled;
  field.setAttribute("aria-label", title);
  text.textContent = label;
  wrapper.append(field, text);
  return { wrapper, field };
}

function offerManualBooking(message) {
  manualRequest = true;
  refreshBookingButton();
  onlineSubmit.textContent = "Оставить заявку на подбор времени";
  timeStatus.textContent = message;
}

/* Для выбранной даты сервер возвращает только свободные часы. */
function renderBookingDays(day, previousSlot) {
  shownDate = day.day;
  selectedSlot = shownArrival = undefined;
  timeList.replaceChildren();
  if (onlineCustom || !day.slots.length) {
    offerManualBooking(onlineCustom
      ? "Для своей услуги сначала согласуем стоимость и длительность."
      : "На эту дату свободных окон нет. Выберите другую дату или оставьте заявку на подбор времени.");
  } else {
    manualRequest = false;
    onlineSubmit.textContent = "Отправить заявку";
    onlineSubmit.disabled = true;
    timeStatus.textContent = "Выберите время приезда.";
    for (const slot of day.slots) {
      const option = bookingChoice("arrivalSlot", slot.label, slot.id, false);
      option.field.addEventListener("change", () => {
        selectedSlot = slot.id;
        shownArrival = slot.label;
        refreshBookingButton();
        timeStatus.textContent = "Выбрано время " + slot.label + " по Москве.";
        renderBookingSummary();
      });
      timeList.append(option.wrapper);
      if (previousSlot === slot.id) {
        option.field.checked = true;
        option.field.dispatchEvent(new Event("change"));
      }
    }
  }
  renderBookingSummary();
}

/* Обновление на открытой вкладке сохраняет выбранное окно, пока оно доступно. */
async function showAvailability({ background = false } = {}) {
  if (background && (availabilityRequest || submitting || pendingBooking || onlineForm.hidden || document.hidden)) return;
  availabilityRequest?.abort();
  availabilityRequest = undefined;
  dateInput.min = moscowDate.format(new Date());
  const day = selectedBookingDay();
  if (!background) {
    calendarSnapshot = undefined;
    timeList.replaceChildren();
    onlineStatus.textContent = "";
    displayedTotal = undefined;
    onlineSubmit.disabled = true;
    onlineSubmit.textContent = "Отправить заявку";
    manualRequest = false;
    selectedSlot = null;
    shownDate = day;
    shownArrival = shownDuration = undefined;
    renderBookingSummary();
  }
  if (!day) {
    timeStatus.textContent = "Выберите сегодняшнюю или будущую дату.";
    return;
  }
  if (!onlineQuantity.validity.valid) {
    if (!background) timeStatus.textContent = "Введите допустимый объём работ.";
    return;
  }
  const controller = new AbortController();
  availabilityRequest = controller;
  const selection = bookingSelection();
  const query = new URLSearchParams({ day, service: selection.service, quantity: selection.quantity, zone: selection.zone });
  selection.extras.forEach((extra) => query.append("extra", extra));
  if (!background || !calendarSnapshot) timeStatus.textContent = loadingTimes;
  try {
    const { estimate, days } = await bookingApi("/api/availability?" + query, { controller, timeout: 8000 });
    if (availabilityRequest !== controller || day !== selectedBookingDay() || (background && (submitting || pendingBooking || onlineForm.hidden))) return;
    const schedule = Array.isArray(days) && days.find((item) => item.day === day);
    if (!Number.isFinite(estimate?.total) || !Number.isFinite(estimate?.duration) || !Array.isArray(schedule?.slots)) {
      throw new Error("Ответ сервера не содержит расчёт и календарь.");
    }
    const snapshot = JSON.stringify([estimate, days]);
    if (background && snapshot === calendarSnapshot) return;
    calendarSnapshot = snapshot;
    displayedTotal = estimate.total;
    shownDuration = estimate.duration;
    // Пользователь мог переключить день, пока шёл фоновый запрос.
    renderBookingDays(schedule, background ? selectedSlot : undefined);
  } catch (error) {
    if (availabilityRequest !== controller || day !== selectedBookingDay() || (background && (submitting || pendingBooking || onlineForm.hidden))) return;
    console.warn(`[Safe Clean] GET /api/availability: ${error.status ?? error.name}: ${error.message}`);
    if (background && calendarSnapshot) return;
    timeList.replaceChildren();
    shownArrival = shownDuration = undefined;
    offerManualBooking("Пока не удалось показать свободные окна. Оставьте заявку с расчётом, и менеджер согласует время.");
    renderBookingSummary();
  } finally {
    if (availabilityRequest === controller) availabilityRequest = undefined;
  }
}

function startOnlineBooking(estimate) {
  if (submitting || pendingBooking) return;
  onlineForm.hidden = false;
  onlineConfirm.hidden = true;
  onlineIntro.hidden = false;
  if (estimate) {
    onlineService.value = estimate.serviceKey;
    onlineZone.value = estimate.zoneKey ?? "moscow";
    onlineExtras = estimate.extraKeys ?? [];
    onlineCustom = estimate.custom ?? "";
    syncOnlineVolume(estimate.quantity);
  }
  showAvailability();
  if (location.hash !== "#booking") history.pushState(null, "", "#booking");
  document.querySelector("#booking").scrollIntoView({ block: "start" });
  document.querySelector("#booking-title").focus({ preventScroll: true });
}

onlineService.addEventListener("change", () => {
  onlineExtras = onlineExtras.filter((key) => CONFIG.extras[key].excludedFor !== onlineService.value);
  syncOnlineVolume();
  showAvailability();
});
onlineQuantity.addEventListener("input", showAvailability);
onlineZone.addEventListener("change", showAvailability);
onlineAddress.addEventListener("input", renderBookingSummary);
/* Позицию курсора считаем по цифрам, чтобы скобки и дефисы не мешали правкам. */
const phonePrefix = "+7 ";
const fullPhone = /^\+7 \(\d{3}\) \d{3}-\d{2}-\d{2}$/;
const digitsOnly = (value) => value.replace(/\D/g, "");
let leadingPhoneDigitConsumed = false;

function refreshBookingButton() {
  onlineSubmit.disabled = submitting || (!pendingBooking &&
    (!fullPhone.test(onlinePhone.value) || (!selectedSlot && !manualRequest)));
}

function phoneDigits(value) {
  const digits = digitsOnly(value);
  return /^\s*\+7/.test(value) || (digits.length >= 11 && /^[78]/.test(digits))
    ? digits.slice(1) : digits;
}

function writePhone(digits, position = digits.length) {
  digits = digits.slice(0, 10);
  let value = phonePrefix;
  if (digits.length) value += "(" + digits.slice(0, 3);
  if (digits.length >= 3) value += ") " + digits.slice(3, 6);
  if (digits.length >= 6) value += "-" + digits.slice(6, 8);
  if (digits.length >= 8) value += "-" + digits.slice(8);
  onlinePhone.value = value;

  let caret = phonePrefix.length;
  let remaining = Math.min(position, digits.length);
  while (caret < value.length) {
    if (/\d/.test(value[caret]) && remaining-- === 0) break;
    caret++;
  }
  onlinePhone.setSelectionRange(caret, caret);
  refreshBookingButton();
}

function phoneSelection() {
  const { value, selectionStart, selectionEnd } = onlinePhone;
  return [
    digitsOnly(value.slice(phonePrefix.length, selectionStart)).length,
    digitsOnly(value.slice(phonePrefix.length, selectionEnd)).length,
  ];
}

function insertPhone(text, typed = false) {
  const digits = phoneDigits(onlinePhone.value);
  const [start, end] = phoneSelection();
  let added = phoneDigits(text);
  if (typed && !digits && !leadingPhoneDigitConsumed && /^[78]$/.test(added)) {
    leadingPhoneDigitConsumed = true;
    added = "";
  }
  const suffix = digits.slice(end);
  added = added.slice(0, 10 - start - suffix.length);
  writePhone(digits.slice(0, start) + added + suffix, start + added.length);
}

onlinePhone.addEventListener("focus", () => {
  if (!onlinePhone.value) {
    leadingPhoneDigitConsumed = false;
    writePhone("");
  }
});
onlinePhone.addEventListener("paste", (event) => {
  if (!event.clipboardData) return;
  event.preventDefault();
  insertPhone(event.clipboardData.getData("text"));
});
onlinePhone.addEventListener("beforeinput", (event) => {
  if (!event.cancelable) return;
  if (event.inputType.startsWith("delete")) {
    event.preventDefault();
    const digits = phoneDigits(onlinePhone.value);
    let [start, end] = phoneSelection();
    if (start === end && event.inputType.endsWith("Backward")) start = Math.max(0, start - 1);
    if (start === end && event.inputType.endsWith("Forward")) end++;
    const next = digits.slice(0, start) + digits.slice(end);
    if (!next) leadingPhoneDigitConsumed = false;
    writePhone(next, start);
  } else if (event.inputType === "insertText" && event.data !== null) {
    event.preventDefault();
    if (/\d/.test(event.data)) insertPhone(event.data, true);
  }
});
// Автозаполнение и события, которые браузер не позволяет отменить.
onlinePhone.addEventListener("input", () => writePhone(phoneDigits(onlinePhone.value)));
onlinePhone.addEventListener("blur", () => {
  if (onlinePhone.value === phonePrefix) onlinePhone.value = "";
  refreshBookingButton();
});
document.querySelector("#booking-again").addEventListener("click", () => {
  onlineForm.reset();
  dateInput.value = moscowDate.format(new Date());
  onlineExtras = [];
  onlineCustom = "";
  syncOnlineVolume();
  startOnlineBooking();
});
onlineForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (submitting) return;
  if (!pendingBooking) {
    if (!fullPhone.test(onlinePhone.value) || (!selectedSlot && !manualRequest) || !onlineForm.reportValidity()) return;
    const inputs = new FormData(onlineForm);
    const firstName = inputs.get("name").trim();
    const surname = inputs.get("surname").trim();
    const fullName = surname ? firstName + " " + surname : firstName;
    if (!firstName || fullName.length > 80) {
      onlineStatus.textContent = firstName ? "Имя и фамилия вместе должны занимать не больше 80 символов." : "Введите имя.";
      onlineForm.elements.namedItem(firstName ? "surname" : "name").focus();
      return;
    }
    const selection = bookingSelection();
    pendingBooking = {
      ...selection, requestId: bookingRequestId(), slotId: selectedSlot,
      expectedTotal: displayedTotal ?? bookingTotal(selection),
      mode: manualRequest ? "manual" : "booking", custom: onlineCustom,
      preferredDay: manualRequest ? shownDate : undefined,
      name: fullName, address: inputs.get("address"), phone: inputs.get("phone"), channel: inputs.get("channel"), comment: inputs.get("comment"),
    };
    lockedBookingFields = Array.from(onlineForm.elements).filter((field) => field !== onlineSubmit && !field.disabled);
    lockedBookingFields.forEach((field) => { field.disabled = true; });
  }
  submitting = true;
  onlineSubmit.disabled = true;
  onlineStatus.textContent = "Отправляем заявку…";
  try {
    const receipt = await submitBooking(pendingBooking);
    scheduleUpdates?.postMessage("changed");
    const list = document.querySelector("#booking-receipt");
    list.replaceChildren();
    const acceptedRequest = receipt.mode === "manual";
    const awaitingConfirmation = !acceptedRequest && receipt.confirmed === false;
    const reference = receipt.id.slice(0, 8);
    const channel = contactChannels[receipt.channel];
    const arrival = acceptedRequest ? "Время согласуем" : dayLabel(receipt.day) + " · " + receipt.arrival;
    document.querySelector("#booking-confirmation-title").textContent = acceptedRequest ? "Заявка на подбор времени принята"
      : awaitingConfirmation ? "Заявка ожидает подтверждения" : "Запись подтверждена";
    document.querySelector("#booking-confirmation-note").textContent = acceptedRequest
      ? `Мы получили вашу заявку. При обращении назовите её номер ${reference}.`
      : awaitingConfirmation
        ? `Выбранное время зарезервировано до подтверждения менеджером. Номер заявки: ${reference}.`
        : `Заявка принята, выбранное время закреплено за вами. При обращении назовите номер записи ${reference}.`;
    document.querySelector("#booking-next-contact").textContent = receipt.channel === "call"
      ? "Менеджер позвонит вам, чтобы уточнить детали."
      : `Менеджер напишет вам в ${channel}, чтобы уточнить детали.`;
    document.querySelector("#booking-next-arrival").textContent = acceptedRequest
      ? "Согласуем удобное время приезда бригады."
      : awaitingConfirmation ? `Менеджер подтвердит выезд на выбранное время по Москве (${arrival}).`
        : `Бригада приедет в указанное время по Москве (${arrival}).`;
    for (const [term, value] of [
      [acceptedRequest ? "Номер заявки" : "Номер записи", reference], ["Услуга", receipt.service],
      ["Приезд", arrival],
      ["Длительность", receipt.custom ? "Уточняется" : durationLabel(receipt.duration)],
      ["Допуслуги", receipt.extras.join(", ") || "—"], ["Адрес", receipt.address],
      ["Имя и фамилия", receipt.name], ["Телефон", receipt.phone],
      ["Ориентир по стоимости", rubles(receipt.total)], ["Связь", channel],
    ]) addDetail(list, term, value);
    if (receipt.preferredDay) addDetail(list, "Пожелание по дате", dayLabel(receipt.preferredDay));
    if (receipt.custom) addDetail(list, "Своя услуга · отдельно", receipt.custom);
    onlineForm.hidden = true;
    onlineIntro.hidden = true;
    onlineConfirm.hidden = false;
    pendingBooking = null;
    onlineConfirm.focus();
  } catch (error) {
    if (error.status && error.status < 500) pendingBooking = null;
    if (error.status === 409) {
      await showAvailability();
    }
    const message = pendingBooking
      ? "Сервер пока не подтвердил получение. Данные формы сохранены. Попробуйте отправить ещё раз."
      : error.message;
    onlineStatus.textContent = message;

  } finally {
    if (!pendingBooking) {
      lockedBookingFields.forEach((field) => { field.disabled = false; });
      lockedBookingFields = [];
    }
    submitting = false;
    refreshBookingButton();
  }
});

syncOnlineVolume();
showAvailability();
window.setInterval(() => showAvailability({ background: true }), 15000);
document.addEventListener("visibilitychange", () => showAvailability({ background: true }));
window.addEventListener("focus", () => showAvailability({ background: true }));
