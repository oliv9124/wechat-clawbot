/**
 * weather.js - 通用气象数据抓取模块
 * 基于 Open-Meteo 免费气象接口，无需 API Key，毫秒级响应。
 * 拿不到或拿不全数据时如实说明，绝不编造天气。
 */

// Open-Meteo 使用的 WMO 天气代码（完整列表）
export const WMO_MAP = {
  0: '晴天 ☀️',
  1: '大部晴朗 🌤',
  2: '局部多云 ⛅',
  3: '多云阴天 ☁️',
  45: '有雾 🌫',
  48: '有雾凇 🌫',
  51: '轻微毛毛雨 🌦',
  53: '中度毛毛雨 🌦',
  55: '浓密毛毛雨 🌧',
  56: '轻微冻毛毛雨 🧊',
  57: '浓密冻毛毛雨 🧊',
  61: '小雨 🌧',
  63: '中雨 🌧',
  65: '大雨 ⛈',
  66: '轻微冻雨 🧊',
  67: '强冻雨 🧊',
  71: '小雪 ❄️',
  73: '中雪 ❄️',
  75: '大雪 ❄️',
  77: '米雪 ❄️',
  80: '阵雨 🌦',
  81: '中阵雨 🌧',
  82: '强阵雨 ⛈',
  85: '阵雪 🌨',
  86: '强阵雪 🌨',
  95: '雷暴 ⚡',
  96: '雷暴伴冰雹 ⛈',
  99: '强雷暴伴冰雹 ⛈',
};

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

const ISO_DATE_HOUR_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2})(?::\d{2})?/;

function parseDateHour(str) {
  if (typeof str !== 'string') return null;
  const m = ISO_DATE_HOUR_RE.exec(str);
  if (!m) return null;
  const hour = Number(m[2]);
  if (hour < 0 || hour > 23) return null;
  return { date: m[1], hour };
}

// 降水严重度分级：避免数值更大的轻微阵雨(80)压过中雨(63)/大雨(65)/大雪(75)
const PRECIP_SEVERITY = {
  51: 1, 53: 1, 56: 1, 61: 1, 71: 1, 77: 1, 80: 1, 85: 1,
  55: 2, 57: 2, 63: 2, 66: 2, 73: 2, 81: 2,
  65: 3, 67: 3, 75: 3, 82: 3, 86: 3,
  95: 4, 96: 4, 99: 4,
};

function isHeavierPrecip(nextCode, curCode) {
  if (curCode === null) return true;
  const nextRank = PRECIP_SEVERITY[nextCode] ?? 1;
  const curRank = PRECIP_SEVERITY[curCode] ?? 1;
  return nextRank !== curRank ? nextRank > curRank : nextCode > curCode;
}

/**
 * 从今日剩余时段逐小时数据中提炼：
 * 1. 今日剩余时段最大降水概率与累计降水量（排除已过去的凌晨时段，避免早间播报把半夜下过的雨当成白天预报）；
 * 2. 剩余白天主导天气代码（避免 08:15 瞬时露太阳就把全天多云误报成大部晴朗）。
 */
export function summarizeRemainingDay(hourly, currentTimeStr) {
  const curParts = hourly ? parseDateHour(currentTimeStr) : null;
  if (!curParts) {
    return { rainProb: null, remainingRainMm: null, dominantCode: null };
  }
  const { date: todayStr, hour: nowHour } = curParts;

  const times = Array.isArray(hourly.time) ? hourly.time : [];
  const probs = Array.isArray(hourly.precipitation_probability) ? hourly.precipitation_probability : [];
  const mms = Array.isArray(hourly.precipitation) ? hourly.precipitation : [];
  const codes = Array.isArray(hourly.weather_code) ? hourly.weather_code : [];

  const remProbs = [];
  let remRainMm = 0;
  let hasMm = false;
  const focusEndHour = nowHour <= 20 ? 20 : 23;
  const focusHours = [];

  for (let i = 0; i < times.length; i++) {
    const slot = parseDateHour(times[i]);
    if (!slot || slot.date !== todayStr || slot.hour < nowHour) continue;

    const p = num(probs[i]);
    const mm = num(mms[i]);
    const code = num(codes[i]);

    if (p !== null) remProbs.push(p);
    if (mm !== null && mm >= 0) {
      remRainMm += mm;
      hasMm = true;
    }
    if (slot.hour <= focusEndHour && code !== null) {
      focusHours.push({ code, prob: p, mm });
    }
  }

  let dominantCode = null;
  if (focusHours.length > 0) {
    // 有实质降水（降水概率 >= 40% 且单小时降水量 >= 0.2mm；缺失某一项时按另一项判断）时优先呈现最重降水天气
    let rainCode = null;
    for (const h of focusHours) {
      const probOk = h.prob === null || h.prob >= 40;
      const mmOk = h.mm === null || h.mm >= 0.2;
      if (h.code >= 51 && probOk && mmOk) {
        if (isHeavierPrecip(h.code, rainCode)) rainCode = h.code;
      }
    }
    if (rainCode !== null) {
      dominantCode = rainCode;
    } else {
      const freq = new Map();
      for (const h of focusHours) {
        // 排除 0mm 或极低概率的毛毛雨噪点码，按阴/多云归类
        const normalized = h.code >= 51 ? 3 : h.code;
        freq.set(normalized, (freq.get(normalized) || 0) + 1);
      }
      let bestCount = -1;
      for (const [code, count] of freq.entries()) {
        if (count > bestCount) {
          bestCount = count;
          dominantCode = code;
        }
      }
    }
  }

  return {
    rainProb: remProbs.length > 0 ? Math.max(...remProbs) : null,
    remainingRainMm: hasMm ? Number(remRainMm.toFixed(1)) : null,
    dominantCode,
  };
}

