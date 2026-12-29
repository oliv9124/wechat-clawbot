import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeRemainingDay, fetchWeather, WMO_MAP } from '../core/weather.js';

function makeDayHourly(dateStr, overrides = {}) {
  const time = [];
  const precipitation_probability = [];
  const precipitation = [];
  const weather_code = [];
  for (let h = 0; h < 24; h++) {
    const hh = String(h).padStart(2, '0');
    const slot = overrides[h] || {};
    time.push(`${dateStr}T${hh}:00`);
    precipitation_probability.push(slot.prob !== undefined ? slot.prob : 0);
    precipitation.push(slot.mm !== undefined ? slot.mm : 0);
    weather_code.push(slot.code !== undefined ? slot.code : 3);
  }
  return { time, precipitation_probability, precipitation, weather_code };
}

test('summarizeRemainingDay excludes past midnight rain and picks daytime dominant sky code', () => {
  // Reproduces 2026-12-17 Xiamen morning broadcast: 00:00-01:00 had 83% drizzle, daytime is overcast with <=4% prob
  const hourly = makeDayHourly('2026-12-17', {
    0: { prob: 83, mm: 0.2, code: 51 },
    1: { prob: 71, mm: 0.2, code: 51 },
    7: { prob: 7, mm: 0, code: 0 },
    8: { prob: 4, mm: 0, code: 1 },
    9: { prob: 2, mm: 0, code: 1 },
    // 10..16 default to code 3 (7 hours)
    17: { prob: 0, mm: 0, code: 1 },
    18: { prob: 0, mm: 0, code: 1 },
    19: { prob: 0, mm: 0, code: 1 },
    20: { prob: 0, mm: 0, code: 1 },
    23: { prob: 4, mm: 0, code: 2 },
  });
  // Append next day high rain to confirm tomorrow is excluded
  hourly.time.push('2026-12-18T10:00');
  hourly.precipitation_probability.push(95);
  hourly.precipitation.push(12.3);
  hourly.weather_code.push(65);

  const rem = summarizeRemainingDay(hourly, '2026-12-17T08:15');
  assert.deepEqual(rem, {
    rainProb: 4,
    remainingRainMm: 0,
    dominantCode: 3,
  });
});

test('summarizeRemainingDay prioritizes substantial rain and ranks severity properly over raw WMO code', () => {
  // 14:00 heavy rain (65) vs 16:00 slight rain shower (80) -> heavy rain (65) must win
  const hourly = makeDayHourly('2026-12-17', {
    14: { prob: 75, mm: 6.4, code: 65 },
    16: { prob: 60, mm: 0.5, code: 80 },
  });
  assert.deepEqual(summarizeRemainingDay(hourly, '2026-12-17T08:15'), {
    rainProb: 75,
    remainingRainMm: 6.9,
    dominantCode: 65,
  });

  // 15:00 moderate rain (63) vs 16:00 slight shower (80) -> moderate rain (63) wins
  const hourlyMod = makeDayHourly('2026-12-17', {
    15: { prob: 65, mm: 2.1, code: 63 },
    16: { prob: 55, mm: 0.4, code: 80 },
  });
  assert.equal(summarizeRemainingDay(hourlyMod, '2026-12-17T08:15').dominantCode, 63);

  // Thunderstorm (95) outranks heavy rain (65)
  const hourlyStorm = makeDayHourly('2026-12-17', {
    14: { prob: 80, mm: 5.0, code: 65 },
    15: { prob: 85, mm: 8.0, code: 95 },
  });
  assert.equal(summarizeRemainingDay(hourlyStorm, '2026-12-17T08:15').dominantCode, 95);
});

test('summarizeRemainingDay filters trace drizzle noise and does not silence rain when prob or mm is null', () => {
  // Noise drizzle (0mm or <40% prob) normalizes to overcast (3)
  const noisy = makeDayHourly('2026-12-17', {
    10: { prob: 25, mm: 0.3, code: 51 },
    11: { prob: 60, mm: 0.0, code: 51 },
    12: { prob: 50, mm: 0.1, code: 51 },
  });
  assert.deepEqual(summarizeRemainingDay(noisy, '2026-12-17T09:00'), {
    rainProb: 60,
    remainingRainMm: 0.4,
    dominantCode: 3,
  });

  // Missing precipitation_probability (null) must not suppress measurable heavy rain
  const nullProb = makeDayHourly('2026-12-17', {
    14: { prob: null, mm: 4.2, code: 65 },
  });
  assert.equal(summarizeRemainingDay(nullProb, '2026-12-17T09:00').dominantCode, 65);

  // Missing precipitation amount (null) must not suppress high-probability rain
  const nullMm = makeDayHourly('2026-12-17', {
    14: { prob: 80, mm: null, code: 61 },
  });
  assert.equal(summarizeRemainingDay(nullMm, '2026-12-17T09:00').dominantCode, 61);
});

