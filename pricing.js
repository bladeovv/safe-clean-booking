/* Тарифы калькулятора. Цены, зоны и надбавки здесь демонстрационные. */
const CONFIG = {
  services: {
    /* Для площади первые тарифы задаются диапазонами. После последнего порога
       добавляем цену за каждый м² сверх него. Единичные услуги умножаем на количество. */
    regular: { label: "Поддерживающая уборка", chip: "regular", unit: "м²", max: 500, initial: 40, bands: [[40, 2900], [70, 3900], [100, 4900], [130, 6200]], rate: 50 },
    deep: { label: "Генеральная уборка", chip: "deep", unit: "м²", max: 500, initial: 40, bands: [[40, 5500], [70, 6900], [100, 8500], [130, 11500]], rate: 60 },
    renovation: { label: "Уборка после ремонта", chip: "renovation", unit: "м²", max: 500, initial: 40, bands: [[40, 7900]], rate: 110 },
    upholstery: { label: "Химчистка мебели и матрасов", chip: "upholstery", unit: "предм.", max: 30, initial: 1, rate: 1500 },
    windows: { label: "Мойка окон", chip: "help", unit: "ств.", max: 60, initial: 1, rate: 500 },
    carpets: { label: "Химчистка ковров", chip: "upholstery", unit: "м²", max: 500, initial: 5, rate: 350 },
    move: { label: "Уборка после переезда", chip: "help", unit: "м²", max: 500, initial: 40, bands: [[40, 5200]], rate: 75 },
    kitchen: { label: "Глубокая уборка кухни", chip: "help", unit: "кух.", max: 10, initial: 1, rate: 2500 },
  },
  /* Один флажок добавляет одну допуслугу. Для основной мойки окон скрываем дубль. */
  extras: {
    window: { label: "Мойка окна, 1 створка", price: 500, excludedFor: "windows" },
    oven: { label: "Мойка духовки внутри", price: 800 },
    fridge: { label: "Мойка холодильника", price: 700 },
    balcony: { label: "Уборка балкона", price: 1000 },
    microwave: { label: "Мойка микроволновки внутри", price: 500 },
    extractor: { label: "Мойка вытяжки внутри", price: 800 },
    cabinets: { label: "Мойка кухонных шкафов", price: 1500 },
    chandelier: { label: "Мойка люстры, 1 шт.", price: 1000 },
  },
  /* Нулевая доплата означает, что выезд уже входит в цену. Для остальных зон
     фиксированная доплата начисляется один раз на весь заказ. */
  zones: {
    moscow: { label: "Москва внутри МКАД", surcharge: 0 },
    near: { label: "До 10 км за МКАД", surcharge: 700 },
    far: { label: "Более 10 и до 30 км за МКАД", surcharge: 1400 },
  },
};

/* Один расчёт применяется на странице и повторяется на сервере при записи. */
function cleaningBasePrice(service, volume) {
  const band = service.bands?.find(([limit]) => volume <= limit);
  if (band) return band[1];
  const lastBand = service.bands?.at(-1);
  if (lastBand) return lastBand[1] + (volume - lastBand[0]) * service.rate;
  return volume * service.rate;
}

if (typeof module !== "undefined") module.exports = { CONFIG, cleaningBasePrice };
