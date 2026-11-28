"use strict";

const statusLine = document.querySelector("#admin-status");
const slotForm = document.querySelector("#slot-form");
const copySlotsForm = document.querySelector("#copy-slots-form");
const deleteAllOrders = document.querySelector("#delete-all-orders");
const dayInput = document.querySelector("#admin-day");
const quickDays = document.querySelector("#admin-quick-days");
const presetButtons = [...document.querySelectorAll("#slot-presets button")];
const addWindowsButton = slotForm.querySelector('[type="submit"]');
const slotList = document.querySelector("#admin-slots");
const orderList = document.querySelector("#admin-bookings");
const dateFormat = new Intl.DateTimeFormat("ru-RU", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
const shortDateFormat = new Intl.DateTimeFormat("ru-RU", { day: "numeric", month: "short", timeZone: "UTC" });
const shortWeekdayFormat = new Intl.DateTimeFormat("ru-RU", { weekday: "short", timeZone: "UTC" });
const clockLabel = (minute) => String(Math.floor(minute / 60)).padStart(2, "0") + ":" + String(minute % 60).padStart(2, "0");
const toMinutes = (value) => {
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
};
const money = new Intl.NumberFormat("ru-RU", { style: "currency", currency: "RUB", maximumFractionDigits: 0 });
const channelLabels = { call: "Телефон", telegram: "Telegram", whatsapp: "WhatsApp", max: "MAX" };
let readVersion = 0;
let writing = false;
const scheduleUpdates = typeof BroadcastChannel === "function" ? new BroadcastChannel("safe-clean-schedule") : null;
scheduleUpdates?.addEventListener("message", () => refreshAdmin().catch(showAdminError));

/* Все изменения и свежие счётчики приходят с сервера, без локального изменения остатков. */
async function adminApi(path, data) {
  const options = data ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) } : {};
  const response = await fetch(path, { signal: AbortSignal.timeout(10000), ...options });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Не удалось выполнить действие.");
  return result;
}

function listRow(list, title, details, actions = [], status) {
  const row = document.createElement("li");
  const heading = document.createElement("strong");
  const note = document.createElement("p");
  const controls = document.createElement("div");
  controls.className = "admin-actions";
  heading.textContent = title;
  if (status) {
    const badge = document.createElement("span");
    badge.className = "admin-status-badge";
    badge.dataset.status = status.kind;
    badge.textContent = status.label;
    heading.append(badge);
  }
  note.textContent = details;
  row.append(heading, note);
  for (const [label, handler] of actions) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "button button-small " + (label === "Подтвердить" ? "button-primary" : "button-ghost");
    button.textContent = label;
    if (label === "Удалить заявку") button.classList.add("admin-danger");
    button.setAttribute("aria-label", label + " · " + title);
    button.addEventListener("click", () => runAdminChange(button, handler));
    controls.append(button);
  }
  if (controls.childElementCount) row.append(controls);
  list.append(row);
}

async function runAdminChange(button, change) {
  if (writing) return;
  writing = true;
  button.disabled = true;
  try {
    const message = await change();
    if (message) {
      scheduleUpdates?.postMessage("changed");
      await refreshAdmin();
      statusLine.textContent = message;
    }
  } catch (error) {
    statusLine.textContent = error.message;
  } finally {
    writing = false;
    if (button === addWindowsButton) updateAddWindowsButton();
    else if (button !== deleteAllOrders) button.disabled = false;
  }
}

