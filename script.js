"use strict";

/* Мобильное меню. Ссылки, клик вне шапки и Esc возвращают его в закрытое состояние. */
const header = document.querySelector(".site-header");
const menuToggle = document.querySelector(".menu-toggle");
const menu = document.querySelector("#main-nav");

function setMenuOpen(isOpen) {
  menu.classList.toggle("is-open", isOpen);
  menuToggle.setAttribute("aria-expanded", String(isOpen));
  menuToggle.setAttribute("aria-label", isOpen ? "Закрыть меню" : "Открыть меню");
}

menuToggle.addEventListener("click", () => {
  setMenuOpen(menuToggle.getAttribute("aria-expanded") !== "true");
});

menu.addEventListener("click", (event) => {
  if (event.target.closest("a")) setMenuOpen(false);
});

document.addEventListener("click", (event) => {
  if (!header.contains(event.target)) setMenuOpen(false);
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && menu.classList.contains("is-open")) {
    setMenuOpen(false);
    menuToggle.focus();
  }
});

const menuBreakpoint = window.matchMedia("(max-width: 61rem)");
const closeMenuAtBreakpoint = () => setMenuOpen(false);
if (menuBreakpoint.addEventListener) menuBreakpoint.addEventListener("change", closeMenuAtBreakpoint);
else menuBreakpoint.addListener(closeMenuAtBreakpoint);

/* Калькулятор. Все значения для списка, разбивки и суммы берутся из CONFIG. */
const calculator = document.querySelector("#calculator-form");
const quantity = calculator.elements.namedItem("quantity");
const serviceSelect = calculator.elements.namedItem("service");
const zoneSelect = calculator.elements.namedItem("zone");
const estimateButton = document.querySelector('[data-booking="calculated"]');
const tariff = document.querySelector("#calculator-tariff");
const totalOutput = document.querySelector("#calculator-total");
const breakdown = document.querySelector("#calculator-breakdown");
const formatNumber = new Intl.NumberFormat("ru-RU");
const rubles = (amount) => formatNumber.format(amount) + " ₽";
let currentEstimate = null;
const customToggle = document.querySelector("#calculator-custom-toggle");
const customField = document.querySelector("#calculator-custom-field");
const customService = calculator.elements.namedItem("customService");

customToggle.disabled = false;
customToggle.addEventListener("click", () => {
  const opening = customField.hidden;
  customField.hidden = !opening;
  customToggle.setAttribute("aria-expanded", String(opening));
  customToggle.textContent = opening ? "Скрыть поле" : "Добавить свою услугу";
  if (opening) customService.focus();
});

for (const [key, service] of Object.entries(CONFIG.services)) {
  serviceSelect.add(new Option(service.label, key));
}
for (const [key, zone] of Object.entries(CONFIG.zones)) {
  zoneSelect.add(new Option(zone.label, key));
}
for (const [key, extra] of Object.entries(CONFIG.extras)) {
  const label = document.createElement("label");
  const input = document.createElement("input");
  input.type = "checkbox";
  input.name = "extra";
  input.value = key;
  const description = document.createElement("span");
  const price = document.createElement("strong");
  price.textContent = rubles(extra.price);
  description.append(extra.label, price);
  label.append(input, description);
  document.querySelector("#calculator-extras").append(label);
}