test('summarizeRemainingDay handles daytime vs late-evening focus window', () => {
  const hourly = makeDayHourly('2026-12-17', {
    // Daytime 08..20 is clear (0), late night 22:00 has rain (61)
    ...Object.fromEntries(Array.from({ length: 13 }, (_, i) => [i + 8, { prob: 5, mm: 0, code: 0 }])),
    22: { prob: 80, mm: 2.5, code: 61 },
  });

  // At 08:15: daytime dominant sky stays clear (0), while remaining-day rainProb/mm capture 22:00 rain
  assert.deepEqual(summarizeRemainingDay(hourly, '2026-12-17T08:15'), {
    rainProb: 80,
    remainingRainMm: 2.5,
    dominantCode: 0,
  });

  // At 21:15: focus window extends to 23:00, so 22:00 rain becomes dominant
  assert.deepEqual(summarizeRemainingDay(hourly, '2026-12-17T21:15'), {
    rainProb: 80,
    remainingRainMm: 2.5,
    dominantCode: 61,
  });
});

test('summarizeRemainingDay rejects malformed timestamps and ignores negative mm', () => {
  const hourly = makeDayHourly('2026-12-17');
  assert.deepEqual(summarizeRemainingDay(null, '2026-12-17T08:15'), {
    rainProb: null,
    remainingRainMm: null,
    dominantCode: null,
  });
  for (const bad of ['', '2026-12-17', '2026-12-17   ', '2026-12-17T25:00', 'not-a-timestamp']) {
    assert.deepEqual(summarizeRemainingDay(hourly, bad), {
      rainProb: null,
      remainingRainMm: null,
      dominantCode: null,
    });
  }

  const malformedSlots = {
    time: ['2026-12-17', '2026-12-17T  :00', '2026-12-17T10:00', '2026-12-17T11:00'],
    precipitation_probability: [99, 88, 12, 20],
    precipitation: [9, 8, -0.5, 0.3],
    weather_code: [65, 65, 2, 2],
  };
  assert.deepEqual(summarizeRemainingDay(malformedSlots, '2026-12-17T00:00'), {
    rainProb: 20,
    remainingRainMm: 0.3,
    dominantCode: 2,
  });
});

test('fetchWeather uses remaining-day hourly summary, aligns daily index, and requests timezone=auto', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let requestedUrl = '';
  const hourly = makeDayHourly('2026-12-17', {
    0: { prob: 83, mm: 0.2, code: 51 },
    8: { prob: 4, mm: 0, code: 1 },
    9: { prob: 2, mm: 0, code: 3 },
    10: { prob: 2, mm: 0, code: 3 },
  });

  globalThis.fetch = async (url) => {
    requestedUrl = String(url);
    return {
      ok: true,
      async json() {
        return {
          current: {
            time: '2026-12-17T08:15',
            temperature_2m: 17.4,
            apparent_temperature: 16.8,
            relative_humidity_2m: 81,
            weather_code: 1,
            wind_speed_10m: 14.2,
          },
          hourly,
          daily: {
            // Simulate day-boundary shift where index 0 is yesterday and index 1 is today
            time: ['2026-12-16', '2026-12-17'],
            temperature_2m_min: [10.0, 15.0],
            temperature_2m_max: [14.0, 20.0],
            precipitation_probability_max: [90, 83],
          },
        };
      },
    };
  };

  const res = await fetchWeather('24.5133', '118.1467', '厦门湖里');
  assert.match(requestedUrl, /hourly=precipitation_probability,precipitation,weather_code/);
  assert.match(requestedUrl, /forecast_days=2/);
  assert.match(requestedUrl, /timezone=auto/);

  assert.equal(res.success, true);
  assert.equal(res.cityName, '厦门湖里');
  assert.equal(res.details.weatherDesc, WMO_MAP[3]);
  assert.equal(res.details.currentWeatherDesc, WMO_MAP[1]);
  assert.equal(res.details.rainProb, 4);
  assert.equal(res.details.remainingRainMm, 0);
  assert.equal(res.details.minT, 15);
  assert.equal(res.details.maxT, 20);
  assert.match(res.summary, /厦门湖里今天多云阴天 ☁️/);
  assert.match(res.summary, /全天 15℃~20℃/);
  assert.match(res.summary, /今日剩余时段降水概率 4%/);
});

test('fetchWeather gracefully falls back to daily rainProb and current weather_code when hourly is absent', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = async () => ({
    ok: true,
    async json() {
      return {
        current: {
          time: '2026-12-17T08:15',
          temperature_2m: 18,
          apparent_temperature: 17,
          relative_humidity_2m: 70,
          weather_code: 1,
          wind_speed_10m: 10,
        },
        daily: {
          time: ['2026-12-17'],
          temperature_2m_min: [15],
          temperature_2m_max: [21],
          precipitation_probability_max: [35],
        },
      };
    },
  });

  const res = await fetchWeather('24.4798', '118.0894', '厦门');
  assert.equal(res.success, true);
  assert.equal(res.details.weatherDesc, WMO_MAP[1]);
  assert.equal(res.details.currentWeatherDesc, WMO_MAP[1]);
  assert.equal(res.details.rainProb, 35);
  assert.equal(res.details.remainingRainMm, null);
  assert.match(res.summary, /厦门今天大部晴朗 🌤/);
  assert.match(res.summary, /，降水概率 35%，/);
});