function renderSlots(slots) {
  slotList.replaceChildren();
  if (!slots.length) listRow(slotList, "На эту дату окон нет", "Укажите время и количество бригад в форме.");
  for (const slot of slots) {
    const title = clockLabel(slot.start);
    const state = slot.past ? "Окно прошло" : !slot.open ? "Закрыто вручную" : slot.free ? "Доступно клиентам" : "Нет свободных бригад";
    const details = [state, "Мест " + slot.capacity, "Свободно " + slot.free, "Занято " + slot.booked];
    if (slot.blocked) details.push("На другом выезде " + slot.blocked);
    const edit = (action) => adminApi("/api/admin/slots", { action, id: slot.id });
    const actions = [];
    if (!slot.past) {
      actions.push([slot.open ? "Закрыть окно" : "Открыть окно", async () => {
        await edit(slot.open ? "close" : "open");
        return slot.open ? "Окно закрыто." : "Окно открыто.";
      }]);
    }
    if (!slot.past) actions.push(["Изменить места", async () => {
      const value = prompt("Количество бригад на " + title, String(slot.capacity));
      if (value === null) return;
      await adminApi("/api/admin/slots", { action: "resize", id: slot.id, capacity: Number(value) });
      return "Количество мест обновлено.";
    }]);
    {
      actions.push(["Удалить окно", async () => {
        if (!confirm("Удалить окно " + title + " из расписания? Действующие записи сохранятся.")) return;
        await edit("delete");
        return "Окно удалено из расписания.";
      }]);
    }
    listRow(slotList, title, details.join(" · "), actions);
  }
}

function renderOrders(bookings) {
  orderList.replaceChildren();
  deleteAllOrders.disabled = !bookings.length;
  if (!bookings.length) listRow(orderList, "Записей пока нет", "Подтверждённые заказы и заявки появятся здесь.");
  for (const row of bookings) {
    const details = [
      row.day && row.day + " " + row.arrival, row.preferredDay && "Желаемая дата: " + row.preferredDay,
      row.team, row.quantity + " " + row.unit, row.duration + " мин",
      ...row.extras, row.zone, row.address, row.name, row.phone, channelLabels[row.channel], money.format(row.total),
      row.custom && "Своя услуга: " + row.custom, row.comment && "Комментарий: " + row.comment,
    ].filter(Boolean).join(" · ");
    const needsConfirmation = row.mode === "manual" && !row.confirmed;
    const status = row.cancelled ? { kind: "cancelled", label: "Отменена" }
      : needsConfirmation ? { kind: "new", label: "Новая" }
        : { kind: "confirmed", label: "Подтверждена" };
    const actions = [];
    if (!row.cancelled) {
      if (needsConfirmation) actions.push(["Подтвердить", async () => {
        await adminApi("/api/admin/orders/confirm", { id: row.id });
        return "Заявка подтверждена.";
      }]);
      actions.push(["Отменить", async () => {
        const message = row.mode === "manual" ? "Отменить эту заявку?" : "Отменить эту запись? Время снова может стать доступным.";
        if (!confirm(message)) return;
        await adminApi("/api/admin/cancel", { id: row.id });
        return "Заявка отменена.";
      }]);
    }
    actions.push(["Удалить заявку", async () => {
      if (!confirm("Удалить заявку из базы? Восстановить её будет нельзя.")) return;
      await adminApi("/api/admin/orders/delete", { id: row.id });
      return "Заявка удалена.";
    }]);
    listRow(orderList, row.service, details, actions, status);
  }
}

async function refreshAdmin() {
  const version = ++readVersion;
  const query = dayInput.value ? "?" + new URLSearchParams({ day: dayInput.value }) : "";
  const { today, day, slots, bookings } = await adminApi("/api/admin/schedule" + query);
  if (version !== readVersion) return;
  dayInput.value = day;
  copySlotsForm.elements.targetDay.min = today;
  renderQuickDays(today, day);
  document.querySelector("#admin-slots-title").textContent = "Окна приезда · " + dateFormat.format(new Date(day + "T12:00Z"));
  renderSlots(slots);
  renderOrders(bookings);
}

function showAdminError(error) {
  statusLine.textContent = "Не удалось обновить панель. " + error.message;
}