/**
 * 抓取指定经纬度的实时与全天天气（失败自动重试一次）。
 * 返回 { success, cityName, summary, details }；success 为 false 时 summary 只说明"暂时没拿到"。
 * @param {string|number} lat 纬度
 * @param {string|number} lon 经度
 * @param {string} cityName 城市/区域名称
 */
export async function fetchWeather(lat, lon, cityName) {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m&hourly=precipitation_probability,precipitation,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&forecast_days=2&timezone=auto`;

  let data = null;
  let lastError = null;
  for (let attempt = 1; attempt <= 2 && !data; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (!json || !json.current) throw new Error('返回数据里没有 current');
      data = json;
    } catch (err) {
      lastError = err;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 3000));
    }
  }

  if (!data) {
    console.warn(`[天气] ${cityName} 获取失败: ${lastError ? lastError.message : '未知原因'}`);
    return { success: false, cityName, summary: `暂时没拿到${cityName}的天气数据` };
  }

  const cur = data.current;
  const daily = data.daily || {};
  const rem = summarizeRemainingDay(data.hourly, cur.time);

  const curParts = parseDateHour(cur.time);
  const dailyTimes = Array.isArray(daily.time) ? daily.time : [];
  const matchedDailyIdx = curParts ? dailyTimes.indexOf(curParts.date) : -1;
  const todayIdx = matchedDailyIdx >= 0 ? matchedDailyIdx : 0;

  const currentCode = num(cur.weather_code);
  const currentWeatherDesc =
    currentCode === null ? '天气状况未知' : WMO_MAP[currentCode] || `天气状况未知（代码 ${currentCode}）`;
  const effectiveCode = rem.dominantCode ?? currentCode;
  const weatherDesc =
    effectiveCode === null ? '天气状况未知' : WMO_MAP[effectiveCode] || `天气状况未知（代码 ${effectiveCode}）`;

  const temp = num(cur.temperature_2m);
  const feel = num(cur.apparent_temperature);
  const minT = num(daily.temperature_2m_min?.[todayIdx]);
  const maxT = num(daily.temperature_2m_max?.[todayIdx]);
  const rainProb = rem.rainProb ?? num(daily.precipitation_probability_max?.[todayIdx]);
  const remainingRainMm = rem.remainingRainMm;
  const humidity = num(cur.relative_humidity_2m);
  const wind = num(cur.wind_speed_10m);

  // 缺哪项就不写哪项，不再用默认值顶替
  const parts = [`${cityName}今天${weatherDesc}`];
  if (temp !== null) parts.push(`当前气温 ${Math.round(temp)}℃${feel !== null ? `（体感 ${Math.round(feel)}℃）` : ''}`);
  if (minT !== null && maxT !== null) parts.push(`全天 ${Math.round(minT)}℃~${Math.round(maxT)}℃`);
  if (humidity !== null) parts.push(`相对湿度 ${Math.round(humidity)}%`);
  if (rainProb !== null) {
    const label = rem.rainProb !== null ? '今日剩余时段降水概率' : '降水概率';
    parts.push(`${label} ${Math.round(rainProb)}%`);
  }
  if (wind !== null) parts.push(`风速 ${Math.round(wind)}km/h`);

  return {
    success: true,
    cityName,
    summary: `${parts.join('，')}。`,
    details: { weatherDesc, currentWeatherDesc, temp, feel, minT, maxT, rainProb, remainingRainMm, humidity, wind },
  };
}