function updateCalculator() {
  const serviceKey = serviceSelect.value;
  const service = CONFIG.services[serviceKey];
  const zone = CONFIG.zones[zoneSelect.value];
  const volume = quantity.valueAsNumber;

  for (const input of calculator.querySelectorAll('[name="extra"]')) {
    const excluded = CONFIG.extras[input.value].excludedFor === serviceKey;
    input.disabled = excluded;
    input.closest("label").hidden = excluded;
    if (excluded) input.checked = false;
  }

  currentEstimate = null;
  breakdown.replaceChildren();
  tariff.textContent = "";
  estimateButton.disabled = true;
  if (!quantity.validity.valid) {
    totalOutput.textContent = "Введите объём от 1 до " + service.max + " " + service.unit;
    return;
  }

  /* Фиксированный диапазон действует до верхней границы включительно. */
  const band = service.bands?.find(([limit]) => volume <= limit);
  const lastBand = service.bands?.at(-1);
  const base = cleaningBasePrice(service, volume);
  const rate = rubles(service.rate) + " за 1 " + service.unit;
  const tariffText = band ? rubles(band[1]) + " до " + band[0] + " " + service.unit
    : lastBand ? rubles(lastBand[1]) + " за первые " + lastBand[0] + " " + service.unit + " + " + rate + " сверх"
      : rate;
  const extraKeys = new FormData(calculator).getAll("extra");
  const extras = extraKeys.map((key) => CONFIG.extras[key]);
  const extrasTotal = extras.reduce((sum, extra) => sum + extra.price, 0);
  const travelText = zone.surcharge ? "+" + rubles(zone.surcharge) : "Входит в цену";
  const work = service.label + " · " + volume + " " + service.unit;
  const total = base + extrasTotal + zone.surcharge;

  for (const [title, amount] of [
    [work, rubles(base)],
    ["Допуслуги", rubles(extrasTotal)],
    ["Выезд · " + zone.label, travelText],
  ]) {
    const row = document.createElement("div");
    const term = document.createElement("dt");
    const value = document.createElement("dd");
    term.textContent = title;
    value.textContent = amount;
    row.append(term, value);
    breakdown.append(row);
  }

  totalOutput.textContent = rubles(total);
  tariff.textContent = "Тариф: " + tariffText;
  const custom = customService.value.trim();
  if (custom) {
    tariff.textContent += ". Стоимость своей услуги уточним отдельно.";
  }
  currentEstimate = { serviceKey, quantity: volume, zoneKey: zoneSelect.value, extraKeys, work, zone: zone.label, travelText, extras: extras.map((extra) => extra.label), custom, total };
  estimateButton.disabled = false;
}

function setQuantityForService() {
  const service = CONFIG.services[serviceSelect.value];
  document.querySelector("#quantity-label").textContent = (service.unit === "м²" ? "Площадь, " : "Количество, ") + service.unit;
  quantity.max = service.max;
  quantity.value = service.initial;
}
calculator.addEventListener("input", (event) => {
  if (event.target === serviceSelect) setQuantityForService();
  updateCalculator();
});
calculator.addEventListener("submit", (event) => event.preventDefault());
setQuantityForService();
updateCalculator();

/* Все кнопки записи ведут к общему календарю. */
const contactChannels = { call: "Телефон", telegram: "Telegram", whatsapp: "WhatsApp", max: "MAX" };
document.querySelectorAll("[data-booking]").forEach((button) => {
  button.addEventListener("click", () => {
    setMenuOpen(false);
    startOnlineBooking(button.dataset.booking === "calculated" ? currentEstimate : null);
  });
});

/* Карточка сразу подставляет услугу в онлайн-запись. */
document.querySelectorAll(".service-card [data-service]").forEach((button) => {
  button.addEventListener("click", () => startOnlineBooking({ serviceKey: button.dataset.service }));
});

/* Мышь показывает результат на время наведения. Касание и клавиатура переключают кадр. */
document.querySelectorAll(".case-card").forEach((card) => {
  const preview = card.querySelector(".case-preview");
  const afterImage = preview.querySelector(".case-after");
  let wantsAfter = false;
  let decoded = false;
  let decoding = false;

  async function showAfter(visible) {
    wantsAfter = visible;
    if (!visible || decoded) {
      preview.setAttribute("aria-pressed", String(visible));
      return;
    }
    if (decoding) return;

    // Пока браузер готовит кадр «После», оставляем «До» полностью видимым.
    decoding = true;
    afterImage.loading = "eager";
    try {
      await afterImage.decode();
      decoded = true;
      if (wantsAfter) preview.setAttribute("aria-pressed", "true");
    } catch {
      wantsAfter = false;
    } finally {
      decoding = false;
    }
  }

  card.addEventListener("pointerenter", (event) => {
    if (event.pointerType === "mouse") showAfter(true);
  });
  card.addEventListener("pointerleave", (event) => {
    if (event.pointerType === "mouse") showAfter(false);
  });
  preview.addEventListener("click", () => {
    showAfter(!wantsAfter);
  });
});

/* Визуальное появление. Контент виден по умолчанию, в том числе без JavaScript. */
if ("IntersectionObserver" in window && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
  const revealObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) entry.target.classList.add("has-revealed");
    }
    // Запас больше смещения анимации, чтобы на границе не было повторных запусков.
  }, { rootMargin: "-16px 0px" });

  const resetObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) entry.target.classList.remove("has-revealed");
    }
  });

  document.querySelectorAll("[data-reveal]").forEach((element) => {
    revealObserver.observe(element);
    resetObserver.observe(element);
  });
}