/* Неделя строится от московской даты сервера. UTC здесь нужен для календарного перебора дат. */
function renderQuickDays(today, selectedDay) {
  if (quickDays.dataset.today !== today) {
    quickDays.dataset.today = today;
    const firstDay = Date.parse(today + "T12:00Z");
    const buttons = Array.from({ length: 7 }, (_, offset) => {
      const date = new Date(firstDay + offset * 86400000);
      const button = document.createElement("button");
      button.type = "button";
      button.className = "button button-ghost button-small";
      button.value = date.toISOString().slice(0, 10);
      const label = document.createElement("span");
      label.textContent = offset === 0 ? "Сегодня" : offset === 1 ? "Завтра" : shortWeekdayFormat.format(date);
      const caption = document.createElement("span");
      caption.textContent = shortDateFormat.format(date);
      button.append(label, caption);
      return button;
    });
    quickDays.replaceChildren(...buttons);
  }
  for (const button of quickDays.children) {
    button.setAttribute("aria-pressed", String(button.value === selectedDay));
  }
}

function selectScheduleDay() {
  for (const button of quickDays.children) {
    button.setAttribute("aria-pressed", String(button.value === dayInput.value));
  }
  slotList.replaceChildren();
  listRow(slotList, "Загружаем окна приезда", "");
  refreshAdmin().catch(showAdminError);
}

quickDays.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button || button.value === dayInput.value) return;
  dayInput.value = button.value;
  selectScheduleDay();
});
dayInput.addEventListener("change", selectScheduleDay);

/* Ручное время можно сочетать с пресетами. Совпадающие значения сохраняются один раз. */
function selectedStarts() {
  const times = presetButtons.filter((button) => button.getAttribute("aria-pressed") === "true").map((button) => button.value);
  if (slotForm.elements.start.value) times.push(slotForm.elements.start.value);
  return [...new Set(times.map(toMinutes))];
}

function updateAddWindowsButton() {
  const count = selectedStarts().length;
  addWindowsButton.disabled = writing || count === 0;
  addWindowsButton.textContent = count ? `Добавить окна (${count})` : "Добавить окна";
}

slotForm.elements.start.addEventListener("input", updateAddWindowsButton);
slotForm.elements.start.addEventListener("change", updateAddWindowsButton);
for (const button of presetButtons) {
  button.addEventListener("click", () => {
    button.setAttribute("aria-pressed", String(button.getAttribute("aria-pressed") !== "true"));
    updateAddWindowsButton();
  });
}

slotForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!dayInput.reportValidity()) return;
  const starts = selectedStarts();
  if (!starts.length) return;
  runAdminChange(addWindowsButton, async () => {
    const { added, existing, past } = await adminApi("/api/admin/slots", {
      action: "add-many", day: dayInput.value, starts,
      capacity: Number(slotForm.elements.capacity.value),
    });
    for (const button of presetButtons) button.setAttribute("aria-pressed", "false");
    slotForm.elements.start.value = "";
    const messages = [`Добавлено окон: ${added}.`];
    if (existing.length) messages.push("Уже в расписании: " + existing.map(clockLabel).join(", ") + ".");
    if (past.length) messages.push("Время прошло: " + past.map(clockLabel).join(", ") + ".");
    return messages.join(" ");
  });
});

copySlotsForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!dayInput.reportValidity()) return;
  const targetDay = copySlotsForm.elements.targetDay.value;
  runAdminChange(event.submitter, async () => {
    const { copied, skipped } = await adminApi("/api/admin/slots", {
      action: "copy", sourceDay: dayInput.value, targetDay,
    });
    dayInput.value = targetDay;
    return `Скопировано окон: ${copied}. Пропущено совпадающих или прошедших: ${skipped}.`;
  });
});

deleteAllOrders.addEventListener("click", () => {
  if (writing || !confirm("Удалить все заказы и заявки за все даты? Восстановить их будет нельзя.")) return;
  runAdminChange(deleteAllOrders, async () => {
    try {
      const { deleted } = await adminApi("/api/admin/orders/delete", { all: true });
      return `Удалено заявок и заказов: ${deleted}.`;
    } finally {
      deleteAllOrders.disabled = false;
    }
  });
});

refreshAdmin().catch(showAdminError);
window.setInterval(() => {
  if (!writing && !document.hidden && !document.activeElement.closest(".admin-list, .admin-date-tools")) {
    refreshAdmin().catch(showAdminError);
  }
}, 15000);
